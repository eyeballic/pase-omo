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
    activeTurnId: "turn-1",
    pendingTodoItems: undefined,
    lastTodoSignature: undefined,
    proc: { call, stop: vi.fn() },
  });
  return { session, events, logs, call };
}

function openHarness(stats: unknown) {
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

test("contextUsage from get_session_stats rides the completed turn", async () => {
  const { session, events } = turnHarness({
    contextUsage: { tokens: 22429, contextWindow: 1048576, percent: 2 },
  });

  session["completeTurn"]({
    type: "agent_end",
    messages: [{ role: "assistant", usage: { input: 10, output: 5 } }],
  });

  await vi.waitFor(() => expect(usageEvents(events)).toHaveLength(2));
  const [, context] = usageEvents(events);
  expect(context).toEqual<UsageEvent>({
    type: "session.usage",
    sessionId: "agent-1",
    turnId: "turn-1",
    usage: { contextWindowUsedTokens: 22429, contextWindowMaxTokens: 1048576 },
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
