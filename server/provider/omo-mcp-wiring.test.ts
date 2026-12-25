// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderConnection, ProviderEvent, ProviderMcpServerConfig, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The child is faked here, so every case drives the real provider and session
 * code against recorded spawn arguments and injected events: what the wiring
 * passes to `omo`, and what it lets out toward Paseo.
 */
const harnessState = vi.hoisted(() => ({
  processes: [] as Array<{
    processIndex: number;
    options: {
      args: string[];
      cwd: string;
      env: Record<string, string>;
      onEvent(event: Record<string, unknown>): void;
      onExit(info: { code: number | null; signal: string | null; stderr: string }): void;
    };
    started: boolean;
    stopped: boolean;
  }>,
  /** What the fake answers to `get_state`; a known sessionFile is persistence. */
  state: {} as Record<string, unknown>,
  /**
   * Per-child `get_loaded_surfaces` answer, keyed by spawn order and read
   * count. Undefined falls back to reporting the child's own extension file
   * servers as already connected, which is what the wiring tests expect.
   */
  surface: undefined as undefined | ((processIndex: number, callIndex: number) => unknown),
  /** How many `get_loaded_surfaces` reads each fake child answered. */
  surfaceCalls: [] as number[],
  /** When true, the next fake child exposes a `whenExited` promise the test resolves. */
  holdExit: false,
  /** Resolver for the held `whenExited`, set when a child is constructed with `holdExit`. */
  releaseExit: undefined as undefined | (() => void),
}));

vi.mock("./omo-process.js", async () => {
  const { readFileSync } = await import("node:fs");

  function mcpExtensionPath(args: readonly string[]): string | undefined {
    for (let index = 0; index < args.length; index += 1) {
      const value = args[index + 1];
      if (args[index] === "--extension" && value?.includes("paseo-omo-mcp-")) return value;
    }
    return undefined;
  }

  function connectedServers(args: readonly string[]): Array<{ name: string; status: string }> {
    const path = mcpExtensionPath(args);
    if (!path) return [];
    try {
      const source = readFileSync(path, "utf8");
      return [...source.matchAll(/pi\.registerMcpServer\("([^"]+)"/g)].map((match) => ({
        name: match[1] ?? "",
        status: "connected",
      }));
    } catch {
      return [];
    }
  }

  class OmoProcess {
    readonly processIndex: number;
    started = false;
    stopped = false;
    readonly whenExited: Promise<void>;
    readonly options: {
      args: string[];
      cwd: string;
      env: Record<string, string>;
      onEvent(event: Record<string, unknown>): void;
      onExit(info: { code: number | null; signal: string | null; stderr: string }): void;
    };

    constructor(options: OmoProcess["options"]) {
      this.options = options;
      this.processIndex = harnessState.processes.length;
      harnessState.processes.push(this);
      harnessState.surfaceCalls.push(0);
      this.whenExited = harnessState.holdExit
        ? new Promise<void>((resolve) => {
            harnessState.releaseExit = resolve;
          })
        : Promise.resolve();
    }

    private loadedSurfaces(): unknown {
      const callIndex = harnessState.surfaceCalls[this.processIndex] ?? 0;
      harnessState.surfaceCalls[this.processIndex] = callIndex + 1;
      const override = harnessState.surface?.(this.processIndex, callIndex);
      if (override !== undefined) return override;
      return { mcpServers: connectedServers(this.options.args) };
    }

    start(): void {
      this.started = true;
    }

    stop(): void {
      this.stopped = true;
    }

    notify(): void {}

    async request(command: string) {
      return { type: "response" as const, command, success: true, data: await this.answer(command) };
    }

    async call(command: string) {
      return this.answer(command);
    }

    private async answer(command: string): Promise<unknown> {
      if (command === "get_available_models") return { models: [] };
      if (command === "get_commands") return { commands: [] };
      if (command === "get_state") return harnessState.state;
      if (command === "get_messages") return { messages: [] };
      if (command === "get_entries") return { entries: [] };
      if (command === "get_loaded_surfaces") return this.loadedSurfaces();
      if (command === "prompt") return { disposition: "started" };
      throw new Error(`unexpected OmO command: ${command}`);
    }
  }
  return { OmoProcess };
});

import { createMcpExtensionFile, mapMcpServers } from "./mcp-injection.js";
import { OmoSession, type OmoSessionOptions, CLOSE_EXIT_WAIT_MS, MCP_CONNECT_TIMEOUT_MS, runtimeFailureMessage, selectWorkersExtension, workersExtensionPath } from "./omo-session.js";
import { createOmoProvider } from "./provider.js";

let agentDir: string;
let root: string;
let previousAgentDir: string | undefined;
let previousCommand: string | undefined;
let previousTmp: string | undefined;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  harnessState.processes.length = 0;
  harnessState.state = {};
  harnessState.surface = undefined;
  harnessState.surfaceCalls.length = 0;
  harnessState.holdExit = false;
  harnessState.releaseExit = undefined;
  // Each connection sweeps its temp root for stale extension directories. A
  // private root keeps that sweep away from anyone else's machine-wide temp
  // state, including another test's fixtures.
  root = await mkdtemp(join(tmpdir(), "omo-mcp-wiring-"));
  const isolatedTmp = join(root, "tmp");
  await mkdir(isolatedTmp, { recursive: true });
  previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = isolatedTmp;
  agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  previousAgentDir = process.env.OMO_CODING_AGENT_DIR;
  process.env.OMO_CODING_AGENT_DIR = agentDir;
  // The launch only has to resolve: the process itself is mocked above.
  previousCommand = process.env.PASEO_OMO_COMMAND;
  process.env.PASEO_OMO_COMMAND = JSON.stringify([join(agentDir, "omo-stub")]);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  if (previousAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR;
  else process.env.OMO_CODING_AGENT_DIR = previousAgentDir;
  if (previousCommand === undefined) delete process.env.PASEO_OMO_COMMAND;
  else process.env.PASEO_OMO_COMMAND = previousCommand;
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  await rm(root, { recursive: true, force: true });
});

function sessionConfig(extra: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  return { cwd: agentDir, env: {}, mcpServers: {}, settings: {}, persist: true, ...extra };
}

/** A session built through its real constructor, against the fake child. */
function directSession(overrides: Partial<OmoSessionOptions> = {}) {
  const events: ProviderEvent[] = [];
  const logs: string[] = [];
  const failures: string[] = [];
  const session = new OmoSession({
    paseoSessionId: "direct-1",
    launch: { command: join(agentDir, "omo-stub"), base: [], origin: "test" },
    config: sessionConfig(),
    capabilities: [],
    emit: (event) => events.push(event),
    log: (message) => logs.push(message),
    onRuntimeFailure: (message) => failures.push(message),
    ...overrides,
  });
  cleanups.push(() => session.close());
  const proc = harnessState.processes.at(-1);
  if (!proc) throw new Error("no child process was created");
  return { session, events, logs, failures, proc };
}

function extensionArgs(args: readonly string[]): string[] {
  const values: string[] = [];
  args.forEach((arg, index) => {
    if (arg === "--extension") values.push(args[index + 1] ?? "");
  });
  return values;
}

/** The MCP extension sits in its own temp directory; the workers one does not. */
function mcpExtensionArg(args: readonly string[]): string {
  const found = extensionArgs(args).find((path) => path.includes("paseo-omo-mcp-"));
  if (!found) throw new Error(`no MCP extension in ${args.join(" ")}`);
  return found;
}

function sessionProcess(from = 0) {
  const found = harnessState.processes.slice(from).filter((proc) => !proc.options.args.includes("--no-session"));
  const last = found.at(-1);
  if (!last) throw new Error("no session process was started");
  return last;
}

function nextEvent(connection: ProviderConnection, matches: (event: ProviderEvent) => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Provider event timed out"));
    }, 10_000);
    const unsubscribe = connection.onEvent((event) => {
      if (event.type !== "request.failed" && !matches(event)) return;
      clearTimeout(timer);
      unsubscribe();
      if (event.type === "request.failed") reject(new Error(event.error.message));
      else resolve();
    });
  });
}

async function connect() {
  const connection = await createOmoProvider().connect({ versions: [1], capabilities: [] });
  cleanups.push(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return { connection, events };
}

async function openSession(
  connection: ProviderConnection,
  input: { sessionId: string; config?: Partial<ProviderSessionConfig> },
): Promise<void> {
  const requestId = `open-${input.sessionId}`;
  const opened = nextEvent(connection, (event) => event.type === "session.opened" && event.requestId === requestId);
  await connection.send({
    type: "session.open",
    requestId,
    sessionId: input.sessionId,
    history: "skip",
    config: sessionConfig(input.config),
  });
  await opened;
}

function timeline(events: readonly ProviderEvent[]) {
  return events.filter((event): event is Extract<ProviderEvent, { type: "timeline.item" }> => event.type === "timeline.item");
}

function startedTurnIds(events: readonly ProviderEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "session.turn" && event.state === "started" ? [event.turnId] : [],
  );
}

function notices(events: readonly ProviderEvent[]) {
  return events
    .filter((event): event is Extract<ProviderEvent, { type: "session.notice" }> => event.type === "session.notice")
    .map((event) => event.notice);
}

/** The wait only reads its own servers, so a fake file object is enough here. */
function fakeExtension(sessionId: string, servers: string[]) {
  return {
    dir: `/tmp/paseo-omo-mcp-${sessionId}`,
    file: `/tmp/paseo-omo-mcp-${sessionId}/mcp-extension.mjs`,
    servers,
    cleanup: async () => {},
  };
}

/** Real timers still run under fake ones; this is how open() gets past real fs I/O. */
const realSetTimeout: typeof setTimeout = setTimeout;

async function settleRealIo(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
}

function completion(promise: Promise<void>): { done: boolean } {
  const state = { done: false };
  void promise.then(
    () => {
      state.done = true;
    },
    () => {
      state.done = true;
    },
  );
  return state;
}

describe("spawn arguments", () => {
  it("carries the session's MCP extension, the workers extension, and the title", () => {
    const { proc } = directSession({
      config: sessionConfig({ title: "Fix the flaky test" }),
      mcpExtension: {
        dir: "/tmp/paseo-omo-mcp-direct",
        file: "/tmp/paseo-omo-mcp-direct/mcp-extension.mjs",
        servers: ["probe"],
        cleanup: async () => {},
      },
    });

    const args = proc.options.args;
    expect(args.slice(0, 2)).toEqual(["--mode", "rpc"]);
    expect(extensionArgs(args)).toEqual([
      "/tmp/paseo-omo-mcp-direct/mcp-extension.mjs",
      workersExtensionPath(),
    ]);
    expect(args.slice(args.indexOf("--name"), args.indexOf("--name") + 2)).toEqual(["--name", "Fix the flaky test"]);
  });

  it("still loads the workers extension without MCP servers, and skips an empty title", () => {
    const { proc } = directSession({ config: sessionConfig({ title: "   " }) });

    const args = proc.options.args;
    expect(extensionArgs(args)).toEqual([workersExtensionPath()]);
    expect(args).not.toContain("--name");
  });

  it("names the workers source by its installed path", () => {
    expect(workersExtensionPath()).toMatch(/extension[/\\]omo-tools\.ts$/);
  });
});

describe("selectWorkersExtension", () => {
  const build = vi.fn();

  beforeEach(() => build.mockReset());

  it("prefers the TypeScript source while no load has failed", () => {
    const chosen = selectWorkersExtension(
      { tsPath: "/p/extension/omo-tools.ts", bundlePath: "/p/.qa/omo-tools.mjs" },
      { exists: (path) => path === "/p/extension/omo-tools.ts", build },
    );
    expect(chosen).toBe("/p/extension/omo-tools.ts");
    expect(build).not.toHaveBeenCalled();
  });

  it("builds and uses the bundle after a recorded load failure", () => {
    const bundle = "/p/.qa/omo-tools.mjs";
    const exists = (path: string) => path === "/p/extension/omo-tools.ts" || (build.mock.calls.length > 0 && path === bundle);
    const chosen = selectWorkersExtension(
      { tsPath: "/p/extension/omo-tools.ts", bundlePath: bundle, tsLoadFailed: true, bunAvailable: true },
      { exists, build },
    );
    expect(build).toHaveBeenCalledWith({ tsPath: "/p/extension/omo-tools.ts", bundlePath: bundle });
    expect(chosen).toBe(bundle);
  });

  it("falls back to an existing bundle, then the source, when the build cannot run", () => {
    const chosen = selectWorkersExtension(
      { tsPath: "/p/extension/omo-tools.ts", bundlePath: "/p/.qa/omo-tools.mjs", tsLoadFailed: true },
      { exists: (path) => path === "/p/.qa/omo-tools.mjs", build },
    );
    expect(chosen).toBe("/p/.qa/omo-tools.mjs");
    expect(build).not.toHaveBeenCalled();

    const none = selectWorkersExtension(
      { tsPath: "/p/extension/omo-tools.ts", bundlePath: "/p/.qa/omo-tools.mjs" },
      { exists: () => false, build },
    );
    expect(none).toBe("/p/extension/omo-tools.ts");
  });
});

describe("session lifetime", () => {
  it("opens with the persistence envelope and the mapping notices behind it", async () => {
    const sessionFile = join(agentDir, "sessions", "opened.jsonl");
    harnessState.state = { sessionFile };
    const { session, events } = directSession({
      notices: [{ id: "mcp-skip-broken", severity: "warning", title: 'MCP server "broken" was not injected', description: "stdio server needs a command" }],
    });

    await session.open("open-1", "skip");

    const opened = events.findIndex((event) => event.type === "session.opened");
    const notice = events.findIndex((event) => event.type === "session.notice");
    expect(events[opened]).toMatchObject({
      type: "session.opened",
      requestId: "open-1",
      persistence: { version: 1, data: { sessionFile } },
    });
    expect(notice).toBeGreaterThan(opened);
    expect(events[notice]).toMatchObject({
      type: "session.notice",
      notice: { id: "mcp-skip-broken", severity: "warning" },
    });
  });

  it("publishes one notice per skipped or warned server and still injects its valid neighbor", async () => {
    const { connection, events } = await connect();
    await openSession(connection, {
      sessionId: "mcp-notices",
      config: {
        mcpServers: {
          broken: { type: "stdio", args: ["-e", "0"] } as unknown as ProviderMcpServerConfig,
          working: { type: "stdio", command: "node", args: ["-e", "0"] },
          "a.b": { type: "http", url: "https://example.test/first" },
          "a/b": { type: "http", url: "https://example.test/second" },
          "": { type: "http", url: "https://example.test/empty" },
          "   ": { type: "http", url: "https://example.test/blank" },
        },
      },
    });

    const published = notices(events);
    const ids = published.map((notice) => notice.id);
    expect(published).toHaveLength(4);
    expect(new Set(ids).size).toBe(ids.length);
    expect(published.find((notice) => notice.id === "mcp-skip-broken")).toMatchObject({ severity: "warning" });
    expect(ids.filter((id) => /^mcp-skip-\d+$/.test(id))).toHaveLength(2);
    expect(ids).toContain("mcp-warning-a_b");

    const source = await readFile(mcpExtensionArg(sessionProcess().options.args), "utf8");
    expect(source).toContain('pi.registerMcpServer("working"');
    expect(source).toContain('pi.registerMcpServer("a_b"');
    expect(source).not.toContain("broken");
    expect(source).not.toContain("example.test/second");
  });

  it("reuses the same extension file across suspend and resume in one process", async () => {
    const mapping = mapMcpServers({ probe: { type: "stdio", command: "node", args: ["-e", "0"] } }, { OMO_CODING_AGENT_DIR: agentDir });
    const extension = await createMcpExtensionFile(mapping, { sessionId: "resume-1" });
    harnessState.state = { sessionFile: join(agentDir, "sessions", "resume.jsonl") };
    const { session } = directSession({ mcpExtension: extension, mcpSecrets: mapping.secrets });

    await session.open("open-1", "skip");
    const first = sessionProcess();
    await session.suspend();
    const beforeResume = harnessState.processes.length;
    await session.resume();
    const resumed = sessionProcess(beforeResume);

    expect(resumed).not.toBe(first);
    expect(extensionArgs(resumed.options.args)).toEqual(extensionArgs(first.options.args));
    expect(mcpExtensionArg(resumed.options.args)).toBe(extension.file);
    await expect(stat(extension.file)).resolves.toBeTruthy();
  });

  it("rewrites a deleted extension file before the resumed child starts", async () => {
    const sessionFile = join(agentDir, "sessions", "deleted.jsonl");
    await mkdir(dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, '{"type":"message"}\n');
    const mapping = mapMcpServers(
      { probe: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer deleted-file-secret" } } },
      { OMO_CODING_AGENT_DIR: agentDir },
    );
    const extension = await createMcpExtensionFile(mapping, { sessionId: "deleted-1" });
    const cleaned = vi.spyOn(extension, "cleanup");
    harnessState.state = { sessionFile };
    const { session, logs } = directSession({
      config: sessionConfig({ mcpServers: { probe: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer deleted-file-secret" } } } }),
      mcpExtension: extension,
      mcpSecrets: mapping.secrets,
    });

    await session.open("open-1", "skip");
    await session.suspend();
    await rm(extension.file);
    await expect(stat(extension.file)).rejects.toMatchObject({ code: "ENOENT" });
    const beforeResume = harnessState.processes.length;
    await session.resume();
    const resumed = sessionProcess(beforeResume);

    const rewritten = mcpExtensionArg(resumed.options.args);
    expect(rewritten).not.toBe(extension.file);
    await expect(stat(rewritten)).resolves.toBeTruthy();
    await expect(readFile(rewritten, "utf8")).resolves.toContain("probe");
    expect(cleaned).toHaveBeenCalled();
    expect(logs.some((line) => /re-injected 1 MCP server/.test(line))).toBe(true);
    await expect(stat(sessionFile)).resolves.toBeTruthy();
  });

  it("resumes without an extension when no server can be re-injected", async () => {
    const sessionFile = join(agentDir, "sessions", "empty.jsonl");
    await mkdir(dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, '{"type":"message"}\n');
    const mapping = mapMcpServers({ probe: { type: "http", url: "http://127.0.0.1:9/mcp" } }, { OMO_CODING_AGENT_DIR: agentDir });
    const extension = await createMcpExtensionFile(mapping, { sessionId: "empty-1" });
    harnessState.state = { sessionFile };
    const { session, logs } = directSession({ mcpExtension: extension, mcpSecrets: mapping.secrets });

    await session.open("open-1", "skip");
    await session.suspend();
    await rm(extension.file);
    const beforeResume = harnessState.processes.length;
    await session.resume();
    const resumed = sessionProcess(beforeResume);

    expect(extensionArgs(resumed.options.args)).toEqual([workersExtensionPath()]);
    expect(logs.filter((line) => /no server can be re-injected/.test(line))).toHaveLength(1);
    await expect(stat(extension.file)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(sessionFile)).resolves.toBeTruthy();
  });

  it("removes its extension on close, keeps the session file, and stops the child", async () => {
    const sessionFile = join(agentDir, "sessions", "kept.jsonl");
    await mkdir(dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, '{"type":"message"}\n');
    const mapping = mapMcpServers({ probe: { type: "http", url: "http://127.0.0.1:9/mcp" } }, { OMO_CODING_AGENT_DIR: agentDir });
    const extension = await createMcpExtensionFile(mapping, { sessionId: "close-1" });
    const { session, proc } = directSession({ mcpExtension: extension, mcpSecrets: mapping.secrets });

    await session.close();
    await session.close();

    expect(proc.stopped).toBe(true);
    await expect(stat(extension.file)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(sessionFile)).resolves.toBeTruthy();
  });

  it("gives each new connection its own extension file and keeps the JSONL", async () => {
    const sessionFile = join(agentDir, "sessions", "restart.jsonl");
    await mkdir(dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, '{"type":"message"}\n');
    const hindsight: Record<string, ProviderMcpServerConfig> = {
      "hindsight-memory": {
        type: "http",
        url: "http://127.0.0.1:9/mcp",
        headers: { Authorization: "Bearer hindsight-secret-value" },
      },
    };

    // A daemon restart: a second connection has no memory of the first file, so
    // both must come from this open request's own `mcpServers`.
    const first = await connect();
    await openSession(first.connection, { sessionId: "restart-a", config: { mcpServers: hindsight, title: "Restarted" } });
    const firstFile = mcpExtensionArg(sessionProcess().options.args);
    const second = await connect();
    await openSession(second.connection, { sessionId: "restart-b", config: { mcpServers: hindsight } });
    const secondFile = mcpExtensionArg(sessionProcess().options.args);

    expect(secondFile).not.toBe(firstFile);
    for (const file of [firstFile, secondFile]) {
      await expect(readFile(file, "utf8")).resolves.toContain("hindsight-memory");
      await expect(stat(file)).resolves.toBeTruthy();
    }

    const published = [first.events, second.events].flatMap((events) => events.map((event) => JSON.stringify(event)));
    for (const entry of published) expect(entry).not.toContain("hindsight-secret-value");

    await first.connection.close();
    await second.connection.close();
    for (const file of [firstFile, secondFile]) {
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(stat(sessionFile)).resolves.toBeTruthy();
  });

  it("cleans the open sessions' temp directories when the connection closes", async () => {
    const { connection } = await connect();
    await openSession(connection, {
      sessionId: "close-connection",
      config: { mcpServers: { probe: { type: "stdio", command: "node", args: ["-e", "0"] } } },
    });
    const file = mcpExtensionArg(sessionProcess().options.args);

    await connection.close();

    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(harnessState.processes.filter((proc) => !proc.options.args.includes("--no-session")).every((proc) => proc.stopped)).toBe(true);
  });

  it("gives a reopened session distinct turn ids instead of restarting at turn-1", async () => {
    const sessionFile = join(agentDir, "sessions", "reopened.jsonl");
    harnessState.state = { sessionFile };

    const first = directSession();
    await first.session.open("open-first", "skip");
    first.session.prompt("client-1", "first", [], false);
    await first.session.close();

    const second = directSession();
    await second.session.open("open-second", "skip");
    second.session.prompt("client-2", "second", [], false);

    const [firstTurnId] = startedTurnIds(first.events);
    const [secondTurnId] = startedTurnIds(second.events);
    const firstPrompt = first.events.find(
      (event): event is Extract<ProviderEvent, { type: "session.prompt_result" }> => event.type === "session.prompt_result",
    );
    const firstUser = first.events.find(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item" && event.item.type === "user_message",
    );
    expect(firstTurnId).toMatch(/^turn-[0-9a-f]{8}-1$/);
    expect(secondTurnId).toMatch(/^turn-[0-9a-f]{8}-1$/);
    expect(firstTurnId).not.toBe("turn-1");
    expect(secondTurnId).not.toBe(firstTurnId);
    expect(firstPrompt?.result).toMatchObject({ type: "turn", turnId: firstTurnId });
    expect(firstUser?.item.id).toBe(`user-${firstTurnId?.slice(5, -2)}-1`);
  });

  it("waits for the OmO child to exit before acknowledging session.close", async () => {
    harnessState.holdExit = true;
    const { connection, events } = await connect();
    await openSession(connection, { sessionId: "close-wait" });

    const closed = nextEvent(connection, (event) => event.type === "session.closed" && event.sessionId === "close-wait");
    const completed = nextEvent(connection, (event) => event.type === "request.completed" && event.requestId === "close-wait-1");
    await connection.send({ type: "session.close", requestId: "close-wait-1", sessionId: "close-wait" });
    await settleRealIo();

    expect(events.some((event) => event.type === "session.closed")).toBe(false);
    expect(events.some((event) => event.type === "request.completed" && event.requestId === "close-wait-1")).toBe(false);

    harnessState.releaseExit?.();
    await Promise.all([closed, completed]);
    expect(events.filter((event) => event.type === "session.closed" && event.sessionId === "close-wait")).toHaveLength(1);
  });

  it("still completes session.close after the exit grace when the child never exits", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    harnessState.holdExit = true;
    const { connection, events } = await connect();
    await openSession(connection, { sessionId: "close-bound" });
    vi.useFakeTimers();

    const closed = nextEvent(connection, (event) => event.type === "session.closed" && event.sessionId === "close-bound");
    const completed = nextEvent(connection, (event) => event.type === "request.completed" && event.requestId === "close-bound-1");
    await connection.send({ type: "session.close", requestId: "close-bound-1", sessionId: "close-bound" });
    await vi.advanceTimersByTimeAsync(CLOSE_EXIT_WAIT_MS - 1);
    expect(events.some((event) => event.type === "session.closed")).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([closed, completed]);
    expect(events.filter((event) => event.type === "session.closed" && event.sessionId === "close-bound")).toHaveLength(1);
    expect(logs.mock.calls.some(([line]) => String(line).includes("still running after close grace"))).toBe(true);
    logs.mockRestore();
  });
});

describe("MCP connect wait", () => {
  /** Every injected name connected on the first read. */
  function allConnected(names: readonly string[]) {
    return { mcpServers: names.map((name) => ({ name, status: "connected" })) };
  }

  it("A: open waits for the first connected read and publishes ready without a notice", async () => {
    vi.useFakeTimers();
    harnessState.surface = () => allConnected(["alpha", "beta"]);
    const { session, events, failures } = directSession({
      mcpExtension: fakeExtension("wait-a", ["alpha", "beta"]),
    });

    const opening = session.open("open-1", "skip");
    const done = completion(opening);
    await settleRealIo();
    await vi.advanceTimersByTimeAsync(2_000);
    await opening;

    expect(done.done).toBe(true);
    expect(harnessState.surfaceCalls[0]).toBe(1);
    expect(events.some((event) => event.type === "session.ready")).toBe(true);
    expect(notices(events)).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("B: open waits out a server that connects only just before the window closes", async () => {
    vi.useFakeTimers();
    let firstPoll: number | undefined;
    harnessState.surface = () => {
      firstPoll ??= Date.now();
      const connected = Date.now() - firstPoll >= MCP_CONNECT_TIMEOUT_MS - 100;
      return { mcpServers: [{ name: "alpha", status: connected ? "connected" : "connecting" }] };
    };
    const { session, events, failures } = directSession({ mcpExtension: fakeExtension("wait-b", ["alpha"]) });

    const opening = session.open("open-1", "skip");
    const done = completion(opening);
    await settleRealIo();
    await vi.advanceTimersByTimeAsync(MCP_CONNECT_TIMEOUT_MS);
    expect(done.done).toBe(false);
    expect(events.some((event) => event.type === "session.ready")).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    await opening;

    expect(done.done).toBe(true);
    expect(events.some((event) => event.type === "session.ready")).toBe(true);
    expect(notices(events)).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("C: open times out with exactly one notice, still publishes ready, and never throws", async () => {
    vi.useFakeTimers();
    harnessState.surface = () => ({
      mcpServers: [
        { name: "alpha", status: "connecting" },
        { name: "beta", status: "idle" },
      ],
    });
    const { session, events, failures } = directSession({
      mcpExtension: fakeExtension("wait-c", ["alpha", "beta"]),
    });

    const opening = session.open("open-1", "skip");
    await settleRealIo();
    await vi.advanceTimersByTimeAsync(MCP_CONNECT_TIMEOUT_MS + 2_000);
    await opening;

    const list = notices(events);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "mcp-connect-timeout", severity: "warning" });
    expect(list[0]?.title).toContain("alpha");
    expect(list[0]?.title).toContain("beta");
    expect(events.some((event) => event.type === "session.ready")).toBe(true);
    expect(failures).toEqual([]);
    expect(harnessState.surfaceCalls[0]).toBe(1 + MCP_CONNECT_TIMEOUT_MS / 250);
  });

  /** A resumed child whose MCP extension file still exists needs no rewrite. */
  async function resumableSession(sessionId: string, surface: (processIndex: number) => unknown) {
    const mapping = mapMcpServers(
      { probe: { type: "stdio", command: "node", args: ["-e", "0"] } },
      { OMO_CODING_AGENT_DIR: agentDir },
    );
    const extension = await createMcpExtensionFile(mapping, { sessionId });
    harnessState.surface = (processIndex) => surface(processIndex);
    const created = directSession({ paseoSessionId: sessionId, mcpExtension: extension, mcpSecrets: mapping.secrets });
    const opening = created.session.open("open-1", "skip");
    await settleRealIo();
    await vi.advanceTimersByTimeAsync(2_000);
    await opening;
    await created.session.suspend();
    return created;
  }

  it("D: resume waits for the resumed child's connected read before returning", async () => {
    vi.useFakeTimers();
    const { session, events, failures } = await resumableSession("wait-resume-d", () => allConnected(["probe"]));

    const resuming = session.resume();
    const done = completion(resuming);
    await vi.advanceTimersByTimeAsync(2_000);
    await resuming;

    expect(done.done).toBe(true);
    expect(harnessState.surfaceCalls[1]).toBe(1);
    expect(notices(events)).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("E: resume waits out a late connection without a notice", async () => {
    vi.useFakeTimers();
    let firstPoll: number | undefined;
    const { session, events, failures } = await resumableSession("wait-resume-e", (processIndex) => {
      if (processIndex === 0) return allConnected(["probe"]);
      firstPoll ??= Date.now();
      const connected = Date.now() - firstPoll >= MCP_CONNECT_TIMEOUT_MS - 100;
      return { mcpServers: [{ name: "probe", status: connected ? "connected" : "connecting" }] };
    });

    const resuming = session.resume();
    const done = completion(resuming);
    await vi.advanceTimersByTimeAsync(MCP_CONNECT_TIMEOUT_MS);
    expect(done.done).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    await resuming;

    expect(done.done).toBe(true);
    expect(notices(events)).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("F: resume times out with one notice and still returns", async () => {
    vi.useFakeTimers();
    const { session, events, failures } = await resumableSession("wait-resume-f", (processIndex) =>
      processIndex === 0 ? allConnected(["probe"]) : { mcpServers: [{ name: "probe", status: "connecting" }] },
    );

    const resuming = session.resume();
    const done = completion(resuming);
    await vi.advanceTimersByTimeAsync(MCP_CONNECT_TIMEOUT_MS + 2_000);
    await resuming;

    expect(done.done).toBe(true);
    const list = notices(events);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "mcp-connect-timeout", severity: "warning" });
    expect(list[0]?.title).toContain("probe");
    expect(failures).toEqual([]);
  });

  it("G: a terminal server ends the wait at once and is the only one named", async () => {
    vi.useFakeTimers();
    harnessState.surface = () => ({
      mcpServers: [
        { name: "dead", status: "degraded" },
        { name: "alive", status: "connected" },
      ],
    });
    const { session, events, failures, proc } = directSession({
      mcpExtension: fakeExtension("wait-g", ["dead", "alive"]),
    });

    const opening = session.open("open-1", "skip");
    const done = completion(opening);
    await settleRealIo();
    await vi.advanceTimersByTimeAsync(2_000);
    await opening;

    expect(done.done).toBe(true);
    expect(harnessState.surfaceCalls[0]).toBe(1);
    const list = notices(events);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "mcp-connect-incomplete", severity: "warning" });
    expect(list[0]?.title).toContain("dead");
    expect(list[0]?.title).not.toContain("alive");
    expect(events.some((event) => event.type === "session.ready")).toBe(true);
    expect(proc.stopped).toBe(false);
    expect(failures).toEqual([]);
  });

  it("H: a stuck server delays only its own session", async () => {
    vi.useFakeTimers();
    harnessState.surface = (processIndex) =>
      processIndex === 0
        ? { mcpServers: [{ name: "slow", status: "connecting" }] }
        : allConnected(["fast"]);
    const slow = directSession({ paseoSessionId: "iso-slow", mcpExtension: fakeExtension("wait-h-slow", ["slow"]) });
    const fast = directSession({ paseoSessionId: "iso-fast", mcpExtension: fakeExtension("wait-h-fast", ["fast"]) });

    const slowOpening = slow.session.open("open-slow", "skip");
    const fastOpening = fast.session.open("open-fast", "skip");
    const slowDone = completion(slowOpening);
    const fastDone = completion(fastOpening);
    await settleRealIo();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(fastDone.done).toBe(true);
    expect(slowDone.done).toBe(false);
    expect(fast.events.some((event) => event.type === "session.ready")).toBe(true);
    expect(slow.events.some((event) => event.type === "session.ready")).toBe(false);

    await vi.advanceTimersByTimeAsync(MCP_CONNECT_TIMEOUT_MS + 2_000);
    await slowOpening;
    await fastOpening;

    expect(slowDone.done).toBe(true);
    expect(notices(fast.events)).toEqual([]);
    const slowNotices = notices(slow.events);
    expect(slowNotices).toHaveLength(1);
    expect(slowNotices[0]?.title).toContain("slow");
    expect(harnessState.surfaceCalls[0]).toBe(1 + MCP_CONNECT_TIMEOUT_MS / 250);
    expect(harnessState.surfaceCalls[1]).toBe(1);
  });

  it("reads no surfaces at all when no MCP extension is configured", async () => {
    const { session, events, failures } = directSession();

    await session.open("open-1", "skip");

    expect(harnessState.surfaceCalls[0]).toBe(0);
    expect(events.some((event) => event.type === "session.ready")).toBe(true);
    expect(failures).toEqual([]);
  });
});

describe("runtime failure classification", () => {
  const lockStderr =
    'Not opened: This session is open in another process (pid 430355 in "/tmp/tp0"); opening it here would start a second run of the same session. Quit it there, then open it again.';

  it("turns the lock refusal into one fixed sentence, dropping the rest of the stderr", () => {
    expect(runtimeFailureMessage(1, `${lockStderr} token=ghp_lock_secret`)).toBe(
      "This session is open in another process (pid 430355); close it there and reopen.",
    );
  });

  it("reports only the exit code when the stderr says nothing classifiable", () => {
    expect(runtimeFailureMessage(1, "Error: Authorization: Bearer ghp_exit_secret\nstack…")).toBe("OmO exited with code 1");
    expect(runtimeFailureMessage(null, "")).toBe("OmO exited with code null");
  });

  it("never publishes a secret that was only in the child's stderr", () => {
    const { proc, failures, events } = directSession({ mcpSecrets: ["ghp_exit_secret"] });

    proc.options.onExit({ code: 1, signal: null, stderr: `fatal: OPENAI_KEY=ghp_exit_secret\n${lockStderr}` });

    expect(failures).toEqual(["This session is open in another process (pid 430355); close it there and reopen."]);
    for (const message of failures) expect(message).not.toContain("ghp_exit_secret");
    expect(JSON.stringify(events)).not.toContain("ghp_exit_secret");
  });
});

/**
 * A partial OmoSession built the way `rewind.test.ts` builds one: no
 * constructor, so the redaction has to tolerate options without secrets and
 * state assigned field by field.
 */
function harness(options: { secrets?: readonly string[]; call?: (command: string) => Promise<unknown> } = {}) {
  const events: ProviderEvent[] = [];
  const logs: string[] = [];
  const session: OmoSession = Object.create(OmoSession.prototype);
  const call = options.call ?? (async () => ({}));
  Object.assign(session, {
    options: {
      paseoSessionId: "agent-1",
      log: (message: string) => logs.push(message),
      emit: (event: ProviderEvent) => events.push(event),
      onRuntimeFailure: vi.fn(),
      ...(options.secrets ? { mcpSecrets: options.secrets } : {}),
    },
    closed: false,
    suspended: false,
    turnSeq: 0,
    messageSeq: 0,
    activeTurnId: null,
    textBuffers: new Map(),
    flushTimers: new Map(),
    toolCalls: new Map(),
    pendingUi: new Map(),
    taskStates: new Map(),
    pendingUserEchoes: [],
    pendingTodoItems: undefined,
    todoCardReady: undefined,
    turnSteps: [],
    turnToolStarts: new Map<string, number>(),
    turnToolRuns: [],
    state: {},
    config: { cwd: "/tmp" },
    proc: {
      call: vi.fn(call),
      request: vi.fn(async (command: string) => ({ type: "response" as const, command, success: true, data: await call(command) })),
      stop: vi.fn(),
      whenExited: Promise.resolve(),
      notify: vi.fn(),
    },
  });
  return { session, events, logs };
}

describe("classified values at every published boundary", () => {
  it("holds a streaming snapshot that ends inside a classified value", () => {
    vi.useFakeTimers();
    const secret = "ghp_stream_secret_value";
    const { session, events } = harness({ secrets: [secret] });

    session["handleStream"]({ type: "text_start", contentIndex: 0 });
    session["handleStream"]({ type: "text_delta", contentIndex: 0, delta: "token is ghp_stream_" });
    vi.advanceTimersByTime(200);
    expect(JSON.stringify(events)).not.toContain("ghp_stream_");
    expect(timeline(events).filter((event) => event.item.type === "assistant_message")).toEqual([]);

    session["handleStream"]({ type: "text_delta", contentIndex: 0, delta: "secret_value, done" });
    vi.advanceTimersByTime(200);

    const [answer] = timeline(events).filter((event) => event.item.type === "assistant_message").slice(-1);
    expect(answer?.item).toMatchObject({ text: "token is [redacted], done" });
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("publishes a held snapshot when the turn ends, redacting any complete value", () => {
    vi.useFakeTimers();
    const secret = "ghp_held_secret";
    const { session, events } = harness({ secrets: [secret] });

    session["handleStream"]({ type: "text_start", contentIndex: 0 });
    session["handleStream"]({ type: "text_delta", contentIndex: 0, delta: `value ${secret}` });
    session["handleStream"]({ type: "text_end", contentIndex: 0, content: `value ${secret} and ghp_held_sec` });
    vi.advanceTimersByTime(200);
    expect(timeline(events)).toEqual([]);

    session["flushAll"]();

    // Forcing is what lets the turn end: the buffer does not stay invisible.
    const published = timeline(events).filter((event) => event.item.type === "assistant_message");
    expect(published).toHaveLength(1);
    const text = published[0]?.item.type === "assistant_message" ? published[0].item.text : "";
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(secret);
  });

  it("redacts replayed tool call arguments and text", async () => {
    const call = async (command: string) => {
      if (command === "get_entries") return { entries: [], leafId: undefined };
      if (command === "get_messages") {
        return {
          messages: [
            {
              role: "assistant",
              content: [
                { type: "toolCall", id: "call-1", name: "mcp_probe_ping", arguments: { token: "ghp_replay_secret" } },
                { type: "text", text: "used ghp_replay_secret" },
              ],
            },
          ],
        };
      }
      throw new Error(`unexpected ${command}`);
    };
    const { session, events } = harness({ secrets: ["ghp_replay_secret"], call });

    await session["replay"]();

    const published = JSON.stringify(events);
    expect(published).not.toContain("ghp_replay_secret");
    expect(published).toContain("[redacted]");
  });

  it("redacts reasoning text", () => {
    const { session, events } = harness({ secrets: ["ghp_reason_secret"] });

    session["handleStream"]({ type: "thinking_start", contentIndex: 1 });
    session["handleStream"]({ type: "thinking_end", contentIndex: 1, content: "comparing ghp_reason_secret now" });

    const reasoning = timeline(events).filter((event) => event.item.type === "reasoning");
    expect(reasoning.at(-1)?.item).toMatchObject({ text: "comparing [redacted] now" });
  });

  it("redacts a partial tool result while it streams", () => {
    const { session, events } = harness({ secrets: ["ghp_partial_secret"] });

    session["handleTool"]({
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "echo" },
      partialResult: { content: [{ type: "text", text: "leaked ghp_partial_secret" }] },
    });

    const published = JSON.stringify(events);
    expect(published).not.toContain("ghp_partial_secret");
    expect(published).toContain("[redacted]");
  });

  it("redacts an extension notice title", () => {
    const { session, events } = harness({ secrets: ["ghp_notice_secret"] });

    session["handleEvent"]({
      type: "extension_ui_request",
      id: "notify-1",
      method: "notify",
      notifyType: "warning",
      message: "server rejected ghp_notice_secret",
    });

    const notice = events.find((event) => event.type === "session.notice");
    expect(notice).toMatchObject({ notice: { title: "server rejected [redacted]" } });
  });

  it("redacts a log line built from a failure message", async () => {
    const call = async (command: string) => {
      if (command === "get_available_models") return { models: [] };
      throw new Error(`OmO rejected ghp_log_secret`);
    };
    const { session, logs } = harness({ secrets: ["ghp_log_secret"], call });

    await session["refreshCatalog"]();

    const joined = logs.join("\n");
    expect(joined).toContain("get_commands failed");
    expect(joined).not.toContain("ghp_log_secret");
    expect(joined).toContain("[redacted]");
  });

  it("redacts what it publishes and keeps ordinary configuration verbatim", () => {
    const mapping = mapMcpServers(
      {
        "stdio-a": {
          type: "stdio",
          command: "node",
          args: ["--home", "${HOME}"],
          env: {
            GITHUB_TOKEN: "ghp_env_value",
            OPENAI_KEY: "sk-openai-value",
            GITHUB_PAT: "pat-value-123",
            DEBUG: "1",
            PORT: "3000",
            AUTHORS: "team",
            TOKENIZERS: "fast",
            AUTH_MODE: "local",
          },
        },
        "http-upper": {
          type: "http",
          url: "http://127.0.0.1:9/mcp",
          headers: { Authorization: "Bearer header-token-value", "Content-Type": "application/json" },
        },
        "http-lower": {
          type: "http",
          url: "https://example.test/mcp",
          headers: { authorization: "Bearer lower-token-value" },
        },
      },
      { OMO_CODING_AGENT_DIR: agentDir, GITHUB_TOKEN: "ghp_env_value", HOME: "/home/person" },
    );
    const { session, events } = harness({ secrets: mapping.secrets });

    session["handleTool"]({
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      args: {
        command: [
          `curl -H 'Authorization: Bearer header-token-value'`,
          `-H 'authorization: Bearer lower-token-value'`,
          "env GITHUB_TOKEN=ghp_env_value OPENAI_KEY=sk-openai-value GITHUB_PAT=pat-value-123",
          "DEBUG=1 PORT=3000 AUTHORS=team TOKENIZERS=fast AUTH_MODE=local",
          "Content-Type=application/json --home /home/person",
        ].join(" "),
      },
      result: "ok",
    });

    const published = JSON.stringify(events.filter((event) => event.type === "timeline.item"));
    for (const secret of mapping.secrets) expect(published).not.toContain(secret);
    expect(published).toContain("Authorization: Bearer [redacted]");
    expect(published).toContain("authorization: Bearer [redacted]");
    for (const ordinary of ["DEBUG=1", "PORT=3000", "Content-Type", "AUTHORS=team", "TOKENIZERS=fast", "AUTH_MODE=local", "/home/person"]) {
      expect(published).toContain(ordinary);
    }
  });
});
