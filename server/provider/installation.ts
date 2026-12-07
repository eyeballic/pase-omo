import type { ChildProcess } from "node:child_process";

import { execCommand, spawnProcess } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderUpdateContext,
  ProviderUpdateResult,
} from "@getpaseo/plugin/server/provider";

import { type OmoLaunch, resolveOmoLaunch } from "./omo-cli.js";

/** Install instructions for the OmO CLI. Paseo opens it; it never installs. */
export const OMO_INSTALL_URL = "https://omo.dev/docs/install";

/** OmO's own releases are the channel its `omo update` command installs from. */
const RELEASE_URL = "https://api.github.com/repos/code-yeongyu/oh-my-openagent/releases/latest";
const USER_AGENT = "paseo-omo-provider";
const VERSION_TIMEOUT_MS = 5000;
const VERSION_MAX_BUFFER = 8192;
const UPDATED_MESSAGE =
  "OmO is updated. New agents use the new version; running agents keep theirs until restarted.";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The version in a CLI's output: `omo --version` prints
 * `omo 5.1.101 (engine: senpi 2026.12.6; scheme nodef)`.
 */
export function parseOmoVersion(stdout: string): string | null {
  return /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? null;
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

async function readOmoVersion(launch: OmoLaunch, signal?: AbortSignal): Promise<string | null> {
  try {
    const { stdout } = await execCommand(launch.command, [...launch.base, "--version"], {
      timeout: VERSION_TIMEOUT_MS,
      maxBuffer: VERSION_MAX_BUFFER,
      ...(signal ? { signal } : {}),
    });
    return parseOmoVersion(stdout);
  } catch {
    // The CLI exists (the launch resolved) but did not answer: still installed.
    return null;
  }
}

async function latestOmoVersion(signal?: AbortSignal): Promise<string> {
  const response = await fetch(RELEASE_URL, {
    headers: { accept: "application/vnd.github+json", "user-agent": USER_AGENT },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  const payload = (await response.json()) as { tag_name?: unknown };
  if (typeof payload.tag_name !== "string") throw new Error("GitHub release has no tag");
  const version = parseOmoVersion(payload.tag_name.replace(/^v/, ""));
  if (!version) throw new Error(`Unreadable release tag: ${payload.tag_name}`);
  return version;
}

/**
 * Run OmO's own updater (`omo update`), forwarding its output to Paseo.
 * Settles once, on the first outcome the child reports.
 */
export function runOmoUpdate(launch: OmoLaunch, context: ProviderUpdateContext): Promise<ProviderUpdateResult> {
  const commandLine = [launch.command, ...launch.base, "update"].join(" ");
  context.report({ type: "message", text: `Running ${commandLine}\n` });
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: ProviderUpdateResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawnProcess(launch.command, [...launch.base, "update"], {
        stdio: ["ignore", "pipe", "pipe"],
        signal: context.signal,
      });
    } catch (error) {
      settle({ status: "failed", message: describe(error) });
      return;
    }
    child.stdout?.on("data", (chunk: Buffer | string) =>
      context.report({ type: "stdout", text: chunk.toString() }),
    );
    child.stderr?.on("data", (chunk: Buffer | string) =>
      context.report({ type: "stderr", text: chunk.toString() }),
    );
    child.on("error", (error) => settle({ status: "failed", message: describe(error) }));
    child.on("close", (code, signal) => {
      if (code === 0) {
        settle({ status: "succeeded", message: UPDATED_MESSAGE });
      } else if (code === null) {
        settle({ status: "failed", message: `${commandLine} ended with signal ${signal ?? "unknown"}` });
      } else {
        settle({ status: "failed", message: `${commandLine} exited with code ${code}` });
      }
    });
  });
}

/** Overrides for tests and for callers that already resolved the CLI. */
export interface OmoInstallationDeps {
  resolveLaunch?: () => OmoLaunch;
  readVersion?: (launch: OmoLaunch, signal?: AbortSignal) => Promise<string | null>;
  latestVersion?: (signal?: AbortSignal) => Promise<string>;
  runUpdate?: (launch: OmoLaunch, context: ProviderUpdateContext) => Promise<ProviderUpdateResult>;
}

/**
 * Paseo's provider-settings "Installed" section for the OmO CLI: which version
 * it runs, whether a newer release exists, and an Update action that delegates
 * to OmO's own updater.
 */
export function createOmoInstallation(deps: OmoInstallationDeps = {}): ProviderInstallation {
  const resolveLaunch = deps.resolveLaunch ?? resolveOmoLaunch;
  const readVersion = deps.readVersion ?? readOmoVersion;
  const latestVersion = deps.latestVersion ?? latestOmoVersion;
  const runUpdate = deps.runUpdate ?? runOmoUpdate;

  return {
    installUrl: OMO_INSTALL_URL,
    updateUrl: OMO_INSTALL_URL,
    async inspect({ signal }) {
      let launch: OmoLaunch;
      try {
        launch = resolveLaunch();
      } catch {
        return { status: "not_installed" };
      }
      const version = await readVersion(launch, signal);
      return version ? { status: "installed", version } : { status: "installed" };
    },
    async checkForUpdates({ installedVersion, signal }) {
      const installed = installedVersion ? parseOmoVersion(installedVersion) : null;
      if (!installed) return { status: "unknown", message: "Installed OmO version is unknown" };
      let latest: string;
      try {
        latest = await latestVersion(signal);
      } catch (error) {
        return { status: "unknown", message: describe(error) };
      }
      const newest = parseOmoVersion(latest);
      if (!newest) return { status: "unknown", message: `Unreadable release version: ${latest}` };
      return compareVersions(newest, installed) > 0
        ? { status: "available", versions: [newest] }
        : { status: "current" };
    },
    async update(context) {
      let launch: OmoLaunch;
      try {
        launch = resolveLaunch();
      } catch (error) {
        return { status: "failed", message: describe(error) };
      }
      return runUpdate(launch, context);
    },
  };
}
