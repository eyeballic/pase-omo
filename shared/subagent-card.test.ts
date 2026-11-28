import { describe, expect, it } from "vitest";

import {
  SUBAGENT_CARD_KIND,
  SUBAGENT_CARD_VERSION,
  SubagentCardSchema,
  subagentCardSignature,
  type SubagentCard,
} from "./subagent-card.js";

function card(overrides: Partial<SubagentCard> = {}): SubagentCard {
  return {
    taskId: "st_abc123",
    title: "Check the release notes",
    status: "running",
    category: "quick",
    model: "eyeball/deepseek-v4.1-flash",
    fallback: false,
    requestedModel: "eyeball/deepseek-v4.1-flash",
    resolvedModel: "eyeball/deepseek-v4.1-flash",
    turns: 3,
    toolCalls: 12,
    tokens: { input: 1200, output: 3400 },
    costUsd: 0.0421,
    startedAt: "2026-11-28T10:00:00.000Z",
    terminalAt: null,
    stale: false,
    ...overrides,
  };
}

describe("subagent card kind", () => {
  it("keeps the published kind and version stable", () => {
    expect(SUBAGENT_CARD_KIND).toBe("omo-subagent-task");
    expect(SUBAGENT_CARD_VERSION).toBe(1);
  });

  it("accepts a card whose cost, tokens and category are absent", () => {
    const parsed = SubagentCardSchema.parse(
      card({ category: null, tokens: null, costUsd: null }),
    );

    expect(parsed.category).toBeNull();
    expect(parsed.tokens).toBeNull();
    expect(parsed.costUsd).toBeNull();
  });

  it("rejects a card that cannot name its task or title", () => {
    expect(() => SubagentCardSchema.parse(card({ taskId: "" }))).toThrow();
    expect(() => SubagentCardSchema.parse(card({ title: "" }))).toThrow();
  });
});

describe("subagentCardSignature", () => {
  it("holds for two readings of the same card", () => {
    expect(subagentCardSignature(card())).toBe(subagentCardSignature(card()));
  });

  it("changes when the status moves", () => {
    expect(subagentCardSignature(card({ status: "completed" }))).not.toBe(subagentCardSignature(card()));
  });

  it("changes when the model or its fallback state moves", () => {
    expect(subagentCardSignature(card({ model: "openai/gpt-6-luna" }))).not.toBe(
      subagentCardSignature(card()),
    );
    expect(subagentCardSignature(card({ fallback: true }))).not.toBe(subagentCardSignature(card()));
  });

  it("changes when the token counts move", () => {
    expect(subagentCardSignature(card({ tokens: { input: 1201, output: 3400 } }))).not.toBe(
      subagentCardSignature(card()),
    );
  });

  it("changes when the stale marker appears, because the card stops claiming to be live", () => {
    expect(subagentCardSignature(card({ stale: true }))).not.toBe(subagentCardSignature(card()));
  });

  it("does not change when only a timestamp the card never draws moves", () => {
    const moved = card({
      startedAt: "2026-11-28T09:59:00.000Z",
      terminalAt: "2026-11-28T10:05:00.000Z",
    });

    expect(subagentCardSignature(moved)).toBe(subagentCardSignature(card()));
  });
});
