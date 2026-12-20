import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { createOmoProvider } from "../server/provider/provider.js";
import type { WorkerManager } from "../server/workers/worker-manager.js";
import { getWorkerManager, setWorkerManager } from "../server/workers/workers.js";
import { duplicates, recordingServer } from "./recording.js";

afterEach(() => {
  vi.unstubAllEnvs();
  setWorkerManager(null);
});

const RPC_NAMES = [
  // The approval pair lets the plugin's own popup read and answer a pending
  // OmO confirm/select/question instead of leaving it to the host prompt.
  "approval.pending",
  "approval.respond",
  "dag.active",
  // The agent-side panel resolves its own session's snapshot through this
  // one; without it registered the panel beside an agent stays empty.
  "dag.agent-snapshot",
  // "Open in OmO DAG" resolves its destination here rather than in the
  // client, because only the daemon can walk a child session to its owner.
  "dag.locate",
  "dag.projects",
  "dag.sessions",
  "dag.snapshot",
  // Pausing every OmO session, replacing the CLI and resuming them is one
  // daemon-side action because only the daemon holds the live sessions.
  "update.apply",
  "update.status",
  "workers.cancel",
  "workers.get",
  "workers.launch",
  "workers.list",
];

/**
 * C2 - every RPC the four originals served must be served once by the merged
 * server entry, and the OmO provider must be registered exactly once.
 */
describe("unified server registrations", () => {
  it("handles the union of all four plugins' RPCs, each once", () => {
    const { ctx, rec } = recordingServer();
    contribute(ctx as never);

    expect([...rec.handlers].sort()).toEqual(RPC_NAMES);
    expect(duplicates(rec.handlers)).toEqual([]);
  });

  it("registers the OmO provider exactly once", () => {
    const { ctx, rec } = recordingServer();
    contribute(ctx as never);
    expect(rec.providerIds).toEqual(["omo-mcp"]);
    expect(rec.providers).toBe(1);
  });

  it("ships the provider icon asset it registers", () => {
    // Regression: the daemon refuses to load the plugin with
    // `Invalid plugin provider icon "icon.svg"` when the asset is not shipped.
    const icon = createOmoProvider().icon;
    expect(icon).toBeTruthy();
    const assetPath = fileURLToPath(new URL(`../${icon}`, import.meta.url));
    expect(existsSync(assetPath)).toBe(true);
    expect(statSync(assetPath).isFile()).toBe(true);
  });

  it("subscribes to the agent turn lifecycle the composer pill depends on", () => {
    const { ctx, rec } = recordingServer();
    contribute(ctx as never);
    expect([...rec.events].sort()).toEqual(["agent.turn_ended", "agent.turn_started"]);
  });

  it("hooks agent creation to tag sessions that started from an agent profile", () => {
    const { ctx, rec } = recordingServer();
    contribute(ctx as never);
    expect(rec.hooks).toEqual(["agent.create.before"]);
  });

  it("disposes the worker manager on cleanup", async () => {
    // The four worker RPCs are the only owners of the lazily created
    // WorkerManager; if the merged entry drops its disposal the manager keeps
    // its terminal watchers alive across a plugin reload.
    let disposals = 0;
    setWorkerManager({ dispose: async () => { disposals += 1; } } as unknown as WorkerManager);

    const { ctx } = recordingServer();
    const cleanup = contribute(ctx as never);
    await cleanup();

    expect(disposals).toBe(1);
    expect(() => getWorkerManager()).toThrow();
  });

  it("releases its lifecycle subscriptions on cleanup", () => {
    const { ctx, rec } = recordingServer();
    const cleanup = contribute(ctx as never);
    expect(rec.outstanding.size).toBe(rec.events.length + rec.hooks.length);
    cleanup();
    // Identity, not a count, for the same reason as the client entry.
    expect([...rec.outstanding]).toEqual([]);
  });
});

/**
 * `omo-mcp` is the plugin's only provider and is registered unconditionally;
 * no env var may add a second provider or hide it.
 */
describe("omo-mcp provider registration", () => {
  it("registers omo-mcp when no provider env is set", () => {
    vi.stubEnv("PASEO_OMO_PROVIDER", undefined);
    vi.stubEnv("PASEO_OMO_MCP_PROVIDER", undefined);
    const { ctx, rec } = recordingServer();
    contribute(ctx as never);
    expect(rec.providerIds).toEqual(["omo-mcp"]);
    expect(rec.providers).toBe(1);
  });

  it("never registers the legacy omo provider id", () => {
    vi.stubEnv("PASEO_OMO_PROVIDER", undefined);
    vi.stubEnv("PASEO_OMO_MCP_PROVIDER", "on");
    const { ctx, rec } = recordingServer();
    contribute(ctx as never);
    expect(rec.providerIds).not.toContain("omo");
    expect(rec.providerIds).toEqual(["omo-mcp"]);
  });

  it("keeps omo-mcp registered when the legacy provider env is off", () => {
    vi.stubEnv("PASEO_OMO_PROVIDER", "off");
    vi.stubEnv("PASEO_OMO_MCP_PROVIDER", undefined);
    const { ctx, rec } = recordingServer();
    contribute(ctx as never);
    expect(rec.providerIds).toEqual(["omo-mcp"]);
    expect(rec.providers).toBe(1);
  });
});
