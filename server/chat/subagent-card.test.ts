import type { PluginHookAgent, PluginHookContext } from "@getpaseo/plugin/server";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

/**
 * A `task()` child reaches the chat as its own read-only card. These pin the
 * publisher side: one card per record, a re-append only where the drawn state
 * changed, nothing for another session's child, a stale record that says so,
 * and a broken task read that leaves the DAG row path untouched.
 */

const state = vi.hoisted(() => ({
  cwd: "",
  sessionId: "session-current",
  row: null as Record<string, unknown> | null,
  appends: [] as { id: string; kind: string; version: number; data: Record<string, unknown> }[],
}));

vi.mock("../provider/session-source.js", () => ({
  agentSessionSource: {
    session: async () => ({ provider: "omo-native", cwd: state.cwd, sessionId: state.sessionId }),
    dagRows: async () => (state.row === null ? [] : [state.row]),
    appendTimeline: async (
      _agentId: string,
      item: { id: string; kind: string; version: number; data: Record<string, unknown> },
    ) => {
      state.appends.push(item);
    },
  },
}));

import { createPublisher } from "./publisher.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const roots: string[] = [];
let agentRoot = "";

const agent: PluginHookAgent = {
  id: "agent-1",
  workspaceId: "workspace-1",
  parentAgentId: null,
  provider: "omo-native",
  cwd: "/ignored/by/the/mock",
  title: null,
  background: false,
  metadata: {},
};

function context(): PluginHookContext {
  return {
    paseo: { agents: { ref: () => ({ timeline: { append: async () => ({ seq: 0, epoch: "e" }) } }) } },
    signal: new AbortController().signal,
  } as unknown as PluginHookContext;
}

async function saveTask(taskId: string, record: Record<string, unknown>): Promise<void> {
  const file = join(agentRoot, "projects", "proj", "senpi-task", "tasks", `${taskId}.json`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ task_id: taskId, parent_session_id: state.sessionId, ...record }));
}

const runningRecord = (taskId: string): Record<string, unknown> => ({
  task_id: taskId,
  status: "running",
  host_pid: 4242,
  task_summary: `child ${taskId}`,
  updated_at: NOW.toISOString(),
  run_stats: { turns: 2, tool_calls: 4, input_tokens: 100, output_tokens: 200, cost_usd: 0.01 },
});

const completedRecord = (taskId: string): Record<string, unknown> => ({
  task_id: taskId,
  status: "completed",
  task_summary: `child ${taskId}`,
  terminal_at: NOW.toISOString(),
  updated_at: NOW.toISOString(),
  run_stats: { turns: 3, tool_calls: 6, input_tokens: 150, output_tokens: 300, cost_usd: 0.02 },
});

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const root = await mkdtemp(join(tmpdir(), "omo-subagent-publisher-"));
  roots.push(root);
  agentRoot = join(root, "omo-agent");
  state.cwd = join(root, "project");
  state.appends = [];
  state.row = null;
  vi.stubEnv("OMO_CODING_AGENT_DIR", agentRoot);
  vi.stubEnv("PASEO_OMO_TASK_STATE_DIR", "");
  vi.stubEnv("OMO_HERDR_DAG_TASK_STATE_DIR", "");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("two task records become two cards with stable ids", async () => {
  await saveTask("st_a", completedRecord("st_a"));
  await saveTask("st_b", runningRecord("st_b"));
  const publisher = createPublisher();

  await publisher.onTurnStarted(agent, context());

  expect(state.appends.map((item) => item.id).sort()).toEqual(["subagent-st_a", "subagent-st_b"]);
  expect(state.appends.every((item) => item.kind === "omo-subagent-task" && item.version === 1)).toBe(true);
  expect(state.appends.find((item) => item.id === "subagent-st_a")?.data).toMatchObject({
    taskId: "st_a",
    status: "completed",
    turns: 3,
  });
  publisher.dispose();
});

test("a status change re-appends only the card that changed", async () => {
  await saveTask("st_a", runningRecord("st_a"));
  await saveTask("st_b", runningRecord("st_b"));
  const publisher = createPublisher();

  await publisher.onTurnStarted(agent, context());
  expect(state.appends).toHaveLength(2);

  await saveTask("st_a", completedRecord("st_a"));
  await vi.advanceTimersByTimeAsync(2000);
  await publisher.settle();

  expect(state.appends.map((item) => item.id)).toEqual([
    "subagent-st_a",
    "subagent-st_b",
    "subagent-st_a",
  ]);
  expect(state.appends[2]?.data.status).toBe("completed");
  publisher.dispose();
});

test("another session's child never produces a card", async () => {
  await saveTask("st_own", completedRecord("st_own"));
  await saveTask("st_foreign", { ...completedRecord("st_foreign"), parent_session_id: "someone-else" });
  const publisher = createPublisher();

  await publisher.onTurnStarted(agent, context());

  expect(state.appends.map((item) => item.id)).toEqual(["subagent-st_own"]);
  publisher.dispose();
});

test("a stale running record is drawn as stale", async () => {
  await saveTask("st_stale", {
    task_id: "st_stale",
    status: "running",
    host_pid: null,
    updated_at: new Date(NOW.getTime() - 60 * 60 * 1000).toISOString(),
  });
  const publisher = createPublisher();

  await publisher.onTurnStarted(agent, context());

  expect(state.appends).toHaveLength(1);
  expect(state.appends[0]?.data).toMatchObject({ taskId: "st_stale", status: "running", stale: true });
  publisher.dispose();
});

test("a failed task read is logged and leaves the DAG row path working", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  // ENOTDIR: the project scan cannot even list, so readTaskRecords rejects.
  await mkdir(agentRoot, { recursive: true });
  await writeFile(join(agentRoot, "projects"), "not a directory");
  state.row = {
    runId: "run-1",
    name: "eval",
    status: "completed",
    updatedAt: NOW.toISOString(),
    total: 1,
    completed: 1,
    running: 0,
    failed: 0,
    layers: [[{ id: "n1", label: "n1", state: "completed" }]],
    edges: [],
    truncated: false,
  };
  const publisher = createPublisher();

  await publisher.onTurnStarted(agent, context());

  expect(state.appends.map((item) => item.id)).toEqual(["dag-run-1"]);
  expect(errors).toHaveBeenCalledWith("[omo-subagent] publish failed", expect.anything());
  publisher.dispose();
});
