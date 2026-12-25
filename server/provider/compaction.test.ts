import { expect, test, vi } from "vitest";
import type {
  ProviderConfigState,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";

import { OmoSession, type OmoStateRecord } from "./omo-session.js";

interface Call {
  command: string;
  params: unknown;
}

interface HarnessOptions {
  compactError?: Error;
}

function harness(state: OmoStateRecord = {}, options: HarnessOptions = {}) {
  const events: ProviderEvent[] = [];
  const logs: string[] = [];
  const calls: Call[] = [];
  let current: OmoStateRecord = { ...state };
  const call = vi.fn(async (command: string, params?: unknown) => {
    calls.push({ command, params });
    switch (command) {
      case "compact":
        if (options.compactError) throw options.compactError;
        return { summary: "summary", tokensBefore: 1000 };
      case "set_auto_compaction":
        current = { ...current, autoCompactionEnabled: (params as { enabled: boolean }).enabled };
        return {};
      case "get_state":
        return { ...current };
      case "get_session_stats":
        return { contextUsage: { tokens: 10, contextWindow: 100 } };
      case "prompt":
      case "steer":
        return {};
      default:
        throw new Error(`unexpected command ${command}`);
    }
  });
  const session: OmoSession = Object.create(OmoSession.prototype);
  Object.assign(session, {
    options: {
      paseoSessionId: "agent-1",
      log: (message: string) => logs.push(message),
      emit: (event: ProviderEvent) => events.push(event),
    },
    closed: false,
    mcpSecrets: [],
    config: { cwd: "/tmp" },
    state: current,
    models: [],
    commands: [],
    turnSeq: 0,
    commandSeq: 0,
    compactionSeq: 0,
    compactionItemId: undefined,
    activeTurnId: null,
    textBuffers: new Map<string, string>(),
    flushTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    pendingUserEchoes: [],
    proc: { call, stop: vi.fn() },
  });
  return { session, events, logs, calls };
}

const items = (events: ProviderEvent[]): ProviderTimelineItem[] =>
  events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));

const compactionRows = (events: ProviderEvent[]) => items(events).filter((item) => item.type === "compaction");

function settingValue(config: ProviderConfigState, id: string): boolean | undefined {
  const setting = config.settings?.find((entry) => entry.id === id);
  return setting?.type === "toggle" ? setting.value : undefined;
}

function lastConfig(events: ProviderEvent[]): ProviderConfigState {
  const configs = events.flatMap((event) => (event.type === "session.config" ? [event.config] : []));
  const config = configs.at(-1);
  if (!config) throw new Error("no session.config event");
  return config;
}

test("a: /compact passes the free text as customInstructions, and nothing without it", async () => {
  const { session, calls } = harness();

  await expect(session.runCommand("compact", "focus on the tests", "m1")).resolves.toBe(true);
  await expect(session.runCommand("compact", "", "m2")).resolves.toBe(true);

  const compacts = calls.filter((entry) => entry.command === "compact");
  expect(compacts.map((entry) => entry.params)).toEqual([{ customInstructions: "focus on the tests" }, {}]);
});

test("b: /autocompact on, off and toggle drive set_auto_compaction and configState", async () => {
  const { session, calls, events } = harness({ autoCompactionEnabled: false });

  await session.runCommand("autocompact", "on", "m1");
  expect(calls.filter((entry) => entry.command === "set_auto_compaction").at(-1)?.params).toEqual({ enabled: true });
  expect(settingValue(lastConfig(events), "autoCompactionEnabled")).toBe(true);

  await session.runCommand("autocompact", "off", "m2");
  expect(calls.filter((entry) => entry.command === "set_auto_compaction").at(-1)?.params).toEqual({ enabled: false });
  expect(settingValue(lastConfig(events), "autoCompactionEnabled")).toBe(false);

  await session.runCommand("autocompact", "", "m3");

  expect(calls.filter((entry) => entry.command === "set_auto_compaction").at(-1)?.params).toEqual({ enabled: true });
  expect(settingValue(lastConfig(events), "autoCompactionEnabled")).toBe(true);
});

test("b: /autocompact rejects an unknown argument with one error row and no RPC", async () => {
  const { session, calls, events } = harness({ autoCompactionEnabled: true });

  await expect(session.runCommand("autocompact", "maybe", "m1")).resolves.toBe(true);

  expect(calls.some((entry) => entry.command === "set_auto_compaction")).toBe(false);
  const errors = items(events).filter((item) => item.type === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.type === "error" ? errors[0].message : "").toContain("on, off or toggle");
});

test("c: compaction_start and compaction_end publish one loading row then one completed row", () => {
  const { session, events } = harness();

  session["handleEvent"]({ type: "compaction_start", reason: "manual" });
  session["handleEvent"]({
    type: "compaction_end",
    reason: "manual",
    result: { tokensBefore: 150_000 },
    aborted: false,
    willRetry: false,
  });

  const rows = compactionRows(events);
  expect(rows).toHaveLength(2);
  expect(rows[0]?.id).toBe(rows[1]?.id);
  expect(rows.map((row) => row.status)).toEqual(["loading", "completed"]);
  expect(rows[0]?.trigger).toBe("manual");
  expect(rows[1]?.preTokens).toBe(150_000);
});

test("c: an automatic compaction maps to the auto trigger", () => {
  const { session, events } = harness();

  session["handleEvent"]({ type: "compaction_start", reason: "threshold" });
  session["handleEvent"]({ type: "compaction_end", reason: "threshold", result: { tokensBefore: 12_000 }, aborted: false });

  const rows = compactionRows(events);
  expect(rows.map((row) => row.status)).toEqual(["loading", "completed"]);
  expect(rows[0]?.trigger).toBe("auto");
});

test("c: a failed compaction replaces its loading row with an error", () => {
  const { session, events } = harness();

  session["handleEvent"]({ type: "compaction_start", reason: "threshold" });
  session["handleEvent"]({
    type: "compaction_end",
    reason: "threshold",
    result: null,
    aborted: false,
    errorMessage: "quota exceeded",
  });

  expect(compactionRows(events).map((row) => row.status)).toEqual(["loading"]);
  const errors = items(events).filter((item) => item.type === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.id).toBe(compactionRows(events)[0]?.id);
  expect(errors[0]?.type === "error" ? errors[0].message : "").toContain("quota exceeded");
});

test("c: an aborted compaction is an error, never a completed row", () => {
  const { session, events } = harness();

  session["handleEvent"]({ type: "compaction_start", reason: "manual" });
  session["handleEvent"]({ type: "compaction_end", reason: "manual", result: null, aborted: true });

  expect(compactionRows(events).map((row) => row.status)).toEqual(["loading"]);
  const errors = items(events).filter((item) => item.type === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.id).toBe(compactionRows(events)[0]?.id);
  expect(errors[0]?.type === "error" ? errors[0].message : "").toContain("cancelled");
});

test("c: an end without a result and without an error is not a completed row", () => {
  const { session, events } = harness();

  session["handleEvent"]({ type: "compaction_end", reason: "threshold" });

  expect(compactionRows(events).map((row) => row.status)).toEqual([]);
  const errors = items(events).filter((item) => item.type === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.type === "error" ? errors[0].message : "").toContain("did not complete");
});

test("d: a failing compact adds one error row and the session keeps working", async () => {
  const { session, events, calls } = harness({}, { compactError: new Error("compact exploded") });

  await expect(session.runCommand("compact", "", "m1")).resolves.toBe(true);

  const errors = items(events).filter((item) => item.type === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.type === "error" ? errors[0].message : "").toContain("compact exploded");
  expect(session["closed"]).toBe(false);
  session.prompt("m2", "hello", [], false);
  const prompt = calls.find((entry) => entry.command === "prompt");
  expect(prompt?.params).toMatchObject({ message: "hello" });
  const started = events.find(
    (event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
      event.type === "session.turn" && event.state === "started",
  );
  expect(started?.turnId).toMatch(/^turn-[0-9a-f]{8}-1$/);
  expect(session["activeTurnId"]).toBe(started?.turnId);
});

test("e: the compact payload never uses the name `instructions`", async () => {
  const { session, calls } = harness();

  await session.runCommand("compact", "focus", "m1");

  const compact = calls.find((entry) => entry.command === "compact");
  expect(compact?.params).toEqual({ customInstructions: "focus" });
  expect(Object.keys(compact?.params as Record<string, unknown>)).toEqual(["customInstructions"]);
  expect(compact?.params).not.toHaveProperty("instructions");
});

test("a compact refresh reads the session state and the new context figure", async () => {
  const { session, calls } = harness();

  await session.runCommand("compact", "", "m1");

  const names = calls.map((entry) => entry.command);
  expect(names).toContain("get_state");
  expect(names).toContain("get_session_stats");
});
