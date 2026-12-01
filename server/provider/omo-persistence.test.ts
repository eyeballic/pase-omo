// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  processes: [] as Array<{
    args: string[];
    cwd: string;
    stderrText: string;
    exitCodeValue: number | null | undefined;
    started: boolean;
    stopped: boolean;
  }>,
  startup: "ok" as "ok" | "locked" | "failed",
  state: {} as Record<string, unknown>,
  models: [] as Array<{ id: string; provider: string; name: string }>,

  lockStderr:
    'Not opened: This session is open in another process (pid 424242 in "/tmp/x"); opening it here would start a second run of the same session. Quit it there, then open it again.',
  lockMessage: "This session is open in another process (pid 424242); close it there and reopen.",
  fakeSecret: "ghp_task9_fake_secret",
}));

vi.mock("./omo-process.js", () => {
  class OmoProcess {
    started = false;
    stopped = false;
    stderrText = "";
    exitCodeValue: number | null | undefined;
    readonly whenExited = Promise.resolve();
    readonly options: {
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
      return this.stderrText;
    }

    get args(): string[] {
      return this.options.args;
    }

    get cwd(): string {
      return this.options.cwd;
    }

    get exitCode(): number | null | undefined {
      return this.exitCodeValue;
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
      if (command === "get_available_models") return { models: harness.models };
      if (command === "get_commands") return { commands: [] };
      if (command === "get_state") {
        // A refused session must not silence the catalog probe's own child.
        if (harness.startup !== "ok" && !this.options.args.includes("--no-session")) {
          const stderr =
            harness.startup === "locked"
              ? `${harness.lockStderr}\nMCP_TOKEN=${harness.fakeSecret}`
              : `fatal: Authorization: Bearer ${harness.fakeSecret}`;
          this.stderrText = stderr;
          this.exitCodeValue = 1;
          this.options.onExit({ code: 1, signal: null, stderr });
          throw new Error("OmO process exited (code 1)");
        }
        return harness.state;
      }
      if (command === "get_messages") return { messages: [] };
      if (command === "get_entries") return { entries: [] };
      if (command === "get_loaded_surfaces") return { mcpServers: [] };
      throw new Error(`unexpected OmO command: ${command}`);
    }
  }
  return { OmoProcess };
});

import { createOmoProvider } from "./provider.js";

let root: string;
let agentDir: string;
let projectDir: string;
let previousAgentDir: string | undefined;
let previousCommand: string | undefined;
let previousTmp: string | undefined;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  harness.processes.length = 0;
  harness.startup = "ok";
  harness.state = {};
  harness.models = [];
  root = await mkdtemp(join(tmpdir(), "omo-persistence-"));
  const isolatedTmp = join(root, "tmp");
  await mkdir(isolatedTmp, { recursive: true });
  previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = isolatedTmp;
  agentDir = join(root, "agent");
  projectDir = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  previousAgentDir = process.env.OMO_CODING_AGENT_DIR;
  process.env.OMO_CODING_AGENT_DIR = agentDir;
  // The launch only has to resolve; the child itself is mocked above.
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
  return {
    cwd: projectDir,
    // Pinned so the launch never resolves to whichever omo the host installed.
    env: { OMO_CODING_AGENT_DIR: agentDir, PASEO_OMO_COMMAND: JSON.stringify([join(agentDir, "omo-stub")]) },
    mcpServers: {},
    settings: {},
    persist: true,
    ...extra,
  };
}

/** One real session file, header first, exactly as OmO writes it. */
async function writeSessionFile(name: string, header: Record<string, unknown>): Promise<string> {
  const bucket = join(agentDir, "sessions", "--project--");
  await mkdir(bucket, { recursive: true });
  const file = join(bucket, name);
  await writeFile(file, `${JSON.stringify({ type: "session", ...header })}\n${JSON.stringify({ type: "message" })}\n`);
  return file;
}

function sessionHeader(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, cwd: projectDir, timestamp: "2026-11-30T02:29:35.374Z", ...extra };
}

async function connect() {
  const connection = await createOmoProvider().connect({
    versions: [1],
    capabilities: ["session.list", "session.persistence"],
  });
  cleanups.push(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return { connection, events };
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
        return;
      }
      if (event.type !== "request.failed") return;
      clearTimeout(timer);
      unsubscribe();
      reject(new Error(event.error.message));
    });
  });
}

function failedEvents(events: readonly ProviderEvent[]) {
  return events.filter(
    (event): event is Extract<ProviderEvent, { type: "request.failed" }> => event.type === "request.failed",
  );
}

function sessionsEvent(events: readonly ProviderEvent[], requestId: string) {
  return events
    .filter(
      (event): event is Extract<ProviderEvent, { type: "sessions" }> =>
        event.type === "sessions" && event.requestId === requestId,
    )
    .at(-1);
}

function sessionChild() {
  return harness.processes.filter((proc) => proc.started && !proc.args.includes("--no-session")).at(-1);
}

describe("session list", () => {
  it("A: lists a real JSONL as a persistence envelope with its title and mtime", async () => {
    const file = await writeSessionFile(
      "2026-11-30T02-29-35-374Z_01a22a49-480e-753f-bb30-bb4a7a96d6f3.jsonl",
      sessionHeader("01a22a49-480e-753f-bb30-bb4a7a96d6f3", { name: "Persistence round-trip" }),
    );
    const { connection, events } = await connect();

    const requestId = "list-envelope";
    const listed = nextEvent(connection, (event) => event.type === "sessions" && event.requestId === requestId);
    await connection.send({ type: "sessions", requestId });
    await listed;

    const summaries = sessionsEvent(events, requestId)?.sessions ?? [];
    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    const info = await stat(file);
    expect(summary).toMatchObject({
      persistence: { version: 1, data: { sessionFile: file } },
      cwd: resolve(projectDir),
      title: "Persistence round-trip",
    });
    expect(summary?.updatedAt).toBe(info.mtime.toISOString());
    expect(Object.keys(summary?.persistence.data ?? {})).toEqual(["sessionFile"]);
  });
});

describe("session import", () => {
  it("B: opens the persistence envelope's own JSONL through --session", async () => {
    const file = await writeSessionFile(
      "2026-11-30T03-00-00-000Z_0199a9f0-0000-7000-8000-000000000001.jsonl",
      sessionHeader("0199a9f0-0000-7000-8000-000000000001"),
    );
    const original = await readFile(file, "utf8");
    harness.state = { sessionFile: file };
    harness.models = [{ id: "gpt-6-luna", provider: "cliproxyapi", name: "GPT 6 Luna" }];
    const { connection, events } = await connect();

    const requestId = "open-import";
    const opened = nextEvent(connection, (event) => event.type === "session.opened" && event.requestId === requestId);
    await connection.send({
      type: "session.open",
      requestId,
      sessionId: "imported-session",
      history: "skip",
      config: sessionConfig({ model: "cliproxyapi/gpt-6-luna", title: "Imported session" }),
      persistence: { version: 1, data: { sessionFile: file } },
    });
    await opened;

    const args = sessionChild()?.args ?? [];
    expect(args.slice(args.indexOf("--session"), args.indexOf("--session") + 2)).toEqual(["--session", file]);
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "gpt-6-luna"]);
    expect(sessionChild()?.cwd).toBe(projectDir);

    const openedEvent = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.opened" }> => event.type === "session.opened",
    );
    expect(openedEvent).toMatchObject({
      sessionId: "imported-session",
      cwd: projectDir,
      title: "Imported session",
      persistence: { version: 1, data: { sessionFile: file } },
    });
    await expect(readFile(file, "utf8")).resolves.toBe(original);
  });
});

describe("session lock", () => {
  it("C: reports the second opener's refusal once, as one classified sentence", async () => {
    const file = await writeSessionFile(
      "2026-11-30T04-00-00-000Z_0199a9f0-0000-7000-8000-000000000002.jsonl",
      sessionHeader("0199a9f0-0000-7000-8000-000000000002"),
    );
    harness.startup = "locked";
    harness.state = { sessionFile: file };
    const { connection, events } = await connect();

    const requestId = "open-locked";
    const failed = nextEvent(connection, (event) => event.type === "request.failed" && event.requestId === requestId);
    await connection.send({
      type: "session.open",
      requestId,
      sessionId: "locked-session",
      history: "skip",
      config: sessionConfig(),
      persistence: { version: 1, data: { sessionFile: file } },
    });
    await failed;

    const failures = failedEvents(events);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.error.message).toBe(harness.lockMessage);
    // The failed open request carries it; a second runtime_failed would report
    // the same refusal as a crash of a session that never opened.
    expect(events.filter((event) => event.type === "session.runtime_failed")).toEqual([]);
    expect(events.filter((event) => event.type === "session.opened")).toEqual([]);
    const child = sessionChild();
    expect(child?.exitCodeValue).toBe(1);
    expect(child?.stderrText).toContain("pid 424242");
    const published = JSON.stringify(events);
    expect(published).not.toContain(harness.fakeSecret);
    expect(published).not.toContain("/tmp/x");
    expect(published).not.toContain("Not opened:");

    // Env-gated so a normal run writes nothing; the evidence log greps this.
    const dump = process.env.OMO_TASK9_EVENTS;
    if (dump) await writeFile(dump, JSON.stringify(events, null, 2));
  });

  it("D: keeps the original startup error, and its exit code, for any other failure", async () => {
    harness.startup = "failed";
    const { connection, events } = await connect();

    const requestId = "open-crashed";
    const failed = nextEvent(connection, (event) => event.type === "request.failed" && event.requestId === requestId);
    await connection.send({
      type: "session.open",
      requestId,
      sessionId: "crashed-session",
      history: "skip",
      config: sessionConfig(),
    });
    await failed;

    const failures = failedEvents(events);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.error.message).toBe("OmO process exited (code 1)");
    expect(events.filter((event) => event.type === "session.runtime_failed")).toEqual([]);
    expect(JSON.stringify(events)).not.toContain(harness.fakeSecret);
  });
});

describe("session list tolerance", () => {
  it("E: skips a missing directory, a broken header and a non-session file", async () => {
    const { connection, events } = await connect();

    const emptyId = "list-missing";
    const empty = nextEvent(connection, (event) => event.type === "sessions" && event.requestId === emptyId);
    await connection.send({ type: "sessions", requestId: emptyId });
    await empty;
    expect(sessionsEvent(events, emptyId)?.sessions).toEqual([]);

    const valid = await writeSessionFile(
      "2026-11-30T05-00-00-000Z_0199a9f0-0000-7000-8000-000000000003.jsonl",
      sessionHeader("0199a9f0-0000-7000-8000-000000000003"),
    );
    const bucket = join(agentDir, "sessions", "--project--");
    await writeFile(join(bucket, "broken.jsonl"), '{"type":"session","id":');
    await writeFile(join(bucket, "not-a-session.jsonl"), '{"type":"message","role":"user"}\n');
    await writeFile(join(bucket, "notes.txt"), "not a session file\n");

    const requestId = "list-tolerant";
    const listed = nextEvent(connection, (event) => event.type === "sessions" && event.requestId === requestId);
    await connection.send({ type: "sessions", requestId });
    await listed;

    const summaries = sessionsEvent(events, requestId)?.sessions ?? [];
    expect(summaries.map((summary) => summary.persistence.data)).toEqual([{ sessionFile: valid }]);
    expect(failedEvents(events)).toEqual([]);
  });
});

describe("OmoProcess exit code", () => {
  it("F: keeps the code a real child exited with, for the failed-open path", async () => {
    // The mocked class cannot show what the real field does, so this case
    // spawns the actual class around `node -e process.exit(3)`.
    const { OmoProcess: RealProcess } = await vi.importActual<typeof import("./omo-process.js")>("./omo-process.js");
    const exits: Array<number | null> = [];
    const proc = new RealProcess({
      launch: { command: process.execPath, base: ["-e", "process.exit(3)"], origin: "test" },
      args: [],
      cwd: projectDir,
      env: { ...(process.env as Record<string, string>), NO_COLOR: "1" },
      onEvent: () => {},
      onExit: ({ code }) => exits.push(code),
    });

    expect(proc.exitCode).toBeUndefined();
    proc.start();
    await proc.whenExited;
    expect(proc.exitCode).toBe(3);
    expect(exits).toEqual([3]);
  });
});
