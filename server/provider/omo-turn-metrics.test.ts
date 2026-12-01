import { expect, test, vi } from "vitest";
import type { ProviderEvent, ProviderMetric } from "@getpaseo/plugin/server/provider";

import { OmoSession } from "./omo-session.js";

type TurnEvent = Extract<ProviderEvent, { type: "session.turn" }>;

function turnHarness() {
  const events: ProviderEvent[] = [];
  const session: OmoSession = Object.create(OmoSession.prototype);
  Object.assign(session, {
    options: {
      paseoSessionId: "agent-1",
      log: () => {},
      emit: (event: ProviderEvent) => events.push(event),
    },
    closed: false,
    state: {},
    activeTurnId: "turn-1",
    pendingTodoItems: undefined,
    lastTodoSignature: undefined,
    textBuffers: new Map<string, string>(),
    flushTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    turnRequestedAt: 1000,
    proc: { call: vi.fn(async () => ({ contextUsage: null })), stop: vi.fn() },
  });
  return { session, events };
}

const completed = (events: ProviderEvent[]): TurnEvent | undefined =>
  events.find(
    (event): event is TurnEvent => event.type === "session.turn" && event.state === "completed",
  );

test("a finished turn publishes TTFT, Speed, Cached and Model time on session.turn completed", () => {
  const { session, events } = turnHarness();

  session["handleMessageEnd"]({
    role: "assistant",
    content: "done",
    timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 4200, endedAt: 4300, generationMs: 3000 },
    usage: { output: 300, cacheRead: 24320 },
  });
  session["completeTurn"]({ type: "agent_end", messages: [] });

  const turn = completed(events);
  expect(turn?.metrics).toEqual<readonly ProviderMetric[]>([
    { label: "TTFT", value: "200ms" },
    { label: "Speed", value: "100.0 tok/s" },
    { label: "Cached", value: "24.3k" },
    { label: "Model time", value: "3.0s" },
  ]);
  expect(events.some((event) => event.type === "session.metrics")).toBe(false);
  expect(session["turnTiming"]).toBeUndefined();
});

test("message_end usage.cacheRead reaches currentTurnMetrics", () => {
  const { session } = turnHarness();

  session["handleMessageEnd"]({
    role: "assistant",
    content: "done",
    timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 4200, generationMs: 3000 },
    usage: { input: 1200, output: 300, cacheRead: 24_320, cacheWrite: 0, cost: { total: 0.01 } },
  });

  const rows = session["currentTurnMetrics"]();
  expect(rows).toContainEqual({ label: "Cached", value: "24.3k" });
});

test("a turn without any timing source publishes no metrics", () => {
  const { session, events } = turnHarness();

  session["completeTurn"]({ type: "agent_end", messages: [] });

  const turn = completed(events);
  expect(turn).toBeDefined();
  expect(turn && "metrics" in turn).toBe(false);
});

test("a canceled turn never carries metrics", () => {
  const { session, events } = turnHarness();
  session["turnTiming"] = { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 4200, generationMs: 3000 };

  session["handleEvent"]({ type: "session_abort" });

  const canceled = events.find(
    (event) => event.type === "session.turn" && event.state === "canceled",
  );
  expect(canceled).toBeDefined();
  expect(canceled && "metrics" in canceled).toBe(false);
});
