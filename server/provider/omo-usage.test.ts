import { expect, test, vi } from "vitest";
import type { ProviderEvent, ProviderUsage } from "@getpaseo/plugin/server/provider";

import { OmoSession, usageOf } from "./omo-session.js";

vi.mock("./todo-memory.js", () => ({
  lastPublishedTodo: vi.fn(async () => undefined),
  rememberPublishedTodo: vi.fn(async () => undefined),
}));

type UsageEvent = Extract<ProviderEvent, { type: "session.usage" }>;

function usageEvents(events: ProviderEvent[]): UsageEvent[] {
  return events.filter((event): event is UsageEvent => event.type === "session.usage");
}

function turnHarness(stats: unknown) {
  const events: ProviderEvent[] = [];
  const logs: string[] = [];
  const call = vi.fn(async (command: string) => {
    if (command === "get_session_stats") {
      if (stats instanceof Error) throw stats;
      return stats;
    }
    throw new Error(`unexpected command ${command}`);
  });
  const session: OmoSession = Object.create(OmoSession.prototype);
  Object.assign(session, {
    options: {
      paseoSessionId: "agent-1",
      log: (message: string) => logs.push(message),
      emit: (event: ProviderEvent) => events.push(event),
    },
    closed: false,
    state: {},
    activeTurnId: "turn-0123abcd-1",
    turnSeq: 0,
    messageSeq: 0,
    textBuffers: new Map<string, string>(),
    flushTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    toolCalls: new Map<string, { name: string; args: unknown }>(),
    pendingUserEchoes: [],
    pendingTodoItems: undefined,
    lastTodoSignature: undefined,
    turnSteps: [],
    turnToolStarts: new Map<string, number>(),
    turnToolRuns: [],
    turnUsage: undefined,
    lastReplyUsage: undefined,
    lastTurnUsage: undefined,
    proc: { call, stop: vi.fn() },
  });
  return { session, events, logs, call };
}

function openHarness(stats: unknown, capabilities?: readonly string[]) {
  const events: ProviderEvent[] = [];
  const logs: string[] = [];
  const call = vi.fn(async (command: string) => {
    switch (command) {
      case "get_state":
        return { sessionId: "omo-1" };
      case "get_available_models":
        return { models: [] };
      case "get_commands":
        return { commands: [] };
      case "get_session_stats":
        return stats;
      default:
        throw new Error(`unexpected command ${command}`);
    }
  });
  const config = { cwd: "/tmp", env: {} };
  const session: OmoSession = Object.create(OmoSession.prototype);
  Object.assign(session, {
    options: {
      paseoSessionId: "agent-1",
      config,
      log: (message: string) => logs.push(message),
      emit: (event: ProviderEvent) => events.push(event),
      ...(capabilities !== undefined ? { capabilities } : {}),
    },
    config,
    closed: false,
    opening: false,
    state: {},
    models: [],
    commands: [],
    mcpExtension: undefined,
    taskTimer: null,
    proc: { start: vi.fn(), call, stop: vi.fn() },
  });
  return { session, events, logs, call };
}

test("message_end usage maps input, output, cacheRead and cost.total as numbers", () => {
  const usage = usageOf({
    type: "agent_end",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        usage: {
          input: 1200,
          output: 340,
          cacheRead: 800,
          cacheWrite: 50,
          reasoning: 25,
          totalTokens: 2415,
          cost: { input: 0.004, output: 0.006, cacheRead: 0.001, cacheWrite: 0.002, total: 0.0123 },
        },
      },
    ],
  });

  expect(usage).toEqual<ProviderUsage>({
    inputTokens: 1200,
    outputTokens: 340,
    cachedInputTokens: 800,
    totalCostUsd: 0.0123,
  });
  expect(typeof usage?.totalCostUsd).toBe("number");
});

test("an assistant message_end usage rides the agent_end that carries no messages", async () => {
  const { session, events } = turnHarness({ contextUsage: null });

  session["handleEvent"]({
    type: "message_end",
    message: {
      role: "assistant",
      usage: { input: 21725, output: 82, cacheRead: 2560, cost: { total: 0.00331563 } },
    },
  });
  session["handleEvent"]({ type: "agent_end" });

  await vi.waitFor(() => expect(usageEvents(events)).toHaveLength(1));
  const [usage] = usageEvents(events);
  expect(usage).toMatchObject<Partial<UsageEvent>>({
    sessionId: "agent-1",
    turnId: "turn-0123abcd-1",
    usage: {
      inputTokens: 21725,
      outputTokens: 82,
      cachedInputTokens: 2560,
      totalCostUsd: 0.00331563,
    },
  });
  for (const value of Object.values(usage?.usage ?? {})) expect(typeof value).toBe("number");
});

test("agent_end messages still win over the message_end capture", async () => {
  const { session, events } = turnHarness({ contextUsage: null });

  session["handleEvent"]({ type: "message_end", message: { role: "assistant", usage: { input: 1, output: 1 } } });
  session["handleEvent"]({
    type: "agent_end",
    messages: [{ role: "assistant", usage: { input: 9, output: 8, cacheRead: 7, cost: { total: 0.5 } } }],
  });

  await vi.waitFor(() => expect(usageEvents(events)).toHaveLength(1));
  expect(usageEvents(events)[0]?.usage).toEqual<ProviderUsage>({
    inputTokens: 9,
    outputTokens: 8,
    cachedInputTokens: 7,
    totalCostUsd: 0.5,
  });
});

test("a turn with no usage publishes no session.usage", async () => {
  const { session, events } = turnHarness({ contextUsage: null });

  session["handleEvent"]({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } });
  session["handleEvent"]({ type: "agent_end" });

  await vi.waitFor(() =>
    expect(events.some((event) => event.type === "session.turn" && event.state === "completed")).toBe(true),
  );
  expect(usageEvents(events)).toHaveLength(0);
});

test("a new turn does not inherit the previous turn's usage", async () => {
  const { session, events } = turnHarness({ contextUsage: null });

  session["handleEvent"]({ type: "message_end", message: { role: "assistant", usage: { input: 1, output: 2 } } });
  session["handleEvent"]({ type: "agent_end" });
  await vi.waitFor(() => expect(usageEvents(events)).toHaveLength(1));

  session["handleEvent"]({ type: "agent_start" });
  session["handleEvent"]({ type: "agent_end" });
  await vi.waitFor(() =>
    expect(events.filter((event) => event.type === "session.turn" && event.state === "completed")).toHaveLength(2),
  );

  expect(usageEvents(events)).toHaveLength(1);
});

test("a null contextUsage still publishes no context fields alongside the turn usage", async () => {
  const { session, events } = turnHarness({ contextUsage: null });

  session["handleEvent"]({ type: "message_end", message: { role: "assistant", usage: { output: 5 } } });
  session["handleEvent"]({ type: "agent_end" });

  await vi.waitFor(() => expect(usageEvents(events)).toHaveLength(1));
  expect(usageEvents(events)[0]?.usage).not.toHaveProperty("contextWindowUsedTokens");
});

test("contextUsage from get_session_stats rides the completed turn without dropping its tokens", async () => {
  const { session, events } = turnHarness({
    contextUsage: { tokens: 22429, contextWindow: 1048576, percent: 2 },
  });

  session["completeTurn"]({
    type: "agent_end",
    messages: [{ role: "assistant", usage: { input: 10, output: 5, cacheRead: 3, cost: { total: 0.25 } } }],
  });

  await vi.waitFor(() => expect(usageEvents(events)).toHaveLength(2));
  const [, context] = usageEvents(events);
  expect(context).toEqual<UsageEvent>({
    type: "session.usage",
    sessionId: "agent-1",
    turnId: "turn-0123abcd-1",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 3,
      totalCostUsd: 0.25,
      contextWindowUsedTokens: 22429,
      contextWindowMaxTokens: 1048576,
    },
  });
  expect(usageEvents(events).at(-1)?.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
});

test("the context refresh keeps earlier cached and cost figures visible", async () => {
  const { session, events } = turnHarness({
    contextUsage: { tokens: 599, contextWindow: 1048576, percent: 0 },
  });

  session["handleEvent"]({
    type: "message_end",
    message: { role: "assistant", usage: { input: 21725, output: 82, cacheRead: 2560, cost: { total: 0.00331563 } } },
  });
  session["handleEvent"]({ type: "agent_end" });

  await vi.waitFor(() => expect(usageEvents(events)).toHaveLength(2));
  const last = usageEvents(events).at(-1)?.usage;
  expect(last).toEqual<Partial<ProviderUsage>>({
    inputTokens: 21725,
    outputTokens: 82,
    cachedInputTokens: 2560,
    totalCostUsd: 0.00331563,
    contextWindowUsedTokens: 599,
    contextWindowMaxTokens: 1048576,
  });
});

test("a null contextUsage publishes nothing and the turn still completes", async () => {
  const { session, events } = turnHarness({ contextUsage: null });

  session["completeTurn"]({ type: "agent_end", messages: [] });
  await vi.waitFor(() =>
    expect(events.some((event) => event.type === "session.turn" && event.state === "completed")).toBe(true),
  );

  expect(usageEvents(events)).toHaveLength(0);
  expect(session["activeTurnId"]).toBeNull();
});

test("open publishes the context window without a turnId", async () => {
  const { session, events, call } = openHarness({
    contextUsage: { tokens: 1024, contextWindow: 200000, percent: 0.5 },
  });

  await session.open("open-1", "skip");
  expect(call.mock.calls.some(([command]) => command === "get_session_stats")).toBe(true);

  const usage = usageEvents(events).at(-1);
  expect(usage).toEqual<UsageEvent>({
    type: "session.usage",
    sessionId: "agent-1",
    usage: { contextWindowUsedTokens: 1024, contextWindowMaxTokens: 200000 },
  });
  expect(usage && "turnId" in usage).toBe(false);

  session["closed"] = true;
  if (session["taskTimer"] !== null) clearTimeout(session["taskTimer"]);
});

test("open publishes session metrics from the one stats call", async () => {
  const { session, events, call } = openHarness(
    {
      contextUsage: { tokens: 1024, contextWindow: 200000, percent: 0.5 },
      tokens: { input: 5000, output: 900 },
      cost: 0.045,
      costUnknown: true,
      toolCalls: 3,
      failures: { requests: 4, erroredRequests: 1, abortedRequests: 0, failedDurationMs: 1200 },
    },
    ["session.metrics"],
  );

  await session.open("open-1", "skip");
  expect(call.mock.calls.filter(([command]) => command === "get_session_stats")).toHaveLength(1);

  const metrics = events.find(
    (event): event is Extract<ProviderEvent, { type: "session.metrics" }> => event.type === "session.metrics",
  );
  expect(metrics?.metrics).toEqual([
    { label: "Tokens", value: "5.0K ↑ · 900 ↓" },
    { label: "Cost", value: "≥$0.045" },
    { label: "Tool calls", value: "3" },
    { label: "Failures", value: "1/4", tone: "warning" },
    { label: "Failed time", value: "1.2s" },
  ]);
  expect(usageEvents(events).at(-1)?.usage).toMatchObject({
    contextWindowUsedTokens: 1024,
    contextWindowMaxTokens: 200000,
  });

  session["closed"] = true;
  if (session["taskTimer"] !== null) clearTimeout(session["taskTimer"]);
});

test("a null contextUsage yields no zero-valued context fields", async () => {
  const { session, events } = turnHarness({ contextUsage: null });

  session["completeTurn"]({ type: "agent_end", messages: [] });
  await vi.waitFor(() => expect(session["activeTurnId"]).toBeNull());

  for (const event of usageEvents(events)) {
    expect(event.usage).not.toHaveProperty("contextWindowUsedTokens");
    expect(event.usage).not.toHaveProperty("contextWindowMaxTokens");
  }
  expect(events.some((event) => event.type === "session.notice")).toBe(false);
});
