import { expect, test } from "vitest";
import type { ProviderMetric } from "@getpaseo/plugin/server/provider";

import { formatCached, formatDuration, formatSpeed, turnMetrics } from "./omo-metrics.js";

const labels = (rows: ProviderMetric[]): string[] => rows.map((row) => row.label);

test("timing.generationMs wins over every other source", () => {
  const rows = turnMetrics({
    timing: {
      requestedAt: 1000,
      firstTokenAt: 1500,
      lastTokenAt: 3000,
      endedAt: 3200,
      generationMs: 1400,
    },
    requestedAt: 900,
    firstDeltaAt: 950,
    lastDeltaAt: 3100,
    outputTokens: 100,
  });

  expect(rows).toEqual<ProviderMetric[]>([
    { label: "TTFT", value: "500ms" },
    { label: "Speed", value: "71.4 tok/s" },
    { label: "Model time", value: "1.4s" },
  ]);
});

test("lastTokenAt-firstTokenAt is used when generationMs is absent", () => {
  const rows = turnMetrics({
    timing: { requestedAt: 1000, firstTokenAt: 1500, lastTokenAt: 3000, endedAt: 3200 },
    requestedAt: 1000,
    outputTokens: 30,
  });

  expect(rows).toEqual<ProviderMetric[]>([
    { label: "TTFT", value: "500ms" },
    { label: "Speed", value: "20.0 tok/s" },
    { label: "Model time", value: "1.5s" },
  ]);
});

test("endedAt-firstTokenAt covers a message whose decode window is empty", () => {
  const rows = turnMetrics({
    timing: { requestedAt: 1000, firstTokenAt: 2000, lastTokenAt: 2000, endedAt: 3500 },
    requestedAt: 1000,
    outputTokens: 15,
  });

  expect(rows).toEqual<ProviderMetric[]>([
    { label: "TTFT", value: "1.0s" },
    { label: "Speed", value: "10.0 tok/s" },
    { label: "Model time", value: "1.5s" },
  ]);
});

test("local prompt/first-delta clock is the last resort without timing", () => {
  const rows = turnMetrics({
    requestedAt: 1000,
    firstDeltaAt: 1200,
    lastDeltaAt: 3200,
    outputTokens: 40,
  });

  expect(rows).toEqual<ProviderMetric[]>([
    { label: "TTFT", value: "200ms" },
    { label: "Speed", value: "20.0 tok/s" },
    { label: "Model time", value: "2.0s" },
  ]);
});

test("zero, negative and NaN values produce no rows", () => {
  const allZero = turnMetrics({
    timing: { requestedAt: 2500, firstTokenAt: 2000, lastTokenAt: 2000, endedAt: 2000, generationMs: 0 },
    requestedAt: 2000,
    firstDeltaAt: 2000,
    lastDeltaAt: 2000,
    outputTokens: 0,
  });
  expect(allZero).toEqual([]);

  const notANumber = turnMetrics({
    timing: { requestedAt: Number.NaN, firstTokenAt: Number.NaN, lastTokenAt: Number.NaN, generationMs: Number.NaN },
    requestedAt: Number.NaN,
    outputTokens: Number.NaN,
  });
  expect(notANumber).toEqual([]);

  const inverted = turnMetrics({
    timing: { requestedAt: 5000, firstTokenAt: 4000, lastTokenAt: 3000, endedAt: 3000 },
    requestedAt: 5000,
    outputTokens: 10,
  });
  expect(labels(inverted)).not.toContain("Model time");
  expect(labels(inverted)).not.toContain("TTFT");
});

test("rows are ordered TTFT, Speed, Model time and omit what cannot be computed", () => {
  const timingOnly = turnMetrics({
    timing: { requestedAt: 1000, firstTokenAt: 1300, lastTokenAt: 2300, endedAt: 2300 },
    requestedAt: 1000,
  });

  expect(labels(timingOnly)).toEqual(["TTFT", "Model time"]);
  expect(timingOnly[1]).toEqual({ label: "Model time", value: "1.0s" });
});

test("cached input tokens render between Speed and Model time", () => {
  const rows = turnMetrics({
    timing: { requestedAt: 1000, firstTokenAt: 1500, lastTokenAt: 3000, generationMs: 1400 },
    requestedAt: 1000,
    outputTokens: 100,
    cachedInputTokens: 24320,
  });

  expect(rows).toEqual<ProviderMetric[]>([
    { label: "TTFT", value: "500ms" },
    { label: "Speed", value: "71.4 tok/s" },
    { label: "Cached", value: "24.3k" },
    { label: "Model time", value: "1.4s" },
  ]);
});

test("cached input tokens are omitted when zero, undefined or NaN", () => {
  const base = {
    timing: { requestedAt: 1000, firstTokenAt: 1500, lastTokenAt: 3000, generationMs: 1400 },
    requestedAt: 1000,
    outputTokens: 100,
  };
  expect(labels(turnMetrics({ ...base, cachedInputTokens: 0 }))).not.toContain("Cached");
  expect(labels(turnMetrics(base))).not.toContain("Cached");
  expect(labels(turnMetrics({ ...base, cachedInputTokens: Number.NaN }))).not.toContain("Cached");
});

test("formatCached renders raw below a thousand, then one decimal k and m", () => {
  expect(formatCached(999)).toBe("999");
  expect(formatCached(24320)).toBe("24.3k");
  expect(formatCached(1_200_000)).toBe("1.2m");
  expect(formatCached(0)).toBeUndefined();
  expect(formatCached(Number.NaN)).toBeUndefined();
  expect(formatCached(undefined)).toBeUndefined();
});

test("formatDuration renders whole milliseconds below a second and one decimal above", () => {
  expect(formatDuration(45)).toBe("45ms");
  expect(formatDuration(999)).toBe("999ms");
  expect(formatDuration(1000)).toBe("1.0s");
  expect(formatDuration(13921)).toBe("13.9s");
  expect(formatDuration(0.4)).toBeUndefined();
  expect(formatDuration(0)).toBeUndefined();
  expect(formatDuration(-12)).toBeUndefined();
  expect(formatDuration(Number.NaN)).toBeUndefined();
  expect(formatDuration(Number.POSITIVE_INFINITY)).toBeUndefined();
  expect(formatDuration(undefined)).toBeUndefined();
});

test("formatSpeed needs both output tokens and a positive model time", () => {
  expect(formatSpeed(236, 2282)).toBe("103.4 tok/s");
  expect(formatSpeed(1, 10_000)).toBe("0.1 tok/s");
  expect(formatSpeed(0, 1000)).toBeUndefined();
  expect(formatSpeed(10, 0)).toBeUndefined();
  expect(formatSpeed(10, undefined)).toBeUndefined();
  expect(formatSpeed(undefined, 1000)).toBeUndefined();
  expect(formatSpeed(Number.NaN, 1000)).toBeUndefined();
});
