// @vitest-environment node
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderConfigState,
  ProviderConnection,
  ProviderEvent,
  ProviderPersistence,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * The child is faked, so every case drives the real provider and session code
 * against a recorded RPC surface. Rewind, title and config parity are pinned at
 * the provider boundary: what Paseo is told, never what an internal helper does.
 */
const harness = vi.hoisted(() => ({
  processes: [] as Array<{
    options: {
      launch: { command: string; base: string[]; origin: string };
      args: string[];
      cwd: string;
      env: Record<string, string>;
      onEvent(event: Record<string, unknown>): void;
      onExit(info: { code: number | null; signal: string | null; stderr: string }): void;
    };
    started: boolean;
    stopped: boolean;
  }>,
  state: {} as Record<string, unknown>,
  entries: [] as unknown[],
  messages: [] as unknown[],
  /** Reply to `navigate_tree`; overridden per test to model a refusal. */
  navigate: { outcome: "navigated", leafId: "leaf-0" } as Record<string, unknown>,
  navigateCalls: [] as Array<{ command: string; params: unknown }>,
}));

vi.mock("./omo-process.js", () => {
  class OmoProcess {
    started = false;
    stopped = false;
    readonly whenExited = Promise.resolve();
    readonly options: {
      launch: { command: string; base: string[]; origin: string };
      args: string[];
      cwd: string;
      env: Record<string, string>;
      onEvent(event: Record<string, unknown>): void;
      onExit(info: { code: number | null; signal: string | null; stderr: string }): void;
    };

    constructor(options: OmoProcess["options"]) {
      this.options = options;
      harness.processes.push(this);
    }

    get stderr(): string {
      return "";
    }

    get exitCode(): number | null {
      return null;
    }

    start(): void {
      this.started = true;
    }

    stop(): void {
      this.stopped = true;
    }

    notify(): void {}

    async request(command: string, params?: unknown) {
      harness.navigateCalls.push({ command, params });
      if (command === "navigate_tree") {
        return { type: "response" as const, command, success: true, data: harness.navigate };
      }
      return { type: "response" as const, command, success: true, data: await this.answer(command) };
    }

    async call(command: string) {
      return this.answer(command);
    }

    private async answer(command: string): Promise<unknown> {
      if (command === "get_available_models") return { models: [] };
      if (command === "get_commands") return { commands: [] };
      if (command === "get_state") return harness.state;
      if (command === "get_messages") return { messages: harness.messages };
      if (command === "get_entries") return { entries: harness.entries, leafId: "a1" };
      if (command === "get_session_stats") return { contextUsage: { tokens: 10, contextWindow: 100 } };
      if (command === "get_loaded_surfaces") return { mcpServers: [] };
      throw new Error(`unexpected OmO command: ${command}`);
    }
  }
  return { OmoProcess };
});

import { createOmoProvider } from "./provider.js";

let root: string;
let agentDir: string;
let previousAgentDir: string | undefined;
let previousCommand: string | undefined;
let previousTmp: string | undefined;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  harness.processes.length = 0;
  harness.state = {};
  harness.entries = [];
  harness.messages = [];
  harness.navigate = { outcome: "navigated", leafId: "leaf-0" };
  harness.navigateCalls.length = 0;
  root = await mkdtemp(join(tmpdir(), "omo-parity-"));
  const isolatedTmp = join(root, "tmp");
  await mkdir(isolatedTmp, { recursive: true });
  previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = isolatedTmp;
  agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  previousAgentDir = process.env.OMO_CODING_AGENT_DIR;
  process.env.OMO_CODING_AGENT_DIR = agentDir;
  previousCommand = process.env.PASEO_OMO_COMMAND;
  process.env.PASEO_OMO_COMMAND = JSON.stringify([join(agentDir, "omo-stub")]);
});

afterEach(async () => {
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

function nextEvent(connection: ProviderConnection, matches: (event: ProviderEvent) => boolean): Promise<void> {
  return new Promise((resolveEvent, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Provider event timed out"));
    }, 10_000);
    const unsubscribe = connection.onEvent((event) => {
      if (matches(event)) {
        clearTimeout(timer);
        unsubscribe();
        resolveEvent();
      }
    });
  });
}

async function connect() {
  const connection = await createOmoProvider().connect({
    versions: [1],
    capabilities: ["session.revert.conversation", "session.persistence"],
  });
  cleanups.push(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return { connection, events };
}

async function openSession(
  connection: ProviderConnection,
  input: {
    sessionId: string;
    config?: Partial<ProviderSessionConfig>;
    persistence?: ProviderPersistence;
    history?: "replay" | "skip";
  },
): Promise<void> {
  const requestId = `open-${input.sessionId}`;
  const opened = nextEvent(
    connection,
    (event) => event.type === "session.ready" && event.requestId === requestId,
  );
  await connection.send({
    type: "session.open",
    requestId,
    sessionId: input.sessionId,
    history: input.history ?? "skip",
    config: sessionConfig(input.config),
    ...(input.persistence ? { persistence: input.persistence } : {}),
  });
  await opened;
}

function failed(events: readonly ProviderEvent[], requestId: string) {
  return events.filter(
    (event): event is Extract<ProviderEvent, { type: "request.failed" }> =>
      event.type === "request.failed" && event.requestId === requestId,
  );
}

function completed(events: readonly ProviderEvent[], requestId: string) {
  return events.filter(
    (event): event is Extract<ProviderEvent, { type: "request.completed" }> =>
      event.type === "request.completed" && event.requestId === requestId,
  );
}

function opened(events: readonly ProviderEvent[], requestId: string) {
  return events.filter(
    (event): event is Extract<ProviderEvent, { type: "session.opened" }> =>
      event.type === "session.opened" && event.requestId === requestId,
  ).at(-1);
}

function lastConfig(events: readonly ProviderEvent[]): ProviderConfigState {
  const configs = events.flatMap((event) => (event.type === "session.config" ? [event.config] : []));
  const config = configs.at(-1);
  if (!config) throw new Error("no session.config event");
  return config;
}

function userReplayEvents(events: readonly ProviderEvent[]) {
  return events.flatMap((event) =>
    event.type === "timeline.item" && event.item.type === "user_message" && event.item.id.startsWith("replay-user-")
      ? [event.item]
      : [],
  );
}

function sessionProcess() {
  const found = harness.processes.filter((proc) => !proc.options.args.includes("--no-session"));
  const last = found.at(-1);
  if (!last) throw new Error("no session process was started");
  return last;
}

it("a: files and both rewind scopes fail clearly and never complete", async () => {
  const { connection, events } = await connect();
  await openSession(connection, { sessionId: "s-scopes" });

  for (const scope of ["files", "both"] as const) {
    const failure = nextEvent(
      connection,
      (event) => event.type === "request.failed" && event.requestId === `revert-${scope}`,
    );
    await connection.send({
      type: "session.revert",
      requestId: `revert-${scope}`,
      sessionId: "s-scopes",
      token: "entry-1",
      scope,
    });
    await failure;

    expect(failed(events, `revert-${scope}`).map((event) => event.error.message)).toEqual([
      `OmO cannot rewind ${scope}`,
    ]);
    expect(completed(events, `revert-${scope}`)).toEqual([]);
    expect(harness.navigateCalls.filter((call) => call.command === "navigate_tree")).toEqual([]);
  }
}, 15_000);

it("b: conversation rewind navigates with the token, and a refusal is a failure", async () => {
  const { connection, events } = await connect();
  await openSession(connection, { sessionId: "s-ok" });

  await connection.send({
    type: "session.revert",
    requestId: "revert-ok",
    sessionId: "s-ok",
    token: "entry-1",
    scope: "conversation",
  });
  await nextEvent(connection, (event) => event.type === "request.completed" && event.requestId === "revert-ok");

  expect(harness.navigateCalls).toEqual([{ command: "navigate_tree", params: { entryId: "entry-1" } }]);
  expect(completed(events, "revert-ok")).toHaveLength(1);

  harness.navigate = { outcome: "cancelled", leafId: "entry-2" };
  const refused = await connect();
  await openSession(refused.connection, { sessionId: "s-no" });
  await refused.connection.send({
    type: "session.revert",
    requestId: "revert-no",
    sessionId: "s-no",
    token: "entry-1",
    scope: "conversation",
  });
  await nextEvent(
    refused.connection,
    (event) => event.type === "request.failed" && event.requestId === "revert-no",
  );

  expect(failed(refused.events, "revert-no").map((event) => event.error.message)).toEqual([
    "OmO refused to rewind to entry entry-1",
  ]);
  expect(completed(refused.events, "revert-no")).toEqual([]);
});

it("c: replay after navigation publishes only the branch before the target, and reopens the same file", async () => {
  harness.entries = [
    { type: "model_change", id: "root", parentId: null },
    { type: "message", id: "u1", parentId: "root", message: { role: "user", content: "First question" } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      message: { role: "assistant", content: [{ type: "text", text: "First answer" }] },
    },
    // Left behind by the rewind: on the tree, off the branch the leaf ends on.
    { type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "Second question" } },
    {
      type: "message",
      id: "a2",
      parentId: "u2",
      message: { role: "assistant", content: [{ type: "text", text: "Second answer" }] },
    },
  ];
  // OmO answers `get_messages` for the active branch only, which now ends at a1.
  harness.messages = [
    { role: "user", content: "First question" },
    { role: "assistant", content: [{ type: "text", text: "First answer" }] },
  ];
  const sessionFile = join(agentDir, "sessions", "--project--", "rewound.jsonl");
  await mkdir(join(agentDir, "sessions", "--project--"), { recursive: true });

  const { connection, events } = await connect();
  harness.state = { sessionFile };
  await openSession(connection, {
    sessionId: "s-replay",
    history: "replay",
    persistence: { version: 1, data: { sessionFile } },
  });

  expect(userReplayEvents(events)).toEqual([
    {
      type: "user_message",
      id: "replay-user-1",
      text: "First question",
      messageId: "u1",
      revertToken: "u1",
    },
  ]);
  expect(userReplayEvents(events).map((item) => item.text)).not.toContain("Second question");

  const reopened = await connect();
  await openSession(reopened.connection, {
    sessionId: "s-reopened",
    persistence: { version: 1, data: { sessionFile } },
  });

  expect(opened(reopened.events, "open-s-reopened")?.persistence).toEqual({
    version: 1,
    data: { sessionFile },
  });
  expect(failed(reopened.events, "open-s-reopened")).toEqual([]);
});

it("d: the title becomes --name and session.opened.title; blank titles add neither", async () => {
  const { connection, events } = await connect();
  await openSession(connection, { sessionId: "s-title", config: { title: "Fix the flaky test" } });

  const args = sessionProcess().options.args;
  expect(args[args.indexOf("--name") + 1]).toBe("Fix the flaky test");
  expect(opened(events, "open-s-title")?.title).toBe("Fix the flaky test");

  const blank = await connect();
  await openSession(blank.connection, { sessionId: "s-blank", config: { title: "   " } });

  const blankArgs = sessionProcess().options.args;
  expect(blankArgs).not.toContain("--name");
  expect(opened(blank.events, "open-s-blank")?.title).toBeUndefined();

  const empty = await connect();
  await openSession(empty.connection, { sessionId: "s-empty", config: { title: "" } });
  expect(sessionProcess().options.args).not.toContain("--name");
  expect(opened(empty.events, "open-s-empty")?.title).toBeUndefined();
});

it("e: configState keeps model/thinking/mode and exposes autoCompactionEnabled only when reported", async () => {
  harness.state = {
    model: { id: "claude-opus-4", provider: "anthropic", name: "Opus" },
    thinkingLevel: "high",
    autoCompactionEnabled: false,
  };
  const { connection, events } = await connect();
  await openSession(connection, { sessionId: "s-config", config: { mode: "auto" } });

  const config = lastConfig(events);
  expect(config.model).toBe("anthropic/claude-opus-4");
  expect(config.thinkingOption).toBe("high");
  expect(config.mode).toBe("auto");
  expect(config.settings?.find((setting) => setting.id === "autoCompactionEnabled")).toEqual({
    type: "toggle",
    id: "autoCompactionEnabled",
    label: "Auto-compaction",
    value: false,
  });

  // Missing from `get_state` means omitted, never reported as off.
  harness.state = {
    model: { id: "claude-opus-4", provider: "anthropic", name: "Opus" },
    thinkingLevel: "high",
  };
  const missing = await connect();
  await openSession(missing.connection, { sessionId: "s-missing", config: { mode: "auto" } });

  const missingConfig = lastConfig(missing.events);
  expect(missingConfig.settings?.some((setting) => setting.id === "autoCompactionEnabled")).toBe(false);
  expect(missingConfig.settings?.some((setting) => setting.id === "autoCompactionEnabled" && "value" in setting)).toBe(
    false,
  );
});

it("f: session open inherits PASEO_OMO_COMMAND from the daemon environment", async () => {
  process.env.PASEO_OMO_COMMAND = JSON.stringify([
    join(agentDir, "omo-daemon-stub"),
    "--omo-senpi-memory-disabled=true",
  ]);
  const { connection } = await connect();
  await openSession(connection, { sessionId: "s-daemon-env" });

  const proc = sessionProcess();
  expect(proc.options.launch.command).toBe(join(agentDir, "omo-daemon-stub"));
  expect(proc.options.launch.base).toEqual(["--omo-senpi-memory-disabled=true"]);
});

it("g: session config.env PASEO_OMO_COMMAND takes precedence over the daemon environment", async () => {
  process.env.PASEO_OMO_COMMAND = JSON.stringify([join(agentDir, "omo-daemon-stub"), "--daemon-flag"]);
  const { connection } = await connect();
  await openSession(connection, {
    sessionId: "s-session-env",
    config: {
      env: {
        PASEO_OMO_COMMAND: JSON.stringify([join(agentDir, "omo-session-stub"), "--session-flag"]),
      },
    },
  });

  const proc = sessionProcess();
  expect(proc.options.launch.command).toBe(join(agentDir, "omo-session-stub"));
  expect(proc.options.launch.base).toEqual(["--session-flag"]);
});
