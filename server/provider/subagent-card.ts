import type { SubagentCard } from "../../shared/subagent-card.js";
import { SUBAGENT_TITLE_MAX } from "../../shared/subagent-card.js";
import type { TaskRecord, TaskRunStats } from "./task-watch.js";

/**
 * How long a `running` record may go without a heartbeat before its card stops
 * claiming to be live.
 *
 * OmO rewrites `updated_at`/`run_stats` as a child works, so ten quiet minutes
 * means the record outlived its writer (a killed daemon leaves the file saying
 * `running` forever - several such records already sit in the project trees).
 * A record with no `host_pid` is stale immediately: nothing is holding it.
 */
export const SUBAGENT_STALE_AFTER_MS = 10 * 60 * 1000;

/** Timeline item id for a task's card: stable across republishes. */
export const subagentCardId = (taskId: string): string => `subagent-${taskId}`;

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

/**
 * A model's identity, not its label: `${provider}/${model_id}` when both are
 * present, else `display`, else null.
 *
 * The two displays in one record are written by different layers - a request
 * says `eyeball/deepseek-v4.1-flash` where the resolved record says
 * `DeepSeek V4.1 Flash` - so comparing displays reported a fallback for a child
 * that ran exactly what it asked for.
 */
function identityOf(model: unknown): string | null {
  if (typeof model !== "object" || model === null) return null;
  const ref = model as { provider?: unknown; model_id?: unknown; display?: unknown };
  const provider = text(ref.provider);
  const modelId = text(ref.model_id);
  if (provider !== null && modelId !== null) return `${provider}/${modelId}`;
  return text(ref.display);
}

function modelName(record: TaskRecord): string | null {
  return identityOf(record.resolved_model) ?? text(record.model);
}

function usedFallback(record: TaskRecord): boolean {
  const requested = identityOf(record.requested_model);
  const resolved = identityOf(record.resolved_model);
  return requested !== null && resolved !== null && requested !== resolved;
}

function titleOf(record: TaskRecord): string {
  const headline =
    text(record.task_summary) ?? text(record.description) ?? text(record.name) ?? record.task_id;
  return headline.slice(0, SUBAGENT_TITLE_MAX);
}

function tokensOf(stats: TaskRunStats | undefined): SubagentCard["tokens"] {
  const input = count(stats?.input_tokens);
  const output = count(stats?.output_tokens);
  return input === null || output === null ? null : { input, output };
}

/**
 * A running record is stale when nothing holds it or it has gone quiet.
 *
 * A terminal record is never stale: it is not claiming to be live, so an old
 * `updated_at` on it is just history.
 */
function isStale(record: TaskRecord, status: string, now: number): boolean {
  if (status !== "running") return false;
  if (typeof record.host_pid !== "number") return true;
  const updated = typeof record.updated_at === "string" ? Date.parse(record.updated_at) : Number.NaN;
  if (!Number.isFinite(updated)) return false;
  return now - updated > SUBAGENT_STALE_AFTER_MS;
}

/** One record as the card draws it; null when the record cannot name a task. */
export function toSubagentCard(record: TaskRecord, now = Date.now()): SubagentCard | null {
  const taskId = text(record.task_id);
  if (taskId === null) return null;
  const status = text(record.status)?.toLowerCase() ?? "running";
  const stats = record.run_stats;
  return {
    taskId,
    title: titleOf(record),
    status,
    category: text(record.category),
    model: modelName(record),
    fallback: usedFallback(record),
    requestedModel: identityOf(record.requested_model),
    resolvedModel: identityOf(record.resolved_model),
    turns: count(stats?.turns),
    toolCalls: count(stats?.tool_calls),
    tokens: tokensOf(stats),
    costUsd: typeof stats?.cost_usd === "number" && Number.isFinite(stats.cost_usd) ? stats.cost_usd : null,
    startedAt: text(record.started_at),
    terminalAt: text(record.terminal_at),
    stale: isStale(record, status, now),
  };
}

/**
 * The cards one session's task records produce, ready to append.
 *
 * Records without `parent_session_id` are skipped: `readTaskRecords` already
 * filters by session, but this function is also the pure seam a test drives
 * directly, and a record that cannot name its parent must never be attributed
 * to the chat that happens to read it.
 */
export function subagentCards(
  records: readonly TaskRecord[],
  now = Date.now(),
): { card: SubagentCard; id: string }[] {
  const cards: { card: SubagentCard; id: string }[] = [];
  for (const record of records) {
    if (text(record.parent_session_id) === null) continue;
    const card = toSubagentCard(record, now);
    if (card === null) continue;
    cards.push({ card, id: subagentCardId(card.taskId) });
  }
  return cards;
}
