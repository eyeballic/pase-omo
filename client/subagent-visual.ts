import type { PluginTheme } from "@getpaseo/plugin";
import { StyleSheet } from "react-native";

import type { SubagentCard } from "../shared/subagent-card";

export type SubagentCardTheme = {
  readonly colors: Pick<
    PluginTheme["colors"],
    | "surface1"
    | "surface2"
    | "border"
    | "foreground"
    | "foregroundMuted"
    | "accent"
    | "statusSuccess"
    | "statusWarning"
    | "statusDanger"
  >;
};

export type SubagentCardModel = {
  badge: string;
  title: string;
  /** Never "Running" while the record is stale: the card must not claim a live child. */
  statusLabel: string;
  statusColor: string;
  category: string | null;
  /** Model name plus a "fallback" marker when the request was not what ran. */
  modelLabel: string | null;
  /** `turns · tool calls · tokens`, omitting whatever the record did not have. */
  meta: string | null;
  /** Qualified as the child's own spend so it cannot be read as the session total. */
  cost: string | null;
  staleNote: string | null;
  accessibilityLabel: string;
  titleLines: number | null;
};

const BADGE = "SUBAGENT";

function statusLabelOf(card: SubagentCard): string {
  if (card.stale) return "Stale";
  switch (card.status) {
    case "running":
      return "Running";
    case "completed":
      return "Completed";
    case "cancelled":
    case "canceled":
      return "Cancelled";
    case "failed":
    case "error":
      return "Failed";
    default:
      return card.status.length > 0 ? card.status[0]!.toUpperCase() + card.status.slice(1) : "Unknown";
  }
}

function statusColorOf(card: SubagentCard, theme: SubagentCardTheme): string {
  if (card.stale) return theme.colors.statusWarning;
  switch (card.status) {
    case "running":
      return theme.colors.accent;
    case "completed":
      return theme.colors.statusSuccess;
    case "failed":
    case "error":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

/** Compact counts: 233250 → "233.3k", so a token line fits one row on a phone. */
function formatCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
}

const plural = (value: number, one: string, many: string): string => `${value} ${value === 1 ? one : many}`;

function metaOf(card: SubagentCard): string | null {
  const pieces: string[] = [];
  if (card.turns !== null) pieces.push(plural(card.turns, "turn", "turns"));
  if (card.toolCalls !== null) pieces.push(plural(card.toolCalls, "tool call", "tool calls"));
  if (card.tokens !== null) pieces.push(`${formatCount(card.tokens.input)} in / ${formatCount(card.tokens.output)} out tokens`);
  return pieces.length > 0 ? pieces.join(" · ") : null;
}

export function subagentCardModel(card: SubagentCard, theme: SubagentCardTheme): SubagentCardModel {
  const statusLabel = statusLabelOf(card);
  return {
    badge: BADGE,
    title: card.title,
    statusLabel,
    statusColor: statusColorOf(card, theme),
    category: card.category,
    modelLabel:
      card.model === null ? null : card.fallback ? `${card.model} · fallback` : card.model,
    meta: metaOf(card),
    cost: card.costUsd === null ? null : `child cost $${card.costUsd.toFixed(4)}`,
    staleNote: card.stale ? "Stale · no live host for this task" : null,
    accessibilityLabel: `${BADGE}, ${statusLabel}, ${card.title}`,
    titleLines: 1,
  };
}

export function createSubagentStyles(theme: SubagentCardTheme, compact: boolean) {
  return StyleSheet.create({
    card: {
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: compact ? 12 : 10,
      paddingVertical: compact ? 10 : 8,
      gap: compact ? 8 : 6,
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    badge: {
      color: theme.colors.foregroundMuted,
      backgroundColor: theme.colors.surface2,
      borderRadius: 6,
      paddingHorizontal: 6,
      paddingVertical: 2,
      fontSize: 11,
      fontWeight: "600",
    },
    title: {
      flexShrink: 1,
      color: theme.colors.foreground,
      fontSize: compact ? 14 : 13,
      fontWeight: "600",
    },
    chips: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 6,
    },
    status: {
      borderWidth: 1,
      borderRadius: 6,
      paddingHorizontal: 6,
      paddingVertical: 1,
      fontSize: 11,
      fontWeight: "600",
    },
    chip: {
      color: theme.colors.foregroundMuted,
      backgroundColor: theme.colors.surface2,
      borderRadius: 6,
      paddingHorizontal: 6,
      paddingVertical: 2,
      fontSize: 11,
    },
    meta: {
      color: theme.colors.foregroundMuted,
      fontSize: 12,
    },
    cost: {
      color: theme.colors.foregroundMuted,
      fontSize: 12,
    },
    stale: {
      color: theme.colors.statusWarning,
      fontSize: 12,
      fontWeight: "600",
    },
  });
}
