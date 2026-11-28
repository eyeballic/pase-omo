import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";

import { getDagSnapshot, listDagSessions, locateDagDestination } from "./dag-store.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface Machine {
  cwd: string;
  agent: string;
  sessions: string;
  env: NodeJS.ProcessEnv;
  workspace: string;
}

/**
 * A machine with one workspace and an OmO agent directory that holds the
 * project trees OmO 5.x writes task state into.
 */
async function machine(): Promise<Machine> {
  const root = await mkdtemp(join(tmpdir(), "omo-dag-store-"));
  roots.push(root);
  const agent = join(root, "agent");
  const cwd = join(root, "project");
  const env = { OMO_CODING_AGENT_DIR: agent } as NodeJS.ProcessEnv;
  return { cwd, agent, sessions: join(root, "sessions"), env, workspace: resolve(join(cwd, ".omo", "senpi-task")) };
}

async function session(machine: Machine, id: string, cwd = machine.cwd): Promise<void> {
  await mkdir(machine.sessions, { recursive: true });
  const header = { type: "session", id, cwd, timestamp: "2026-11-01T00:00:00.000Z" };
  await writeFile(join(machine.sessions, `${id}.jsonl`), `${JSON.stringify(header)}\n`);
}

/** One OmO project tree, named as OmO names them. */
function project(machine: Machine, name: string): string {
  return join(machine.agent, "projects", name, "senpi-task");
}

async function write(directory: string, relative: string, id: string, value: unknown): Promise<void> {
  await mkdir(join(directory, relative), { recursive: true });
  await writeFile(join(directory, relative, `${id}.json`), JSON.stringify(value));
}

function task(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_id: id,
    parent_session_id: "session-1",
    status: "running",
    description: `Task ${id}`,
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:01:00.000Z",
    ...overrides,
  };
}

function run(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId: id,
    parentSessionId: "session-1",
    status: "running",
    name: `Run ${id}`,
    nodes: [{ id: "a", label: "A", state: "completed" }],
    edges: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:01:00.000Z",
    ...overrides,
  };
}

const snapshot = (machine: Machine, sessionId = "session-1", extra: Record<string, unknown> = {}) =>
  getDagSnapshot({ cwd: machine.cwd, sessionsDir: machine.sessions, env: machine.env, sessionId, ...extra });

/**
 * OmO keeps the task state outside the checkout, so the graph for a workspace is
 * spread over its own tree and one directory per OmO project.
 */
test("merges the workspace tree and the OmO project trees for one session", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(fixture.workspace, "tasks", "st_workspace", task("st_workspace"));
  await write(project(fixture, "3f1c9a"), "tasks", "st_project", task("st_project"));
  await write(project(fixture, "3f1c9a"), "dag/runs", "run_project", run("run_project"));

  const result = await snapshot(fixture);

  expect(result.tasks.map((entry) => entry.id).sort()).toEqual(["st_project", "st_workspace"]);
  expect(result.runs.map((entry) => entry.id)).toEqual(["run_project"]);
});

test("includes a dot-prefixed project directory", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(project(fixture, ".omo-16e434b18d8b"), "tasks", "st_dotted", task("st_dotted"));

  const result = await snapshot(fixture);

  expect(result.tasks.map((entry) => entry.id)).toEqual(["st_dotted"]);
});

test("a task written to two trees resolves once, from the workspace tree", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(fixture.workspace, "tasks", "st_twice", task("st_twice", { description: "workspace copy" }));
  await write(
    project(fixture, "3f1c9a"),
    "tasks",
    "st_twice",
    task("st_twice", { description: "project copy", status: "completed" }),
  );

  const result = await snapshot(fixture);

  expect(result.tasks).toHaveLength(1);
  expect(result.tasks[0]).toMatchObject({ id: "st_twice", description: "workspace copy", status: "running" });
});

test("a run written to two trees resolves once, from the workspace tree", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(fixture.workspace, "dag/runs", "run_twice", run("run_twice", { name: "workspace copy" }));
  await write(project(fixture, "3f1c9a"), "dag/runs", "run_twice", run("run_twice", { name: "project copy" }));

  const result = await snapshot(fixture);

  expect(result.runs).toHaveLength(1);
  expect(result.runs[0]).toMatchObject({ id: "run_twice", name: "workspace copy" });
});

test("another workspace's records never enter this workspace's graph", async () => {
  const fixture = await machine();
  const other = join(fixture.cwd, "..", "other-project");
  await session(fixture, "session-1");
  await session(fixture, "session-2", other);
  await write(project(fixture, "3f1c9a"), "tasks", "st_mine", task("st_mine"));
  await write(project(fixture, "3f1c9a"), "tasks", "st_theirs", task("st_theirs", { parent_session_id: "session-2" }));
  await write(project(fixture, "3f1c9a"), "dag/runs", "run_theirs", run("run_theirs", { parentSessionId: "session-2" }));

  const sessions = await listDagSessions({ cwd: fixture.cwd, sessionsDir: fixture.sessions, env: fixture.env });
  const mine = await snapshot(fixture);

  expect(sessions.map((entry) => entry.id)).toEqual(["session-1"]);
  expect(sessions[0]).toMatchObject({ taskCount: 1, runCount: 0 });
  expect(mine.tasks.map((entry) => entry.id)).toEqual(["st_mine"]);
  expect(mine.runs).toEqual([]);
  await expect(snapshot(fixture, "session-2")).rejects.toMatchObject({ code: "PASEO_SESSION_NOT_FOUND" });
});

test("an override reads only the directory it names", async () => {
  const fixture = await machine();
  const override = join(fixture.cwd, "..", "override");
  await session(fixture, "session-1");
  await write(fixture.workspace, "tasks", "st_workspace", task("st_workspace"));
  await write(project(fixture, "3f1c9a"), "tasks", "st_project", task("st_project"));
  await write(override, "tasks", "st_override", task("st_override"));

  const result = await getDagSnapshot({
    cwd: fixture.cwd,
    sessionsDir: fixture.sessions,
    sessionId: "session-1",
    env: { ...fixture.env, PASEO_OMO_TASK_STATE_DIR: override },
  });

  expect(result.tasks.map((entry) => entry.id)).toEqual(["st_override"]);
});

test("missing and malformed project directories are benign", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(fixture.workspace, "tasks", "st_workspace", task("st_workspace"));
  await mkdir(join(fixture.agent, "projects", "no-task-state"), { recursive: true });
  await writeFile(join(fixture.agent, "projects", "not-a-project"), "not a directory");

  const result = await snapshot(fixture);

  expect(result.tasks.map((entry) => entry.id)).toEqual(["st_workspace"]);
});

test("a machine with no OmO agent projects directory still reads the workspace tree", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(fixture.workspace, "tasks", "st_workspace", task("st_workspace"));
  await write(fixture.workspace, "dag/runs", "run_workspace", run("run_workspace"));

  const result = await snapshot(fixture);

  expect(result.sessionId).toBe("session-1");
  expect(result.tasks.map((entry) => entry.id)).toEqual(["st_workspace"]);
  expect(result.runs.map((entry) => entry.id)).toEqual(["run_workspace"]);
});

test("a corrupt record that belongs to this session is still reported", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(project(fixture, "3f1c9a"), "tasks", "st_broken", { task_id: "not a task id", parent_session_id: "session-1" });

  await expect(snapshot(fixture)).rejects.toMatchObject({ code: "PASEO_INVALID_RECORD" });
});

test("a good workspace copy shadows a corrupt project copy", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(fixture.workspace, "dag/runs", "run_shadow", run("run_shadow", { name: "workspace good" }));
  await write(project(fixture, "3f1c9a"), "dag/runs", "run_shadow", run("run_shadow", { nodes: "not a list" }));
  await write(project(fixture, "3f1c9a"), "tasks", "st_project", task("st_project"));

  const result = await snapshot(fixture);

  expect(result.tasks.map((entry) => entry.id)).toEqual(["st_project"]);
  expect(result.runs.map((entry) => entry.id)).toEqual(["run_shadow"]);
  expect(result.runs[0]).toMatchObject({ id: "run_shadow", name: "workspace good" });
});

test("a corrupt workspace copy shadows a good project copy and is reported", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(fixture.workspace, "dag/runs", "run_shadow", run("run_shadow", { nodes: "not a list" }));
  await write(project(fixture, "3f1c9a"), "dag/runs", "run_shadow", run("run_shadow", { name: "project good" }));

  await expect(snapshot(fixture)).rejects.toMatchObject({ code: "PASEO_INVALID_RECORD" });
});

test("an unreadable project tree is skipped, not fatal", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  await write(fixture.workspace, "tasks", "st_workspace", task("st_workspace"));
  await write(fixture.workspace, "dag/runs", "run_workspace", run("run_workspace"));
  await write(project(fixture, "3f1c9a"), "tasks", "st_project", task("st_project"));
  const blocked = project(fixture, "blocked");
  await write(blocked, "tasks", "st_blocked", task("st_blocked"));
  await chmod(blocked, 0o000);
  try {
    const result = await snapshot(fixture);

    expect(result.tasks.map((entry) => entry.id).sort()).toEqual(["st_project", "st_workspace"]);
    expect(result.runs.map((entry) => entry.id)).toEqual(["run_workspace"]);
  } finally {
    await chmod(blocked, 0o755);
  }
});

test("an unreadable workspace tree is still reported", async () => {
  const fixture = await machine();
  await session(fixture, "session-1");
  const tasks = join(fixture.workspace, "tasks");
  await write(fixture.workspace, "tasks", "st_workspace", task("st_workspace"));
  await chmod(tasks, 0o000);
  try {
    await expect(snapshot(fixture)).rejects.toMatchObject({ code: "PASEO_INVALID_RECORD" });
  } finally {
    await chmod(tasks, 0o755);
  }
});

test("a foreign workspace's record in a project tree cannot be located", async () => {
  const fixture = await machine();
  const other = join(fixture.cwd, "..", "other-project");
  await session(fixture, "session-1");
  await session(fixture, "session-2", other);
  await write(project(fixture, "3f1c9a"), "tasks", "st_theirs", task("st_theirs", { parent_session_id: "session-2" }));
  await write(
    project(fixture, "3f1c9a"),
    "dag/runs",
    "run_theirs",
    run("run_theirs", { parentSessionId: "session-2" }),
  );

  const locate = (entry: { taskId?: string; runId?: string }) =>
    locateDagDestination({ cwd: fixture.cwd, sessionsDir: fixture.sessions, env: fixture.env, ...entry });

  expect((await locate({ taskId: "st_theirs" })).destination).toBeNull();
  expect((await locate({ runId: "run_theirs" })).destination).toBeNull();
});

test("a project run that carries only run_id is locatable for its owner", async () => {
  const fixture = await machine();
  const other = join(fixture.cwd, "..", "other-project");
  await session(fixture, "session-1");
  await session(fixture, "session-2", other);
  const checkpoint = (id: string, parentSessionId: string) =>
    run(id, { runId: undefined, run_id: id, parentSessionId });
  await write(project(fixture, "3f1c9a"), "dag/runs", "run_snake", checkpoint("run_snake", "session-1"));
  await write(project(fixture, "3f1c9a"), "dag/runs", "run_foreign", checkpoint("run_foreign", "session-2"));

  const locate = (runId: string) =>
    locateDagDestination({ cwd: fixture.cwd, sessionsDir: fixture.sessions, env: fixture.env, runId });

  expect((await snapshot(fixture)).runs.map((entry) => entry.id)).toEqual(["run_snake"]);
  expect((await locate("run_snake")).destination).toMatchObject({ sessionId: "session-1", runId: "run_snake" });
  expect((await locate("run_foreign")).destination).toBeNull();
});
