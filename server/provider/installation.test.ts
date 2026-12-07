// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderUpdateReport } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OmoLaunch } from "./omo-cli.js";
import { createOmoInstallation, OMO_INSTALL_URL, parseOmoVersion } from "./installation.js";

const signal = (): AbortSignal => new AbortController().signal;

const LAUNCH: OmoLaunch = { command: "/opt/omo", base: [], origin: "test" };

let workdir: string;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "omo-installation-"));
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

async function stubLaunch(source: string): Promise<OmoLaunch> {
  const script = join(workdir, "stub.mjs");
  await writeFile(script, source, "utf8");
  return { command: process.execPath, base: [script], origin: "test stub" };
}

describe("parseOmoVersion", () => {
  it("reads the version from the real `omo --version` shape", () => {
    expect(parseOmoVersion("omo 5.1.101 (engine: senpi 2026.12.6; scheme nodef)\n")).toBe("5.1.101");
  });

  it("returns null when the output has no version", () => {
    expect(parseOmoVersion("omo: command not found\n")).toBeNull();
  });
});

describe("installation.inspect", () => {
  it("reports an installed OmO and its version", async () => {
    const readVersion = vi.fn(async () => "5.1.101");
    const installation = createOmoInstallation({ resolveLaunch: () => LAUNCH, readVersion });
    const abort = signal();

    const result = await installation.inspect!({ signal: abort });

    expect(result).toEqual({ status: "installed", version: "5.1.101" });
    expect(readVersion).toHaveBeenCalledWith(LAUNCH, abort);
  });

  it("reports not_installed when the launch cannot be resolved", async () => {
    const readVersion = vi.fn(async () => "5.1.101");
    const installation = createOmoInstallation({
      resolveLaunch: () => {
        throw new Error("OmO CLI not found");
      },
      readVersion,
    });

    await expect(installation.inspect!({ signal: signal() })).resolves.toEqual({ status: "not_installed" });
    expect(readVersion).not.toHaveBeenCalled();
  });

  it("reports installed without a version when the CLI answers unreadably", async () => {
    const installation = createOmoInstallation({ resolveLaunch: () => LAUNCH, readVersion: async () => null });

    const result = await installation.inspect!({ signal: signal() });

    expect(result).toEqual({ status: "installed" });
    expect("version" in result).toBe(false);
  });

  it("advertises the install page", () => {
    const installation = createOmoInstallation();
    expect(installation.installUrl).toBe(OMO_INSTALL_URL);
    expect(installation.updateUrl).toBe(OMO_INSTALL_URL);
  });

  it("reads the version through the real CLI invocation", async () => {
    const launch = await stubLaunch('process.stdout.write("omo 9.9.9 (engine: senpi x; scheme y)\\n");\n');
    const installation = createOmoInstallation({ resolveLaunch: () => launch });

    await expect(installation.inspect!({ signal: signal() })).resolves.toEqual({
      status: "installed",
      version: "9.9.9",
    });
  });

  it("stays installed when the real CLI exits without a version", async () => {
    const launch = await stubLaunch("process.exitCode = 1;\n");
    const installation = createOmoInstallation({ resolveLaunch: () => launch });

    await expect(installation.inspect!({ signal: signal() })).resolves.toEqual({ status: "installed" });
  });
});

describe("installation.checkForUpdates", () => {
  it("reports a newer release as available", async () => {
    const installation = createOmoInstallation({ latestVersion: async () => "5.1.102" });

    await expect(
      installation.checkForUpdates!({ installedVersion: "5.1.101", signal: signal() }),
    ).resolves.toEqual({ status: "available", versions: ["5.1.102"] });
  });

  it("reports the same version as current", async () => {
    const installation = createOmoInstallation({ latestVersion: async () => "5.1.101" });

    await expect(
      installation.checkForUpdates!({ installedVersion: "5.1.101", signal: signal() }),
    ).resolves.toEqual({ status: "current" });
  });

  it("reports an older release as current", async () => {
    const installation = createOmoInstallation({ latestVersion: async () => "5.0.9" });

    await expect(
      installation.checkForUpdates!({ installedVersion: "5.1.101", signal: signal() }),
    ).resolves.toEqual({ status: "current" });
  });

  it("reports unknown when the installed version is unreadable", async () => {
    const latestVersion = vi.fn(async () => "5.1.102");
    const installation = createOmoInstallation({ latestVersion });

    const result = await installation.checkForUpdates!({ installedVersion: "nightly", signal: signal() });

    expect(result.status).toBe("unknown");
    expect(latestVersion).not.toHaveBeenCalled();
  });

  it("reports unknown instead of throwing when the release cannot be read", async () => {
    const installation = createOmoInstallation({
      latestVersion: async () => {
        throw new Error("network down");
      },
    });

    const result = await installation.checkForUpdates!({ installedVersion: "5.1.101", signal: signal() });

    expect(result).toEqual({ status: "unknown", message: "network down" });
  });
});

describe("installation.update", () => {
  async function run(installation: ReturnType<typeof createOmoInstallation>) {
    const reports: ProviderUpdateReport[] = [];
    const result = await installation.update!({
      signal: signal(),
      report: (event) => reports.push(event),
    });
    return { reports, result };
  }

  it("runs the real updater path and reports stdout and stderr on success", async () => {
    const launch = await stubLaunch('process.stdout.write("updating\\n");\nprocess.stderr.write("heads up\\n");\n');
    const { reports, result } = await run(createOmoInstallation({ resolveLaunch: () => launch }));
    const commandLine = [launch.command, ...launch.base, "update"].join(" ");

    expect(reports[0]).toEqual({ type: "message", text: `Running ${commandLine}\n` });
    expect(reports.filter((event) => event.type === "stdout").map((event) => event.text).join("")).toBe("updating\n");
    expect(reports.filter((event) => event.type === "stderr").map((event) => event.text).join("")).toBe("heads up\n");
    expect(result).toEqual({
      status: "succeeded",
      message: "OmO is updated. New agents use the new version; running agents keep theirs until restarted.",
    });
  });

  it("fails with the exit code when the updater exits non-zero", async () => {
    const launch = await stubLaunch('process.stderr.write("boom\\n");\nprocess.exit(3);\n');
    const { reports, result } = await run(createOmoInstallation({ resolveLaunch: () => launch }));
    const commandLine = [launch.command, ...launch.base, "update"].join(" ");

    expect(reports.filter((event) => event.type === "stderr").map((event) => event.text).join("")).toBe("boom\n");
    expect(result).toEqual({ status: "failed", message: `${commandLine} exited with code 3` });
  });

  it("fails with the resolution message when the CLI cannot be resolved", async () => {
    const installation = createOmoInstallation({
      resolveLaunch: () => {
        throw new Error("OmO CLI not found");
      },
    });

    const { reports, result } = await run(installation);

    expect(reports).toEqual([]);
    expect(result).toEqual({ status: "failed", message: "OmO CLI not found" });
  });
});
