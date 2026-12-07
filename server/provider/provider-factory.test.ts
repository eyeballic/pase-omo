// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OMO_MCP_PROVIDER_ID, OMO_MCP_PROVIDER_LABEL, PROVIDER_ID, PROVIDER_LABEL } from "../../shared/ids.js";
import { createOmoProvider } from "./provider.js";

/**
 * What `omo` negotiated before the factory was generalized. Pinned here so a
 * change to the default capability set shows up as a failing default-variant
 * case instead of silently narrowing what Paseo is offered.
 */
const LEGACY_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.configure",
  "session.list",
  "session.persistence",
  "session.revert.conversation",
  "session.subsession",
  "permission",
];

let agentDir: string;
let previousAgentDir: string | undefined;
let previousCommand: string | undefined;

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "omo-provider-factory-"));
  previousAgentDir = process.env.OMO_CODING_AGENT_DIR;
  process.env.OMO_CODING_AGENT_DIR = agentDir;
  // The cache key only resolves the launch and reads model config; no CLI is
  // spawned. Pinning it keeps the key off whichever omo a host has installed.
  previousCommand = process.env.PASEO_OMO_COMMAND;
  process.env.PASEO_OMO_COMMAND = JSON.stringify([join(agentDir, "omo-stub")]);
});

afterEach(async () => {
  if (previousAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR;
  else process.env.OMO_CODING_AGENT_DIR = previousAgentDir;
  if (previousCommand === undefined) delete process.env.PASEO_OMO_COMMAND;
  else process.env.PASEO_OMO_COMMAND = previousCommand;
  if (agentDir !== undefined) await rm(agentDir, { recursive: true, force: true });
});

describe("createOmoProvider defaults", () => {
  it("keeps the legacy id, label and full capability negotiation", async () => {
    const provider = createOmoProvider();
    expect(provider.id).toBe("omo");
    expect(provider.id).toBe(PROVIDER_ID);
    expect(provider.label).toBe("OmO");
    expect(provider.label).toBe(PROVIDER_LABEL);

    const connection = await provider.connect({ versions: [1], capabilities: LEGACY_CAPABILITIES });
    expect([...connection.capabilities].sort()).toEqual([...LEGACY_CAPABILITIES].sort());
    await connection.close();
  });

  it("offers session.metrics for the session footer", async () => {
    const connection = await createOmoProvider().connect({ versions: [1], capabilities: ["session.metrics"] });
    expect(connection.capabilities).toContain("session.metrics");
    await connection.close();
  });
});

describe("createOmoProvider variant", () => {
  it("registers the passed id and label", () => {
    const provider = createOmoProvider({
      id: OMO_MCP_PROVIDER_ID,
      label: OMO_MCP_PROVIDER_LABEL,
      capabilities: LEGACY_CAPABILITIES,
      features: { mcpInjection: true },
    });
    expect(provider.id).toBe("omo-mcp");
    expect(provider.id).toBe(OMO_MCP_PROVIDER_ID);
    expect(provider.label).toBe("OmO (MCP)");
    expect(provider.label).toBe(OMO_MCP_PROVIDER_LABEL);
  });

  it("gives each provider variant its own catalog cache key", async () => {
    const legacy = await createOmoProvider().getCatalogCacheKey?.({ scope: "global" });
    const mcp = await createOmoProvider({
      id: OMO_MCP_PROVIDER_ID,
      label: OMO_MCP_PROVIDER_LABEL,
      capabilities: LEGACY_CAPABILITIES,
      features: { mcpInjection: true },
    }).getCatalogCacheKey?.({ scope: "global" });

    expect(legacy).toBeDefined();
    expect(mcp).toBeDefined();
    expect(legacy?.startsWith("omo|")).toBe(true);
    expect(mcp?.startsWith("omo-mcp|")).toBe(true);
    expect(mcp).not.toBe(legacy);
  });

  it("declares the installation contract on both variants", () => {
    for (const provider of [
      createOmoProvider(),
      createOmoProvider({
        id: OMO_MCP_PROVIDER_ID,
        label: OMO_MCP_PROVIDER_LABEL,
        capabilities: LEGACY_CAPABILITIES,
        features: { mcpInjection: true },
      }),
    ]) {
      expect(typeof provider.installation?.inspect).toBe("function");
      expect(typeof provider.installation?.checkForUpdates).toBe("function");
      expect(typeof provider.installation?.update).toBe("function");
    }
  });

  it("drops a capability the daemon offers but the provider does not support", async () => {
    const connection = await createOmoProvider().connect({
      versions: [1],
      capabilities: ["prompt.message", "bogus.cap", "permission"],
    });
    // Failure scenario: an unknown capability must be filtered by negotiation,
    // never echoed back on the connection.
    expect(connection.capabilities).not.toContain("bogus.cap");
    expect(connection.capabilities).toContain("prompt.message");
    expect(connection.capabilities).toContain("permission");
    await connection.close();
  });
});
