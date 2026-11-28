import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { dagRunsDir, projectTaskStateRoots, taskStateDir, taskStateRoots } from "./task-state.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-task-state-"));
  roots.push(root);
  return root;
}

/** One OmO project tree: `<agent>/projects/<name>/senpi-task`. */
async function projectTree(agent: string, name: string): Promise<string> {
  const tree = join(agent, "projects", name, "senpi-task");
  await mkdir(join(tree, "tasks"), { recursive: true });
  return resolve(tree);
}

/**
 * The DAG runs tree has two readers: the snapshot RPCs (server/dag) and the
 * timeline publisher (server/chat). Before the merge only the first honoured
 * PASEO_OMO_TASK_STATE_DIR, so with the override set one reader saw runs the
 * other could not.
 */
test("an override redirects the runs directory for every reader", async () => {
  const root = await scratch();
  const cwd = join(root, "project");
  const override = join(root, "elsewhere");

  expect(taskStateDir(cwd, {})).toBe(resolve(join(cwd, ".omo", "senpi-task")));
  expect(taskStateDir(cwd, { PASEO_OMO_TASK_STATE_DIR: override })).toBe(resolve(override));
  expect(dagRunsDir(cwd, { PASEO_OMO_TASK_STATE_DIR: override })).toBe(resolve(join(override, "dag", "runs")));
});

test("the legacy OMO_HERDR_DAG_TASK_STATE_DIR name still works, but loses to the current one", async () => {
  const root = await scratch();
  const cwd = join(root, "project");

  expect(taskStateDir(cwd, { OMO_HERDR_DAG_TASK_STATE_DIR: join(root, "legacy") })).toBe(resolve(join(root, "legacy")));
  expect(
    taskStateDir(cwd, { PASEO_OMO_TASK_STATE_DIR: join(root, "current"), OMO_HERDR_DAG_TASK_STATE_DIR: join(root, "legacy") }),
  ).toBe(resolve(join(root, "current")));
});

test("an empty override is ignored rather than resolving to the process cwd", async () => {
  const root = await scratch();
  const cwd = join(root, "project");
  expect(taskStateDir(cwd, { PASEO_OMO_TASK_STATE_DIR: "  " })).toBe(resolve(join(cwd, ".omo", "senpi-task")));
});

/**
 * OmO 5.x writes task state under `<agent>/projects/<project>/senpi-task`
 * instead of the checkout, and one project directory is dot-prefixed, so the
 * resolver has to come from readdir rather than a glob.
 */
test("resolves the workspace tree first, then every OmO project tree including dot directories", async () => {
  const root = await scratch();
  const cwd = join(root, "project");
  const agent = join(root, "agent");
  const plain = await projectTree(agent, "3f1c9a");
  const dotted = await projectTree(agent, ".omo-16e434b18d8b");
  await mkdir(join(agent, "projects", "no-task-state"), { recursive: true });
  await writeFile(join(agent, "projects", "not-a-project"), "not a directory");

  expect(await projectTaskStateRoots({ OMO_CODING_AGENT_DIR: agent })).toEqual([dotted, plain]);
  expect(await taskStateRoots(cwd, { OMO_CODING_AGENT_DIR: agent })).toEqual([
    resolve(join(cwd, ".omo", "senpi-task")),
    dotted,
    plain,
  ]);
});

test("a machine with no OmO projects directory still resolves the workspace tree", async () => {
  const root = await scratch();
  const cwd = join(root, "project");
  const agent = join(root, "agent");
  await mkdir(agent, { recursive: true });

  expect(await projectTaskStateRoots({ OMO_CODING_AGENT_DIR: agent })).toEqual([]);
  expect(await taskStateRoots(cwd, { OMO_CODING_AGENT_DIR: agent })).toEqual([
    resolve(join(cwd, ".omo", "senpi-task")),
  ]);
});

test("the workspace tree is listed even before anything has written it", async () => {
  const root = await scratch();
  const cwd = join(root, "never-used");
  await expect(taskStateRoots(cwd, { OMO_CODING_AGENT_DIR: join(root, "agent") })).resolves.toEqual([
    resolve(join(cwd, ".omo", "senpi-task")),
  ]);
});

test("an explicit override is the only root, not a starting point for the project trees", async () => {
  const root = await scratch();
  const cwd = join(root, "project");
  const agent = join(root, "agent");
  const override = join(root, "elsewhere");
  await projectTree(agent, "3f1c9a");

  expect(
    await taskStateRoots(cwd, { OMO_CODING_AGENT_DIR: agent, PASEO_OMO_TASK_STATE_DIR: override }),
  ).toEqual([resolve(override)]);
});
