import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import {
  isTerminalTask,
  readTaskRecords,
  taskChildEvents,
  taskSummaryLine,
  type TaskRecord,
  type TaskState,
} from "./task-watch.js";

/**
 * A `task()` run left nothing on screen but a flat tool-call row. These pin the
 * two halves of the fix: which records belong to this session, and what a
 * record says the first time it is seen versus every pass after it.
 */

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function record(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    task_id: "st_abc123",
    status: "running",
    parent_session_id: "omo-session-1",
    task_summary: "Check the release notes",
    description: "Release notes check",
    category: "quick",
    model: "commandcode/z-ai/glm-5.3-flash",
    ...overrides,
  };
}

const context = { parentSessionId: "paseo-session-1", cwd: "/project" };

it("opens a child session the first time a task is seen", () => {
  const { events, state } = taskChildEvents({ ...context, record: record(), previous: undefined });

  expect(events.map((event) => event.type)).toEqual(["session.opened", "timeline.item", "session.turn"]);
  const opened = events[0] as Extract<(typeof events)[number], { type: "session.opened" }>;
  expect(opened).toMatchObject({
    sessionId: "st_abc123",
    parentSessionId: "paseo-session-1",
    cwd: "/project",
    title: "Release notes check",
  });
  expect(opened.description).toBe("Check the release notes (quick · commandcode/z-ai/glm-5.3-flash)");
  expect(state).toEqual({ status: "running", opened: true, closed: false });
});

it("says nothing on a pass where the task did not move", () => {
  const previous: TaskState = { status: "running", opened: true, closed: false };
  const { events, state } = taskChildEvents({ ...context, record: record(), previous });

  expect(events).toEqual([]);
  expect(state).toEqual(previous);
});

it("closes the child when the task reaches a terminal status", () => {
  const previous: TaskState = { status: "running", opened: true, closed: false };
  const { events, state } = taskChildEvents({
    ...context,
    record: record({ status: "completed", terminal_at: "2026-09-18T13:52:08.949Z" }),
    previous,
  });

  expect(events.map((event) => event.type)).toEqual(["timeline.item", "session.turn", "session.closed"]);
  expect(events[1]).toMatchObject({ state: "completed" });
  expect(state.closed).toBe(true);
});

it("reports a failed task as a failed turn", () => {
  const previous: TaskState = { status: "running", opened: true, closed: false };
  const { events } = taskChildEvents({
    ...context,
    record: record({ status: "error", terminal_at: "2026-09-18T13:52:08.949Z" }),
    previous,
  });

  expect(events[1]).toMatchObject({ type: "session.turn", state: "failed" });
});

it("still opens a task that was already finished when it was first seen", () => {
  const { events, state } = taskChildEvents({
    ...context,
    record: record({ status: "completed", terminal_at: "2026-09-18T13:52:08.949Z" }),
    previous: undefined,
  });

  // The row is how the run is reachable at all, so a run that finished while
  // nobody was watching still opens before it closes.
  expect(events.map((event) => event.type)).toEqual([
    "session.opened",
    "timeline.item",
    "session.turn",
    "timeline.item",
    "session.turn",
    "session.closed",
  ]);
  expect(state).toEqual({ status: "completed", opened: true, closed: true });
});

it("says nothing more once the child is closed", () => {
  const previous: TaskState = { status: "completed", opened: true, closed: true };
  const { events } = taskChildEvents({
    ...context,
    record: record({ status: "completed" }),
    previous,
  });

  expect(events).toEqual([]);
});

it("treats a record with no terminal marker and a running status as live", () => {
  expect(isTerminalTask(record())).toBe(false);
  expect(isTerminalTask(record({ status: "cancelled" }))).toBe(true);
  expect(isTerminalTask(record({ status: "running", terminal_at: "2026-09-18T13:52:08.949Z" }))).toBe(true);
});

it("names a task with no summary by its id", () => {
  expect(
    taskSummaryLine({ task_id: "st_bare" } as TaskRecord),
  ).toBe("st_bare");
});

it("reads only the records this session spawned", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-task-watch-"));
  roots.push(root);
  const dir = join(root, ".omo", "senpi-task", "tasks");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "st_mine.json"), JSON.stringify(record({ task_id: "st_mine" })));
  await writeFile(
    join(dir, "st_other.json"),
    JSON.stringify(record({ task_id: "st_other", parent_session_id: "another-session" })),
  );
  await writeFile(join(dir, "st_broken.json"), "{ not json");
  await writeFile(join(dir, "notes.txt"), "ignored");

  const records = await readTaskRecords(root, "omo-session-1", agentEnv(root));

  expect(records.map((entry) => entry.task_id)).toEqual(["st_mine"]);
});

it("recovers a torn task record on the next pass without emitting a child", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-task-watch-"));
  roots.push(root);
  const dir = join(root, ".omo", "senpi-task", "tasks");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "st_torn.json");

  // Pass 1: the record is half written, so it is skipped, not fatal.
  await writeFile(path, '{"task_id":"st_torn","status":"run');
  const torn = await readTaskRecords(root, "omo-session-1", agentEnv(root));
  expect(torn).toEqual([]);
  expect(torn.flatMap((entry) => taskChildEvents({ ...context, record: entry, previous: undefined }).events)).toEqual(
    [],
  );

  // Pass 2: the writer finished; the same task is read once and opens a child.
  await writeFile(
    path,
    JSON.stringify(record({ task_id: "st_torn", status: "running", parent_session_id: "omo-session-1" })),
  );
  const recovered = await readTaskRecords(root, "omo-session-1", agentEnv(root));
  expect(recovered.map((entry) => entry.task_id)).toEqual(["st_torn"]);
  const first = recovered[0];
  if (first === undefined) throw new Error("expected the completed record to be read");
  const { events } = taskChildEvents({ ...context, record: first, previous: undefined });
  expect(events[0]).toMatchObject({ type: "session.opened", sessionId: "st_torn", parentSessionId: "paseo-session-1" });
});

it("treats a project with no task directory as having no children", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-task-watch-"));
  roots.push(root);

  expect(await readTaskRecords(root, "omo-session-1", agentEnv(root))).toEqual([]);
});

/**
 * A task-state tree the way OmO 5.x writes it: under the agent directory, one
 * opaque directory per project, rather than in the checkout.
 */
async function projectTree(root: string, name: string, records: TaskRecord[]): Promise<void> {
  const dir = join(root, "agent", "projects", name, "senpi-task", "tasks");
  await mkdir(dir, { recursive: true });
  for (const entry of records) {
    await writeFile(join(dir, `${entry.task_id}.json`), JSON.stringify(entry));
  }
}

function agentEnv(root: string): NodeJS.ProcessEnv {
  return { OMO_CODING_AGENT_DIR: join(root, "agent") };
}

it("reads a task OmO wrote to a dot-prefixed project tree outside the checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-task-watch-"));
  roots.push(root);
  await projectTree(root, ".omo-16e434b18d8b", [record({ task_id: "st_dotted" })]);

  const records = await readTaskRecords(join(root, "project"), "omo-session-1", agentEnv(root));

  expect(records.map((entry) => entry.task_id)).toEqual(["st_dotted"]);
});

it("merges the records of two project trees for one session", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-task-watch-"));
  roots.push(root);
  await projectTree(root, "3f1c9a", [record({ task_id: "st_first" })]);
  await projectTree(root, ".omo-16e434b18d8b", [record({ task_id: "st_second" })]);
  await projectTree(root, "3f1c9a", [record({ task_id: "st_theirs", parent_session_id: "another-session" })]);

  const records = await readTaskRecords(join(root, "project"), "omo-session-1", agentEnv(root));

  expect(records.map((entry) => entry.task_id).sort()).toEqual(["st_first", "st_second"]);
});

it("reads a task written to two trees once, from the workspace tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-task-watch-"));
  roots.push(root);
  const dir = join(root, ".omo", "senpi-task", "tasks");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "st_twice.json"), JSON.stringify(record({ task_id: "st_twice", status: "running" })));
  await projectTree(root, "3f1c9a", [record({ task_id: "st_twice", status: "completed" })]);

  const records = await readTaskRecords(root, "omo-session-1", agentEnv(root));

  expect(records).toEqual([record({ task_id: "st_twice", status: "running" })]);
});
