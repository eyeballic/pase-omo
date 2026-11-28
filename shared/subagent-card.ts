import { z } from "zod";

/** Timeline row kind for one OmO `task()` child, drawn read-only in the chat. */
export const SUBAGENT_CARD_KIND = "omo-subagent-task";
export const SUBAGENT_CARD_VERSION = 1;

/**
 * Titles are capped here rather than in the renderer so a long prompt excerpt
 * cannot reach the card at full length: the record's `task_summary` can be a
 * whole sentence and the phone header has one line.
 */
export const SUBAGENT_TITLE_MAX = 120;

export const SubagentTokenCountsSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
});

export const SubagentCardSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().min(1),
  /** Lower-cased record status; "running" when the record carried none. */
  status: z.string(),
  category: z.string().nullable(),
  /** The model that actually ran, after any fallback. */
  model: z.string().nullable(),
  // True when the resolved model differs from the request, i.e. a fallback ran.
  fallback: z.boolean(),
  requestedModel: z.string().nullable(),
  resolvedModel: z.string().nullable(),
  turns: z.number().int().nonnegative().nullable(),
  toolCalls: z.number().int().nonnegative().nullable(),
  tokens: SubagentTokenCountsSchema.nullable(),
  /** This child's own spend, never the session's. */
  costUsd: z.number().nonnegative().nullable(),
  startedAt: z.string().nullable(),
  terminalAt: z.string().nullable(),
  /**
   * A record that still says "running" without a live host, so the card must
   * not present it as in flight.
   */
  stale: z.boolean(),
});

export type SubagentTokenCounts = z.infer<typeof SubagentTokenCountsSchema>;
export type SubagentCard = z.infer<typeof SubagentCardSchema>;

/**
 * Fingerprint of everything the card draws.
 *
 * `startedAt` and `terminalAt` are deliberately absent: the card does not
 * render them, and they only move together with `status`, which is included.
 * `updatedAt` never reaches the card at all - it is the record's write clock and
 * changes on every pass. Including either would republish an unchanged card.
 * `stale` IS included: it is drawn, and it flips on its own when a running
 * record goes quiet, which is exactly a change the user must see.
 */
export function subagentCardSignature(card: SubagentCard): string {
  return JSON.stringify([
    card.taskId,
    card.title,
    card.status,
    card.category,
    card.model,
    card.fallback,
    card.requestedModel,
    card.resolvedModel,
    card.turns,
    card.toolCalls,
    card.tokens === null ? null : [card.tokens.input, card.tokens.output],
    card.costUsd,
    card.stale,
  ]);
}
