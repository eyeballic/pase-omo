import type { ProviderMetric } from "@getpaseo/plugin/server/provider";

/**
 * Timestamps OmO stamps on an assistant `message_end` (`timing`).
 *
 * `generationMs` is present only when the decode window was non-zero, so its
 * absence is normal and every other field is optional too.
 */
export interface TurnTiming {
  requestedAt?: number;
  firstTokenAt?: number;
  lastTokenAt?: number;
  endedAt?: number;
  generationMs?: number;
}

/** One assistant reply's usage; every field is published only when OmO sent it. */
export interface TurnStepUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** `usage.cost.total`, the provider-reported price of this reply. */
  costTotal?: number;
}

/** One assistant step of a turn, as Paseo's turn footer counts it. */
export interface TurnStep {
  model?: string;
  responseModel?: string;
  thinkingLevel?: string;
  timing?: TurnTiming;
  usage?: TurnStepUsage;
}

export interface TurnMetricInput {
  steps: readonly TurnStep[];
  /** When the turn's prompt was sent, the start of `Elapsed`. */
  requestedAt: number;
  /** When the turn completed, the end of `Elapsed`. */
  completedAt: number;
  /** Unioned wall time of this turn's tools, in milliseconds. */
  toolTimeMs?: number;
  /** First assistant text/thinking delta this provider saw for the turn. */
  firstDeltaAt?: number;
}

/**
 * The turn footer, matching the rows Paseo's own providers publish.
 *
 * OmO reports each model request of a turn as its own assistant message with
 * real `timing` and `usage`, so the turn is the sum of its steps. A row whose
 * value is unknown or not positive is dropped instead of shown as a fake zero;
 * a step without timing or usage only costs the rows that read that data.
 */
export function turnMetrics(input: TurnMetricInput): ProviderMetric[] {
  const { steps } = input;
  const last = steps.at(-1);
  if (!last) return [];

  const model = modelName(last);
  const modelTimes = steps.map(stepModelTimeMs);
  const modelTimeMs = sumAll(modelTimes);
  const elapsedMs = difference(input.completedAt, input.requestedAt);
  const toolMs = input.toolTimeMs;
  const ttfts = steps.map((step, index) =>
    stepTtftMs(step, index === 0 ? input.requestedAt : undefined, index === 0 ? input.firstDeltaAt : undefined),
  );
  const ttftTotal = sumAll(ttfts);
  const inputSum = sumAll(steps.map((step) => step.usage?.input));
  const outputSum = sumAll(steps.map((step) => step.usage?.output));
  const cacheReadSum = sumAll(steps.map((step) => step.usage?.cacheRead));
  const cacheWriteSum = sumAll(steps.map((step) => step.usage?.cacheWrite));
  const costSum = sumAll(steps.map((step) => step.usage?.costTotal));

  const metrics: ProviderMetric[] = [];
  if (model !== undefined) metrics.push({ label: "Model", value: model });

  // Paseo's plausibility cap: a rate that fast came from a bad timestamp.
  const speed =
    outputSum !== undefined && modelTimeMs !== undefined
      ? formatMetricRate(outputSum / (modelTimeMs / 1000))
      : undefined;
  if (speed !== null && speed !== undefined) metrics.push({ label: "Speed", value: speed });

  const elapsed = elapsedMs !== undefined && elapsedMs > 0 ? formatMetricDuration(elapsedMs) : undefined;
  if (elapsed !== undefined) metrics.push({ label: "Elapsed", value: elapsed });

  const modelTime = modelTimeMs !== undefined ? formatMetricDuration(modelTimeMs) : undefined;
  if (modelTime !== undefined) metrics.push({ label: "Model time", value: modelTime });

  const toolTime = toolMs !== undefined && toolMs > 0 ? formatMetricDuration(toolMs) : undefined;
  if (toolTime !== undefined) metrics.push({ label: "Tool time", value: toolTime });

  const ttft =
    ttftTotal !== undefined ? formatMetricDuration(ttftTotal / steps.length) : undefined;
  if (ttft !== undefined) {
    metrics.push({ label: steps.length === 1 ? "TTFT" : "Average TTFT", value: ttft });
  }

  if (steps.length > 1) metrics.push({ label: "Steps", value: String(steps.length) });

  if (inputSum !== undefined && outputSum !== undefined && inputSum + outputSum > 0) {
    metrics.push({ label: "Tokens", value: formatTokenPair(inputSum, outputSum) });
  }

  if (inputSum !== undefined && cacheReadSum !== undefined && cacheWriteSum !== undefined) {
    const percent = computeCacheHitPercent({
      input: inputSum,
      cacheRead: cacheReadSum,
      cacheWrite: cacheWriteSum,
    });
    if (percent !== null) {
      const tone = cacheHitTone(percent);
      metrics.push({ label: "Cache", value: `${percent}%`, ...(tone ? { tone } : {}) });
    }
  }

  const cost = costSum !== undefined ? formatMetricCost(costSum) : undefined;
  if (cost !== undefined) metrics.push({ label: "Cost", value: cost });

  return metrics;
}

/** Cumulative counters from OmO's `get_session_stats`. */
export interface SessionStats {
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  cost?: number;
  /** Present when a turn ran on a model with no known price; `cost` is then a lower bound. */
  costUnknown?: boolean;
  toolCalls?: number;
  failures?: {
    requests?: number;
    erroredRequests?: number;
    abortedRequests?: number;
    failedDurationMs?: number;
  };
}

export interface SessionMetricInput {
  stats: SessionStats;
  /** The last assistant reply's usage, which the cache row describes. */
  lastReply?: TurnStepUsage;
}

/**
 * The session footer: totals OmO keeps itself, plus the last reply's cache hit.
 *
 * A session-wide cache figure would blend prompts from before and after
 * compactions, so the cache row is the last reply's share, as Paseo's own
 * providers do.
 */
export function sessionMetrics(input: SessionMetricInput): ProviderMetric[] {
  const { stats } = input;
  const metrics: ProviderMetric[] = [];

  const inputTokens = finite(stats.tokens?.input);
  const outputTokens = finite(stats.tokens?.output);
  if (inputTokens !== undefined && outputTokens !== undefined && inputTokens + outputTokens > 0) {
    metrics.push({ label: "Tokens", value: formatTokenPair(inputTokens, outputTokens) });
  }

  const reply = input.lastReply;
  if (reply !== undefined) {
    const percent = computeCacheHitPercent({
      input: finite(reply.input),
      cacheRead: finite(reply.cacheRead),
      cacheWrite: finite(reply.cacheWrite),
    });
    if (percent !== null) {
      const tone = cacheHitTone(percent);
      metrics.push({ label: "Cache (last reply)", value: `${percent}%`, ...(tone ? { tone } : {}) });
    }
  }

  const cost = finite(stats.cost);
  const formattedCost = cost !== undefined ? formatMetricCost(cost) : undefined;
  if (formattedCost !== undefined) {
    metrics.push({ label: "Cost", value: stats.costUnknown === true ? `≥${formattedCost}` : formattedCost });
  }

  const toolCalls = finite(stats.toolCalls);
  if (toolCalls !== undefined && toolCalls > 0) {
    metrics.push({ label: "Tool calls", value: `${toolCalls}` });
  }

  const requests = finite(stats.failures?.requests);
  if (requests !== undefined && requests > 0) {
    const failed = (finite(stats.failures?.erroredRequests) ?? 0) + (finite(stats.failures?.abortedRequests) ?? 0);
    metrics.push({
      label: "Failures",
      value: `${failed}/${requests}`,
      ...(failed > 0 ? { tone: "warning" as const } : {}),
    });
  }

  const failedDuration = finite(stats.failures?.failedDurationMs);
  if (failedDuration !== undefined && failedDuration > 0) {
    const value = formatMetricDuration(failedDuration);
    if (value !== undefined) metrics.push({ label: "Failed time", value });
  }

  return metrics;
}

/** The model the reply reports it served, with its thinking level. */
function modelName(step: TurnStep): string | undefined {
  const model = step.responseModel ?? step.model;
  if (model === undefined || model.length === 0) return undefined;
  const level = step.thinkingLevel;
  return level !== undefined && level.length > 0 && level !== "off" ? `${model} (${level})` : model;
}

/** The reply's model time: the decode window, or its token timestamps. */
function stepModelTimeMs(step: TurnStep): number | undefined {
  const timing = step.timing;
  return pickPositive(
    timing?.generationMs,
    difference(timing?.lastTokenAt, timing?.firstTokenAt),
    difference(timing?.endedAt, timing?.firstTokenAt),
  );
}

/** One reply's time to first token; the first may fall back to the local delta clock. */
function stepTtftMs(
  step: TurnStep,
  turnRequestedAt: number | undefined,
  firstDeltaAt: number | undefined,
): number | undefined {
  const timing = step.timing;
  const ttft = pickPositive(
    difference(timing?.firstTokenAt, timing?.requestedAt ?? turnRequestedAt),
    difference(firstDeltaAt, turnRequestedAt),
  );
  return ttft;
}

function finite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

/** The sum, or undefined when any value is missing so a partial total is never shown. */
function sumAll(values: readonly (number | undefined)[]): number | undefined {
  let total = 0;
  for (const value of values) {
    if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
    total += value;
  }
  return total;
}

function pickPositive(...candidates: Array<number | undefined>): number | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined && Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return undefined;
}

function difference(later: number | undefined, earlier: number | undefined): number | undefined {
  if (later === undefined || earlier === undefined) return undefined;
  if (!Number.isFinite(later) || !Number.isFinite(earlier)) return undefined;
  return later - earlier;
}

const MAX_PLAUSIBLE_TOKENS_PER_SECOND = 5000;
const CACHE_HIT_OK_PERCENT = 50;

/** Paseo's duration strings: `<0.1s`, `0.4s`, `12.5s`, `1m 5s`. */
export function formatMetricDuration(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  if (ms > 0 && ms < 50) return "<0.1s";
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Paseo's token counts: `950`, `12.3K`, `1.2M`. */
export function formatMetricTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  const count = Math.round(tokens);
  if (count < 1000) return String(count);
  const tenthsOfThousands = Math.round(count / 100);
  if (tenthsOfThousands < 10000) return `${(tenthsOfThousands / 10).toFixed(1)}K`;
  return `${(Math.round(count / 100000) / 10).toFixed(1)}M`;
}

export function formatTokenPair(input: number, output: number): string {
  return `${formatMetricTokens(input)} ↑ · ${formatMetricTokens(output)} ↓`;
}

/** Paseo's rate: `~42 tok/s`, capped so a bad timestamp cannot fake a fast model. */
export function formatMetricRate(tokensPerSecond: number): string | undefined {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond > MAX_PLAUSIBLE_TOKENS_PER_SECOND) return undefined;
  const rounded = Math.round(tokensPerSecond);
  return rounded > 0 ? `~${rounded} tok/s` : undefined;
}

/** Paseo's prices: `<$0.001`, `$0.045`, `$1.23`. */
export function formatMetricCost(usd: number): string | undefined {
  if (!Number.isFinite(usd) || usd <= 0) return undefined;
  if (usd < 0.0005) return "<$0.001";
  // 0.9995 is where three decimals would round up to "$1.000".
  return usd < 0.9995 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

/** The share of prompt tokens served from cache, as a whole percent. */
export function computeCacheHitPercent(tokens: {
  input: number | undefined;
  cacheRead: number | undefined;
  cacheWrite: number | undefined;
}): number | null {
  const counts = [tokens.input, tokens.cacheRead, tokens.cacheWrite];
  if (counts.some((count) => count === undefined || !Number.isFinite(count) || count < 0)) return null;
  const prompt = (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
  return prompt > 0 ? Math.round(((tokens.cacheRead ?? 0) / prompt) * 100) : null;
}

export function cacheHitTone(percent: number): "ok" | undefined {
  return percent >= CACHE_HIT_OK_PERCENT ? "ok" : undefined;
}

/**
 * Unions overlapping or touching intervals, so time shared by parallel work
 * (tool calls running side by side) counts once.
 */
export function mergeTimeIntervals(intervals: readonly (readonly [number, number])[]): Array<[number, number]> {
  const ordered = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end >= start)
    .slice()
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ordered) {
    const current = merged.at(-1);
    if (current && start <= current[1]) current[1] = Math.max(current[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
