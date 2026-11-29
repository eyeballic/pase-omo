import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { agentDir } from "./provider/omo-store.js";

/**
 * The OmO task-state tree has two readers inside this plugin: the snapshot RPCs
 * (`server/dag`) and the timeline publisher (`server/chat`). They were separate
 * plugins before the merge and disagreed — the snapshot side honoured
 * `PASEO_OMO_TASK_STATE_DIR` while the publisher hardcoded the workspace path,
 * so with the override set one reader saw runs the other could not. Both now
 * resolve the directory here.
 */

/** An override is only an override when it names something. */
function named(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The directory an override names, when a deployment set one.
 *
 * `PASEO_OMO_TASK_STATE_DIR` wins; `OMO_HERDR_DAG_TASK_STATE_DIR` is the older
 * name kept working for deployments that already set it. An empty or
 * whitespace-only value is ignored rather than resolved, which would otherwise
 * silently redirect the whole store to the process working directory.
 */
export function taskStateOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = named(env.PASEO_OMO_TASK_STATE_DIR) ?? named(env.OMO_HERDR_DAG_TASK_STATE_DIR);
  return override === undefined ? undefined : resolve(override);
}

/** Root of the task-state tree for a workspace. */
export function taskStateDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return taskStateOverride(env) ?? resolve(join(resolve(cwd), ".omo", "senpi-task"));
}

/** Directory holding one JSON file per DAG run. */
export function dagRunsDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(taskStateDir(cwd, env), "dag", "runs");
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Task-state trees OmO keeps outside the checkout.
 *
 * OmO 5.x writes a project's task state under the agent directory instead of
 * `.omo/senpi-task`, and the project directory names are opaque — one of them is
 * even dot-prefixed — so the list comes from `readdir` and every directory that
 * holds a `senpi-task` tree is included. A machine that has never run OmO has no
 * projects directory at all, which is an empty list rather than a failure.
 */
export async function projectTaskStateRoots(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const projects = join(agentDir(env), "projects");
  let names: string[];
  try {
    names = (await readdir(projects)).sort();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
  const roots: string[] = [];
  for (const name of names) {
    const root = join(projects, name, "senpi-task");
    if (await isDirectory(root)) roots.push(resolve(root));
  }
  return roots;
}

/** Same path, and on Windows the same path regardless of case. */
function sameRoot(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Every task-state root that can hold this workspace's records, in precedence
 * order: the workspace's own `.omo/senpi-task` first — even before anything has
 * written it — then the OmO project trees on this machine.
 *
 * An explicit override names exactly one directory, as it always has; it is not
 * a starting point for the project trees.
 */
export async function taskStateRoots(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const override = taskStateOverride(env);
  if (override !== undefined) return [override];
  const roots = [taskStateDir(cwd, env)];
  for (const root of await projectTaskStateRoots(env)) {
    if (!roots.some((known) => sameRoot(known, root))) roots.push(root);
  }
  return roots;
}
