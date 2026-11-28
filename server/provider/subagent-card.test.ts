import { describe, expect, it } from "vitest";

import { SUBAGENT_TITLE_MAX } from "../../shared/subagent-card.js";
import type { TaskRecord } from "./task-watch.js";
import { SUBAGENT_STALE_AFTER_MS, subagentCardId, subagentCards, toSubagentCard } from "./subagent-card.js";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");

type Overrides = { [K in keyof TaskRecord]?: TaskRecord[K] | undefined };

function record(overrides: Overrides = {}): TaskRecord {
  const base: TaskRecord = {
    task_id: "st_abc123",
    status: "completed",
    parent_session_id: "session-1",
    name: "st_abc123",
    task_summary: "Check the release notes",
    description: "Release notes check",
    category: "quick",
    model: "eyeball/deepseek-v4.1-flash",
    started_at: "2026-11-28T11:00:00.000Z",
    terminal_at: "2026-11-28T11:10:00.000Z",
    updated_at: "2026-11-28T11:10:00.000Z",
    requested_model: { display: "eyeball/deepseek-v4.1-flash" },
    resolved_model: { display: "eyeball/deepseek-v4.1-flash" },
    run_stats: { turns: 3, tool_calls: 12, input_tokens: 1200, output_tokens: 3400, cost_usd: 0.0421 },
  };
  return { ...base, ...overrides } as TaskRecord;
}

describe("toSubagentCard", () => {
  it("maps a full record onto every card field", () => {
    const card = toSubagentCard(record(), NOW);

    expect(card).toMatchObject({
      taskId: "st_abc123",
      title: "Check the release notes",
      status: "completed",
      category: "quick",
      model: "eyeball/deepseek-v4.1-flash",
      fallback: false,
      requestedModel: "eyeball/deepseek-v4.1-flash",
      resolvedModel: "eyeball/deepseek-v4.1-flash",
      turns: 3,
      toolCalls: 12,
      tokens: { input: 1200, output: 3400 },
      costUsd: 0.0421,
      startedAt: "2026-11-28T11:00:00.000Z",
      terminalAt: "2026-11-28T11:10:00.000Z",
      stale: false,
    });
  });

  it("falls back from summary to description to name to the task id", () => {
    expect(toSubagentCard(record({ task_summary: undefined }), NOW)?.title).toBe("Release notes check");
    expect(toSubagentCard(record({ task_summary: "  ", description: undefined }), NOW)?.title).toBe("st_abc123");
    expect(toSubagentCard(record({ task_summary: undefined, description: undefined }), NOW)?.title).toBe(
      "st_abc123",
    );
  });

  it("caps a long title instead of handing the renderer a whole prompt", () => {
    const card = toSubagentCard(record({ task_summary: "x".repeat(500) }), NOW);

    expect(card?.title).toHaveLength(SUBAGENT_TITLE_MAX);
  });

  it("leaves absent cost, tokens, counts and category null", () => {
    const card = toSubagentCard(
      record({ category: undefined, run_stats: undefined, terminal_at: undefined }),
      NOW,
    );

    expect(card).toMatchObject({
      category: null,
      turns: null,
      toolCalls: null,
      tokens: null,
      costUsd: null,
      terminalAt: null,
      stale: false,
    });
  });

  it("does not invent a token count when only one half was reported", () => {
    const card = toSubagentCard(record({ run_stats: { input_tokens: 10, cost_usd: 0.5 } }), NOW);

    expect(card?.tokens).toBeNull();
    expect(card?.turns).toBeNull();
    expect(card?.costUsd).toBe(0.5);
  });

  it("marks a fallback when the resolved model differs from the request", () => {
    const card = toSubagentCard(
      record({
        requested_model: { display: "openai/gpt-6-luna" },
        resolved_model: { display: "Qwen 3.8 Flash" },
      }),
      NOW,
    );

    expect(card?.model).toBe("Qwen 3.8 Flash");
    expect(card?.fallback).toBe(true);
  });

  it("does not call a served request a fallback just because alternates were listed", () => {
    const card = toSubagentCard(
      record({ fallback_models: [{ display: "openai/gpt-6-luna" }] }),
      NOW,
    );

    expect(card?.requestedModel).toBe("eyeball/deepseek-v4.1-flash");
    expect(card?.resolvedModel).toBe("eyeball/deepseek-v4.1-flash");
    expect(card?.fallback).toBe(false);
  });

  it("does not call the same provider/model a fallback when only the display label differs", () => {
    const card = toSubagentCard(
      record({
        requested_model: {
          provider: "eyeball",
          model_id: "deepseek-v4.1-flash",
          display: "eyeball/deepseek-v4.1-flash",
        },
        resolved_model: {
          provider: "eyeball",
          model_id: "deepseek-v4.1-flash",
          display: "DeepSeek V4.1 Flash",
        },
      }),
      NOW,
    );

    expect(card?.fallback).toBe(false);
    expect(card?.model).toBe("eyeball/deepseek-v4.1-flash");
    expect(card?.requestedModel).toBe("eyeball/deepseek-v4.1-flash");
    expect(card?.resolvedModel).toBe("eyeball/deepseek-v4.1-flash");
  });

  it("marks a fallback and shows the resolved identity when the model ids differ", () => {
    const card = toSubagentCard(
      record({
        requested_model: { provider: "openai", model_id: "gpt-6-luna", display: "openai/gpt-6-luna" },
        resolved_model: { provider: "eyeball", model_id: "qwen3.8-flash", display: "Qwen 3.8 Flash" },
      }),
      NOW,
    );

    expect(card?.fallback).toBe(true);
    expect(card?.model).toBe("eyeball/qwen3.8-flash");
    expect(card?.requestedModel).toBe("openai/gpt-6-luna");
  });

  it("uses the display as the identity when a reference has no provider/model id", () => {
    const card = toSubagentCard(
      record({
        requested_model: { display: "openai/gpt-6-luna" },
        resolved_model: { display: "Qwen 3.8 Flash" },
      }),
      NOW,
    );

    expect(card?.fallback).toBe(true);
    expect(card?.model).toBe("Qwen 3.8 Flash");
  });

  it("uses the plain model field when no resolved display exists", () => {
    const card = toSubagentCard(record({ resolved_model: undefined }), NOW);

    expect(card?.model).toBe("eyeball/deepseek-v4.1-flash");
    expect(card?.resolvedModel).toBeNull();
  });

  it("treats a running record with no host pid as stale", () => {
    const card = toSubagentCard(
      record({ status: "running", host_pid: null, terminal_at: undefined, updated_at: "2026-11-28T11:59:00.000Z" }),
      NOW,
    );

    expect(card?.stale).toBe(true);
  });

  it("treats a running record held by a fresh host as live", () => {
    const card = toSubagentCard(
      record({ status: "running", host_pid: 4242, terminal_at: undefined, updated_at: "2026-11-28T11:59:30.000Z" }),
      NOW,
    );

    expect(card?.stale).toBe(false);
  });

  it("treats a running record whose heartbeat outlived the threshold as stale", () => {
    const quiet = new Date(NOW - SUBAGENT_STALE_AFTER_MS - 1000).toISOString();
    const card = toSubagentCard(
      record({ status: "running", host_pid: 4242, terminal_at: undefined, updated_at: quiet }),
      NOW,
    );

    expect(card?.stale).toBe(true);
  });

  it("never marks a terminal record stale for an old timestamp", () => {
    const card = toSubagentCard(record({ status: "completed", host_pid: null }), NOW);

    expect(card?.stale).toBe(false);
  });
});

describe("subagentCards", () => {
  it("pairs each record with a stable subagent id", () => {
    const cards = subagentCards([record({ task_id: "st_a" }), record({ task_id: "st_b" })], NOW);

    expect(cards.map(({ id }) => id)).toEqual(["subagent-st_a", "subagent-st_b"]);
    expect(subagentCardId("st_a")).toBe("subagent-st_a");
  });

  it("skips a record that cannot name its parent session", () => {
    const cards = subagentCards(
      [record({ task_id: "st_a", parent_session_id: undefined }), record({ task_id: "st_b" })],
      NOW,
    );

    expect(cards.map(({ card }) => card.taskId)).toEqual(["st_b"]);
  });
});
