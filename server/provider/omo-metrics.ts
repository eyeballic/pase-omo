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

export interface TurnMetricInput {
  timing?: TurnTiming;
  /** When the turn's prompt was sent, the last-resort start of the turn. */
  requestedAt: number;
  /** First assistant text/thinking delta this provider saw for the turn. */
  firstDeltaAt?: number;
  lastDeltaAt?: number;
  /** `usage.output` of the last assistant message. */
  outputTokens?: number;
  /** `usage.cacheRead` of the last assistant message. */
  cachedInputTokens?: number;
}

/**
 * The turn footer's TTFT, Speed and Model time rows.
 *
 * Paseo's own pi provider builds these from a `durationMs` stamp; OmO never
 * sends one. It sends the real timing instead, so the provider computes the
 * rows itself: `generationMs` first, then the message's own timestamps, and
 * only as a last resort this process's prompt/first-delta clock. A row whose
 * value is not a finite number above zero is dropped rather than shown as a
 * fake zero.
 */
export function turnMetrics(input: TurnMetricInput): ProviderMetric[] {
  const { timing } = input;
  const modelTimeMs = pickPositive(
    timing?.generationMs,
    difference(timing?.lastTokenAt, timing?.firstTokenAt),
    difference(timing?.endedAt, timing?.firstTokenAt),
    difference(input.lastDeltaAt, input.firstDeltaAt),
  );
  const ttftMs = pickPositive(
    difference(timing?.firstTokenAt, timing?.requestedAt ?? input.requestedAt),
    difference(input.firstDeltaAt, input.requestedAt),
  );

  const metrics: ProviderMetric[] = [];
  const ttft = formatDuration(ttftMs);
  if (ttft !== undefined) metrics.push({ label: "TTFT", value: ttft });

  const speed = formatSpeed(input.outputTokens, modelTimeMs);
  if (speed !== undefined) metrics.push({ label: "Speed", value: speed });

  const cached = formatCached(input.cachedInputTokens);
  if (cached !== undefined) metrics.push({ label: "Cached", value: cached });

  const modelTime = formatDuration(modelTimeMs);
  if (modelTime !== undefined) metrics.push({ label: "Model time", value: modelTime });
  return metrics;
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

/** `N.Ns` from a second up, `Nms` (whole milliseconds) below it. */
export function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  const whole = Math.round(ms);
  return whole > 0 ? `${whole}ms` : undefined;
}

/** Cached input tokens: raw below a thousand, one decimal `k` then `m`. */
export function formatCached(tokens: number | undefined): string | undefined {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}m`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${Math.round(tokens)}`;
}

/** Output tokens per second of decode, one decimal. */
export function formatSpeed(tokens: number | undefined, modelTimeMs: number | undefined): string | undefined {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (modelTimeMs === undefined || !Number.isFinite(modelTimeMs) || modelTimeMs <= 0) return undefined;
  const rate = tokens / (modelTimeMs / 1000);
  if (!Number.isFinite(rate) || rate <= 0) return undefined;
  const rounded = Number(rate.toFixed(1));
  return rounded > 0 ? `${rate.toFixed(1)} tok/s` : undefined;
}
