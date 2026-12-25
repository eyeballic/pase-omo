import { afterEach, expect, test, vi } from "vitest";
import type { ProviderEvent, ProviderMetric, ProviderUsage } from "@getpaseo/plugin/server/provider";

import { OmoSession } from "./omo-session.js";

type TurnEvent = Extract<ProviderEvent, { type: "session.turn" }>;
type MetricsEvent = Extract<ProviderEvent, { type: "session.metrics" }>;
type UsageEvent = Extract<ProviderEvent, { type: "session.usage" }>;

interface HarnessOptions {
  capabilities?: readonly string[];
  stats?: unknown;
}

function turnHarness(options: HarnessOptions = {}) {
  const events: ProviderEvent[] = [];
  const session: OmoSession = Object.create(OmoSession.prototype);
  Object.assign(session, {
    options: {
      paseoSessionId: "agent-1",
      log: () => {},
      emit: (event: ProviderEvent) => events.push(event),
      ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
    },
    closed: false,
    state: {},
    activeTurnId: "turn-0123abcd-1",
    pendingTodoItems: undefined,
    lastTodoSignature: undefined,
    textBuffers: new Map<string, string>(),
    flushTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    toolCalls: new Map<string, { name: string; args: unknown }>(),
    turnRequestedAt: 1000,
    turnFirstDeltaAt: undefined,
    turnLastDeltaAt: undefined,
    turnSteps: [],
    turnToolStarts: new Map<string, number>(),
    turnToolRuns: [],
    turnUsage: undefined,
    lastReplyUsage: undefined,
    lastTurnUsage: undefined,
    proc: {
      call: vi.fn(async () => options.stats ?? { contextUsage: null }),
      stop: vi.fn(),
    },
  });
  return { session, events };
}

const completed = (events: ProviderEvent[]): TurnEvent[] =>
  events.filter(
    (event): event is TurnEvent => event.type === "session.turn" && event.state === "completed",
  );

const metricsEvents = (events: ProviderEvent[]): MetricsEvent[] =>
  events.filter((event): event is MetricsEvent => event.type === "session.metrics");

const usageEvents = (events: ProviderEvent[]): UsageEvent[] =>
  events.filter((event): event is UsageEvent => event.type === "session.usage");

afterEach(() => {
  vi.useRealTimers();
});

test("a finished turn publishes the full Paseo row set on session.turn completed", () => {
  vi.useFakeTimers();
  vi.setSystemTime(4300);
  const { session, events } = turnHarness();

  session["handleMessageEnd"]({
    role: "assistant",
    content: "done",
    model: "claude-sonnet-4",
    responseModel: "claude-sonnet-4-20250514",
    thinkingLevel: "high",
    timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 3200, endedAt: 3300, generationMs: 2000 },
    usage: { input: 1200, output: 300, cacheRead: 800, cacheWrite: 50, cost: { total: 0.0123 } },
  });
  vi.setSystemTime(2000);
  session["handleTool"]({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: {} });
  vi.setSystemTime(2500);
  session["handleTool"]({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "bash", result: { content: [] } });
  vi.setSystemTime(4300);
  session["completeTurn"]({ type: "agent_end", messages: [] });

  const [turn] = completed(events);
  expect(turn?.metrics).toEqual<readonly ProviderMetric[]>([
    { label: "Model", value: "claude-sonnet-4-20250514 (high)" },
    { label: "Speed", value: "~150 tok/s" },
    { label: "Elapsed", value: "3.3s" },
    { label: "Model time", value: "2.0s" },
    { label: "Tool time", value: "0.5s" },
    { label: "TTFT", value: "0.2s" },
    { label: "Tokens", value: "1.2K ↑ · 300 ↓" },
    { label: "Cache", value: "39%" },
    { label: "Cost", value: "$0.012" },
  ]);
  expect(session["turnSteps"]).toEqual([]);
  expect(session["turnToolRuns"]).toEqual([]);
  expect(metricsEvents(events)).toEqual([]);
});

test("multiple assistant steps sum the turn and report Average TTFT and Steps", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const { session, events } = turnHarness();

  session["handleMessageEnd"]({
    role: "assistant",
    content: "first",
    model: "m",
    timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 2200, generationMs: 1000 },
    usage: { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0, cost: { total: 0.001 } },
  });
  session["handleMessageEnd"]({
    role: "assistant",
    content: "second",
    model: "m",
    timing: { requestedAt: 2500, firstTokenAt: 2700, lastTokenAt: 4700, generationMs: 2000 },
    usage: { input: 200, output: 250, cacheRead: 700, cacheWrite: 100, cost: { total: 0.002 } },
  });
  vi.setSystemTime(4800);
  session["completeTurn"]({ type: "agent_end", messages: [] });

  const [turn] = completed(events);
  expect(turn?.metrics).toEqual<readonly ProviderMetric[]>([
    { label: "Model", value: "m" },
    { label: "Speed", value: "~117 tok/s" },
    { label: "Elapsed", value: "3.8s" },
    { label: "Model time", value: "3.0s" },
    { label: "Average TTFT", value: "0.2s" },
    { label: "Steps", value: "2" },
    { label: "Tokens", value: "1.2K ↑ · 350 ↓" },
    { label: "Cache", value: "48%" },
    { label: "Cost", value: "$0.003" },
  ]);
});

test("overlapping tools count once and a tool still running at completion is ignored", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const { session, events } = turnHarness();

  session["handleMessageEnd"]({
    role: "assistant",
    content: "done",
    model: "m",
    timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 2200, generationMs: 1000 },
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
  });
  vi.setSystemTime(2000);
  session["handleTool"]({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: {} });
  vi.setSystemTime(2100);
  session["handleTool"]({ type: "tool_execution_start", toolCallId: "b", toolName: "bash", args: {} });
  vi.setSystemTime(2200);
  session["handleTool"]({ type: "tool_execution_end", toolCallId: "b", toolName: "bash", result: { content: [] } });
  vi.setSystemTime(2300);
  session["handleTool"]({ type: "tool_execution_end", toolCallId: "a", toolName: "bash", result: { content: [] } });
  vi.setSystemTime(2400);
  session["handleTool"]({ type: "tool_execution_start", toolCallId: "open", toolName: "bash", args: {} });
  vi.setSystemTime(2500);
  session["completeTurn"]({ type: "agent_end", messages: [] });

  const [turn] = completed(events);
  const toolRows = (turn?.metrics ?? []).filter((row) => row.label === "Tool time");
  expect(toolRows).toEqual([{ label: "Tool time", value: "0.3s" }]);
});

test("a retry discards the failed attempt's steps and tool clock", () => {
  vi.useFakeTimers();
  vi.setSystemTime(2000);
  const { session, events } = turnHarness();

  session["handleMessageEnd"]({
    role: "assistant",
    content: "failed",
    model: "m",
    timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 2000, generationMs: 800 },
    usage: { input: 100, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
  });
  session["handleTool"]({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: {} });

  session["completeTurn"]({ type: "agent_end", willRetry: true, messages: [] });
  expect(completed(events)).toHaveLength(0);
  expect(session["activeTurnId"]).toBe("turn-0123abcd-1");
  expect(session["turnSteps"]).toEqual([]);
  expect(session["turnToolStarts"].size).toBe(0);
  expect(session["turnToolRuns"]).toEqual([]);

  session["handleMessageEnd"]({
    role: "assistant",
    content: "retried",
    model: "m",
    timing: { requestedAt: 3000, firstTokenAt: 3200, lastTokenAt: 4200, generationMs: 1000 },
    usage: { input: 10, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } },
  });
  vi.setSystemTime(4300);
  session["completeTurn"]({ type: "agent_end", messages: [] });

  const [turn] = completed(events);
  expect(turn?.metrics).toEqual<readonly ProviderMetric[]>([
    { label: "Model", value: "m" },
    { label: "Speed", value: "~50 tok/s" },
    { label: "Elapsed", value: "3.3s" },
    { label: "Model time", value: "1.0s" },
    { label: "TTFT", value: "0.2s" },
    { label: "Tokens", value: "10 ↑ · 50 ↓" },
    { label: "Cache", value: "0%" },
    { label: "Cost", value: "$0.002" },
  ]);
});

test("a canceled turn never carries metrics", () => {
  const { session, events } = turnHarness();
  session["handleMessageEnd"]({
    role: "assistant",
    content: "interrupted",
    model: "m",
    timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 2200, generationMs: 1000 },
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
  });

  session["handleEvent"]({ type: "session_abort" });

  const canceled = events.find((event) => event.type === "session.turn" && event.state === "canceled");
  expect(canceled).toBeDefined();
  expect(canceled && "metrics" in canceled).toBe(false);
  expect(session["turnSteps"]).toEqual([]);
});

test("session.metrics needs the negotiated capability and shares the one stats answer with session.usage", async () => {
  const { session, events } = turnHarness({
    capabilities: ["session.metrics"],
    stats: {
      contextUsage: { tokens: 2048, contextWindow: 100_000, percent: 2 },
      tokens: { input: 1000, output: 200 },
      cost: 0.5,
      toolCalls: 2,
      failures: { requests: 2, erroredRequests: 0, abortedRequests: 0, failedDurationMs: 0 },
    },
  });

  session["handleMessageEnd"]({
    role: "assistant",
    content: "done",
    usage: { input: 1000, output: 200, cacheRead: 1000, cacheWrite: 0, cost: { total: 0.5 } },
  });
  session["completeTurn"]({ type: "agent_end", messages: [] });

  await vi.waitFor(() => expect(metricsEvents(events)).toHaveLength(1));
  expect(metricsEvents(events)[0]?.metrics).toEqual<readonly ProviderMetric[]>([
    { label: "Tokens", value: "1.0K ↑ · 200 ↓" },
    { label: "Cache (last reply)", value: "50%", tone: "ok" },
    { label: "Cost", value: "$0.500" },
    { label: "Tool calls", value: "2" },
    { label: "Failures", value: "0/2" },
  ]);
  expect(usageEvents(events)).toHaveLength(2);
  expect(usageEvents(events).at(-1)?.usage).toEqual<ProviderUsage>({
    inputTokens: 1000,
    outputTokens: 200,
    cachedInputTokens: 1000,
    totalCostUsd: 0.5,
    contextWindowUsedTokens: 2048,
    contextWindowMaxTokens: 100_000,
  });
  expect(session["proc"].call).toHaveBeenCalledTimes(1);
});
