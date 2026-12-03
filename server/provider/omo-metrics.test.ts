import { expect, test } from "vitest";
import type { ProviderMetric } from "@getpaseo/plugin/server/provider";

import {
  cacheHitTone,
  computeCacheHitPercent,
  formatMetricCost,
  formatMetricDuration,
  formatMetricRate,
  formatMetricTokens,
  formatTokenPair,
  mergeTimeIntervals,
  sessionMetrics,
  turnMetrics,
  type TurnStep,
} from "./omo-metrics.js";

const labels = (rows: ProviderMetric[]): string[] => rows.map((row) => row.label);

const step = (overrides: Partial<TurnStep> = {}): TurnStep => ({
  model: "m",
  timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 2200, generationMs: 1000 },
  usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, costTotal: 0.001 },
  ...overrides,
});

test("a single step publishes the full Paseo row set in order", () => {
  const rows = turnMetrics({
    steps: [
      {
        model: "claude-sonnet-4",
        responseModel: "claude-sonnet-4-20250514",
        thinkingLevel: "high",
        timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 3200, endedAt: 3300, generationMs: 2000 },
        usage: { input: 1200, output: 300, cacheRead: 800, cacheWrite: 50, costTotal: 0.0123 },
      },
    ],
    requestedAt: 1000,
    completedAt: 4300,
    toolTimeMs: 500,
  });

  expect(rows).toEqual<ProviderMetric[]>([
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
});

test("an off or absent thinking level leaves the model name bare", () => {
  const rows = turnMetrics({ steps: [step({ thinkingLevel: "off" })], requestedAt: 1000, completedAt: 2000 });
  expect(rows[0]).toEqual({ label: "Model", value: "m" });
});

test("multiple steps sum tokens, cost and model time and add Steps", () => {
  const rows = turnMetrics({
    steps: [
      {
        model: "m",
        timing: { requestedAt: 1000, firstTokenAt: 1200, lastTokenAt: 2200, generationMs: 1000 },
        usage: { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0, costTotal: 0.001 },
      },
      {
        model: "m",
        timing: { requestedAt: 2500, firstTokenAt: 2700, lastTokenAt: 4700, generationMs: 2000 },
        usage: { input: 200, output: 250, cacheRead: 700, cacheWrite: 100, costTotal: 0.002 },
      },
    ],
    requestedAt: 1000,
    completedAt: 4800,
  });

  expect(rows).toEqual<ProviderMetric[]>([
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

test("a step without timing or usage drops only the rows that read it", () => {
  const rows = turnMetrics({
    steps: [
      { model: "a" },
      {
        model: "b",
        timing: { requestedAt: 2000, firstTokenAt: 2100, lastTokenAt: 2600, generationMs: 500 },
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costTotal: 0.001 },
      },
    ],
    requestedAt: 1000,
    completedAt: 3000,
  });

  expect(labels(rows)).toEqual(["Model", "Elapsed", "Steps"]);
  expect(rows[0]).toEqual({ label: "Model", value: "b" });
});

test("zero, negative and NaN values produce no row", () => {
  expect(turnMetrics({ steps: [], requestedAt: 1000, completedAt: 2000 })).toEqual([]);

  const notANumber = turnMetrics({
    steps: [
      {
        timing: { requestedAt: Number.NaN, firstTokenAt: Number.NaN, lastTokenAt: Number.NaN, generationMs: Number.NaN },
        usage: { input: Number.NaN, output: Number.NaN, cacheRead: Number.NaN, cacheWrite: Number.NaN, costTotal: Number.NaN },
      },
    ],
    requestedAt: Number.NaN,
    completedAt: Number.NaN,
  });
  expect(notANumber).toEqual([]);

  const inverted = turnMetrics({
    steps: [step({ timing: { requestedAt: 5000, firstTokenAt: 4000, lastTokenAt: 3000, endedAt: 3000 }, usage: { output: 10 } })],
    requestedAt: 5000,
    completedAt: 4000,
  });
  expect(labels(inverted)).not.toContain("Model time");
  expect(labels(inverted)).not.toContain("TTFT");
  expect(labels(inverted)).not.toContain("Elapsed");
});

test("cache percent is the prompt-cache share, toned ok from fifty percent", () => {
  const warm = turnMetrics({
    steps: [step({ usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0, costTotal: 0.001 } })],
    requestedAt: 1000,
    completedAt: 2000,
  });
  expect(warm).toContainEqual({ label: "Cache", value: "90%", tone: "ok" });

  const cold = turnMetrics({
    steps: [step({ usage: { input: 900, output: 10, cacheRead: 100, cacheWrite: 0, costTotal: 0.001 } })],
    requestedAt: 1000,
    completedAt: 2000,
  });
  expect(cold).toContainEqual({ label: "Cache", value: "10%" });

  expect(computeCacheHitPercent({ input: 1200, cacheRead: 800, cacheWrite: 50 })).toBe(39);
  expect(computeCacheHitPercent({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  expect(computeCacheHitPercent({ input: -1, cacheRead: 10, cacheWrite: 0 })).toBeNull();
  expect(computeCacheHitPercent({ input: undefined, cacheRead: 10, cacheWrite: 0 })).toBeNull();
  expect(computeCacheHitPercent({ input: 50, cacheRead: 50, cacheWrite: 0 })).toBe(50);
  expect(cacheHitTone(50)).toBe("ok");
  expect(cacheHitTone(49)).toBeUndefined();
});

test("Paseo's duration strings cover sub-tenth, seconds and minutes", () => {
  expect(formatMetricDuration(1)).toBe("<0.1s");
  expect(formatMetricDuration(49)).toBe("<0.1s");
  expect(formatMetricDuration(400)).toBe("0.4s");
  expect(formatMetricDuration(12_500)).toBe("12.5s");
  expect(formatMetricDuration(65_000)).toBe("1m 5s");
  expect(formatMetricDuration(0)).toBe("0.0s");
  expect(formatMetricDuration(-1)).toBeUndefined();
  expect(formatMetricDuration(Number.NaN)).toBeUndefined();
  expect(formatMetricDuration(Number.POSITIVE_INFINITY)).toBeUndefined();
});

test("Paseo's token strings cover raw, thousands and millions", () => {
  expect(formatMetricTokens(950)).toBe("950");
  expect(formatMetricTokens(12_345)).toBe("12.3K");
  expect(formatMetricTokens(1_000_000)).toBe("1.0M");
  expect(formatMetricTokens(1_200_000)).toBe("1.2M");
  expect(formatMetricTokens(0)).toBe("0");
  expect(formatMetricTokens(Number.NaN)).toBe("0");
  expect(formatTokenPair(1200, 350)).toBe("1.2K ↑ · 350 ↓");
});

test("Paseo's rate keeps its plausibility cap and rounding", () => {
  expect(formatMetricRate(42.4)).toBe("~42 tok/s");
  expect(formatMetricRate(5000)).toBe("~5000 tok/s");
  expect(formatMetricRate(5000.4)).toBeUndefined();
  expect(formatMetricRate(0.4)).toBeUndefined();
  expect(formatMetricRate(0)).toBeUndefined();
  expect(formatMetricRate(-5)).toBeUndefined();
  expect(formatMetricRate(Number.NaN)).toBeUndefined();
});

test("Paseo's cost strings switch precision at the rounding boundaries", () => {
  expect(formatMetricCost(0.0004)).toBe("<$0.001");
  expect(formatMetricCost(0.0123)).toBe("$0.012");
  expect(formatMetricCost(0.045)).toBe("$0.045");
  expect(formatMetricCost(0.9994)).toBe("$0.999");
  expect(formatMetricCost(0.9995)).toBe("$1.00");
  expect(formatMetricCost(1.234)).toBe("$1.23");
  expect(formatMetricCost(0)).toBeUndefined();
  expect(formatMetricCost(-1)).toBeUndefined();
  expect(formatMetricCost(Number.NaN)).toBeUndefined();
});

test("overlapping and touching tool intervals count once", () => {
  expect(
    mergeTimeIntervals([
      [1000, 1200],
      [1100, 1300],
      [1100, 1150],
      [2000, 2100],
    ]),
  ).toEqual([
    [1000, 1300],
    [2000, 2100],
  ]);
  expect(mergeTimeIntervals([[Number.NaN, 5]])).toEqual([]);
});

test("session metrics publish totals, last-reply cache, failures and the cost lower bound", () => {
  const rows = sessionMetrics({
    stats: {
      tokens: { input: 12_000, output: 3400 },
      cost: 0.045,
      toolCalls: 12,
      failures: { requests: 6, erroredRequests: 1, abortedRequests: 1, failedDurationMs: 4200 },
    },
    lastReply: { input: 1000, cacheRead: 1000, cacheWrite: 0 },
  });

  expect(rows).toEqual<ProviderMetric[]>([
    { label: "Tokens", value: "12.0K ↑ · 3.4K ↓" },
    { label: "Cache (last reply)", value: "50%", tone: "ok" },
    { label: "Cost", value: "$0.045" },
    { label: "Tool calls", value: "12" },
    { label: "Failures", value: "2/6", tone: "warning" },
    { label: "Failed time", value: "4.2s" },
  ]);

  expect(sessionMetrics({ stats: { cost: 0.045, costUnknown: true } })).toEqual<ProviderMetric[]>([
    { label: "Cost", value: "≥$0.045" },
  ]);
});

test("session metrics omit what the stats answer does not carry", () => {
  expect(sessionMetrics({ stats: {} })).toEqual([]);
  expect(sessionMetrics({ stats: { tokens: { input: 0, output: 0 } } })).toEqual([]);
  expect(
    sessionMetrics({ stats: { failures: { requests: 3, erroredRequests: 0, abortedRequests: 0 } } }),
  ).toEqual([{ label: "Failures", value: "0/3" }]);
  expect(sessionMetrics({ stats: { failures: { requests: 0, failedDurationMs: 0 } } })).toEqual([]);
  expect(sessionMetrics({ stats: { failures: { requests: 1, failedDurationMs: 0 } } })).toEqual([
    { label: "Failures", value: "0/1" },
  ]);
});
