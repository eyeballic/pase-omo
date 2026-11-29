import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";

import {
  applyOmoUpdateRpc,
  omoUpdateStatusRpc,
  OMO_CHANNEL,
  OMO_PACKAGE,
  type ApplyOmoUpdateInput,
  type ApplyOmoUpdatePayload,
  type OmoUpdateJob,
  type OmoUpdateStatusPayload,
} from "../../shared/update.js";
import { fromPathNamed, resolveOmoLaunch } from "./omo-cli.js";
import { omoSessionRegistry, type OmoSessionRegistry } from "./session-registry.js";

const REGISTRY_URL = `https://registry.npmjs.org/${OMO_PACKAGE}`;
const REGISTRY_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Where the launched CLI's own package manifest lives.
 *
 * The launch is `<runtime> <entry>` for a script install and a bare executable
 * otherwise, so the search starts at the entry when there is one and walks up
 * until a manifest names the package. A launcher shim on PATH has no manifest
 * above it, which is why the Bun global install is tried as well.
 */
function manifestCandidates(): string[] {
  const candidates: string[] = [];
  try {
    const launch = resolveOmoLaunch();
    let directory = dirname(launch.base[0] ?? launch.command);
    for (let depth = 0; depth < 5; depth += 1) {
      candidates.push(join(directory, "package.json"));
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  } catch {
    // An unresolvable CLI is reported by the caller through the version being null.
  }
  candidates.push(join(homedir(), ".bun", "install", "global", "node_modules", OMO_PACKAGE, "package.json"));
  return candidates;
}

/** Version of the OmO the daemon would launch, or null when no manifest names it. */
export async function installedOmoVersion(): Promise<string | null> {
  for (const candidate of manifestCandidates()) {
    try {
      const manifest = JSON.parse(await readFile(candidate, "utf8")) as { name?: unknown; version?: unknown };
      if (manifest.name !== OMO_PACKAGE || typeof manifest.version !== "string") continue;
      return manifest.version;
    } catch {
      continue;
    }
  }
  return null;
}

/** Newest version on OmO's release channel. Throws when the registry is unreachable. */
export async function availableOmoVersion(): Promise<string> {
  const response = await fetch(REGISTRY_URL, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`npm registry answered ${response.status}`);
  const payload = (await response.json()) as { "dist-tags"?: Record<string, unknown> };
  const version = payload["dist-tags"]?.[OMO_CHANNEL];
  if (typeof version !== "string") throw new Error(`npm registry has no ${OMO_CHANNEL} tag for ${OMO_PACKAGE}`);
  return version;
}

/**
 * The global install command for this machine.
 *
 * Bun is preferred because that is how OmO installs itself here (its own
 * not-found message says `bun add -g omo-ai@beta`); npm is the fallback for a
 * machine without Bun.
 */
export function installCommand(): { command: string; args: string[] } {
  const bunHome = join(homedir(), ".bun", "bin", process.platform === "win32" ? "bun.exe" : "bun");
  const bun = existsSync(bunHome) ? bunHome : fromPathNamed("bun");
  if (bun) return { command: bun, args: ["add", "-g", `${OMO_PACKAGE}@${OMO_CHANNEL}`] };
  const npm = fromPathNamed("npm");
  if (npm) return { command: npm, args: ["install", "-g", `${OMO_PACKAGE}@${OMO_CHANNEL}`] };
  throw new Error("No bun or npm on PATH to install OmO with");
}

export function installCommandLine(): string {
  try {
    const { command, args } = installCommand();
    return [command, ...args].join(" ");
  } catch (error) {
    return describe(error);
  }
}

/** Runs the install, rejecting with the child's own output when it fails. */
async function runInstall(): Promise<void> {
  const { command, args } = installCommand();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk: Buffer): void => {
      output = (output + chunk.toString("utf8")).slice(-4096);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => child.kill(), INSTALL_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`${command} failed to start: ${error.message}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${[command, ...args].join(" ")} exited with code ${code ?? "null"}: ${output.trim()}`));
    });
  });
}

/**
 * The newest apply run. Module state on purpose: the button that starts a job
 * and the status calls that follow it are separate RPCs, and the daemon holds
 * one plugin instance for all of them.
 */
let currentJob: OmoUpdateJob | null = null;
let runningJob: Promise<void> | null = null;

/** The job a caller can see, or null before the first one. */
export function omoUpdateJob(): OmoUpdateJob | null {
  return currentJob === null ? null : { ...currentJob, failures: [...currentJob.failures] };
}

/** Settles when the running job finishes; immediate when nothing is running. */
export async function awaitOmoUpdateJob(): Promise<void> {
  await runningJob;
}

/** Test seam: forgets the last job so one test cannot see another's result. */
export function resetOmoUpdateJob(): void {
  currentJob = null;
  runningJob = null;
}

const ACTIVE_PHASES: ReadonlySet<OmoUpdateJob["phase"]> = new Set([
  "suspending",
  "installing",
  "resuming",
]);

export function isOmoUpdateJobRunning(job: OmoUpdateJob | null): boolean {
  return job !== null && ACTIVE_PHASES.has(job.phase);
}

/**
 * Statuses that mean the agent has a live process right now. The protocol's
 * agent status enum is `error | initializing | idle | running | closed`, so
 * `initializing` is the starting state and there is no separate `starting`.
 * `idle` is deliberately absent: an idle agent holds no turn, which is exactly
 * the state the update asks for.
 */
const LIVE_AGENT_STATUSES: ReadonlySet<string> = new Set(["running", "initializing"]);

/**
 * How many entries of an `agents.list()` payload are live.
 *
 * The typed answer is `{ entries: [{ agent }] }`, but the entry shape has
 * varied by daemon version the same way `workspaces.list()` has, so accept an
 * array or an `{ agents }` alias and unwrap `{ agent }` once, here.
 */
export function runningAgentCount(payload: unknown): number {
  const record = (payload ?? {}) as { entries?: readonly unknown[]; agents?: readonly unknown[] };
  const items: readonly unknown[] = Array.isArray(payload) ? payload : (record.entries ?? record.agents ?? []);
  let count = 0;
  for (const item of items) {
    const candidate = (item as { agent?: unknown })?.agent ?? item;
    const status = (candidate as { status?: unknown } | null)?.status;
    if (typeof status === "string" && LIVE_AGENT_STATUSES.has(status)) count += 1;
  }
  return count;
}

/**
 * Live agents across every provider, asked of the daemon through the handler
 * context.
 *
 * A missing `paseo` (a test, or a host that passes none) and a failed listing
 * both answer 0, which is today's behaviour: the gate exists to protect agents,
 * not to make an update impossible when the listing cannot be read.
 */
export async function countRunningAgents(context: unknown): Promise<number> {
  const agents = (context as { paseo?: { agents?: { list?: () => Promise<unknown> } } } | null)?.paseo
    ?.agents;
  const list = agents?.list;
  if (agents === undefined || typeof list !== "function") return 0;
  try {
    return runningAgentCount(await list.call(agents));
  } catch {
    return 0;
  }
}

/** What a blocked install tells the user; the button renders it verbatim. */
export function blockedInstallReason(runningAgents: number): string {
  const agents = `${runningAgents}개`;
  return `설치를 시작하지 않았습니다 — 실행 중인 에이전트가 ${agents} 있습니다. 모두 유휴 상태가 된 뒤 다시 시도하세요.`;
}

export async function omoUpdateStatus(
  _input: Record<string, never>,
  context: unknown,
  registry: OmoSessionRegistry = omoSessionRegistry,
): Promise<OmoUpdateStatusPayload> {
  const installedVersion = await installedOmoVersion();
  let availableVersion: string | null = null;
  let error: string | null = null;
  try {
    availableVersion = await availableOmoVersion();
  } catch (failure) {
    error = describe(failure);
  }
  return {
    installedVersion,
    availableVersion,
    updateAvailable:
      installedVersion !== null && availableVersion !== null && installedVersion !== availableVersion,
    liveSessions: registry.list().length,
    runningAgents: await countRunningAgents(context),
    installCommand: installCommandLine(),
    error,
    job: omoUpdateJob(),
  };
}

/**
 * Stop every OmO session, optionally replace the CLI, then bring the sessions
 * back on the same session files.
 *
 * The order is what makes an update safe: a child still running would keep the
 * old code loaded and race the installer over the files it replaces. Resume runs
 * for every suspended session even when the install failed, so a failed update
 * never leaves a session without a process.
 *
 * Installing is gated on every Paseo agent being idle, not just OmO's own: the
 * installer rewrites a global package that any provider's agent may be running
 * from. The gate runs before the first suspension, so a refused install touches
 * nothing, and a restart-only run (`install: false`) is not gated.
 */
export interface ApplyOmoUpdateDeps {
  registry?: OmoSessionRegistry;
  /** Replaces the installed CLI. Injected so the order around it can be tested. */
  runInstall?: () => Promise<void>;
  readVersion?: () => Promise<string | null>;
}

export async function runOmoUpdateJob(
  input: ApplyOmoUpdateInput,
  job: OmoUpdateJob,
  deps: ApplyOmoUpdateDeps = {},
  context: unknown = null,
): Promise<void> {
  const registry = deps.registry ?? omoSessionRegistry;
  const install = deps.runInstall ?? runInstall;
  const readVersion = deps.readVersion ?? installedOmoVersion;
  const sessions = registry.list();
  job.total = sessions.length;

  if (input.install) {
    const runningAgents = await countRunningAgents(context);
    if (runningAgents > 0) {
      job.blockedReason = blockedInstallReason(runningAgents);
      job.phase = "failed";
      job.finishedAt = new Date().toISOString();
      return;
    }
  }

  const suspended = [];
  for (const session of sessions) {
    try {
      await session.suspend();
      suspended.push(session);
      job.suspended += 1;
    } catch (error) {
      job.failures.push(`${session.sessionId}: could not be stopped — ${describe(error)}`);
    }
  }

  if (input.install) {
    job.phase = "installing";
    try {
      await install();
    } catch (error) {
      job.installError = describe(error);
    }
  }

  job.phase = "resuming";
  for (const session of suspended) {
    try {
      await session.resume();
      job.resumed += 1;
    } catch (error) {
      job.failures.push(`${session.sessionId}: could not be resumed — ${describe(error)}`);
    }
  }

  try {
    job.version = await readVersion();
  } catch {
    job.version = null;
  }
  job.phase = job.installError !== null || job.failures.length > 0 ? "failed" : "done";
  job.finishedAt = new Date().toISOString();
}

/**
 * Starts the job and returns at once.
 *
 * Waiting here is what produced `Plugin RPC timed out` on a working update: the
 * daemon gives a plugin handler 30 seconds, and a global install alone can take
 * longer than that. The button starts the work and watches `update.status`.
 */
export async function applyOmoUpdate(
  input: ApplyOmoUpdateInput,
  context: unknown,
  deps: ApplyOmoUpdateDeps = {},
): Promise<ApplyOmoUpdatePayload> {
  if (isOmoUpdateJobRunning(currentJob) && currentJob !== null) {
    return { started: false, alreadyRunning: true, job: omoUpdateJob() as OmoUpdateJob };
  }

  const job: OmoUpdateJob = {
    phase: "suspending",
    install: input.install,
    total: 0,
    suspended: 0,
    resumed: 0,
    failures: [],
    installError: null,
    version: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  currentJob = job;
  runningJob = runOmoUpdateJob(input, job, deps, context).catch((error: unknown) => {
    // A throw here is a defect rather than a session failure, but the button
    // still has to stop saying "working".
    job.failures.push(`update job failed — ${describe(error)}`);
    job.phase = "failed";
    job.finishedAt = new Date().toISOString();
  });

  return { started: true, alreadyRunning: false, job: omoUpdateJob() as OmoUpdateJob };
}

/** Entry-point wiring: registers both update RPC contracts. */
export function registerUpdateHandlers(plugin: Pick<PluginServerContext, "handle">): PluginCleanup {
  plugin.handle(omoUpdateStatusRpc, omoUpdateStatus);
  plugin.handle(applyOmoUpdateRpc, applyOmoUpdate);
  return () => {};
}
