// @vitest-environment node
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { mapMcpServers, redactMcpSecrets } from "./mcp-injection.js";

/**
 * The two real MCP input shapes Paseo hands this module, frozen as contract.
 *
 * Phase 0 D measured them: the daemon's own `paseo` server arrives as
 * `http` + headers only when `daemon.mcp.injectIntoAgents` is on, and the
 * Hindsight memory hook contributes `hindsight-memory` as `http` +
 * `Authorization`. Neither gets a name-based branch in the mapper; both are
 * ordinary `http` servers. Fixtures stay on loopback and carry no real secret.
 */
const PASEO_TOKEN = "test-paseo-token";
const HINDSIGHT_TOKEN = "test-hindsight-token";

const EAGER = { lifecycle: "eager", startupTimeoutMs: 15_000 };

const FIXTURES = {
  paseo: {
    type: "http",
    url: "http://127.0.0.1:9/mcp",
    headers: { Authorization: `Bearer ${PASEO_TOKEN}`, "X-Trace": "1" },
  },
  "hindsight-memory": {
    type: "http",
    url: "http://127.0.0.1:9/mcp",
    headers: { Authorization: `Bearer ${HINDSIGHT_TOKEN}` },
  },
} satisfies Record<string, ProviderMcpServerConfig>;

/** A path no fixture writes to: no global mcp.json can shadow these names. */
const env: Record<string, string> = { OMO_CODING_AGENT_DIR: "/nonexistent/omo-mcp-inputs-fixture" };

const MALFORMED = {
  type: "http",
  url: "http://127.0.0.1:9/mcp",
  headers: { Authorization: `Bearer ${PASEO_TOKEN}`, "X-Count": 1 },
} as unknown as ProviderMcpServerConfig;

describe("real MCP input shapes", () => {
  it("maps the paseo-shaped http server unchanged with headers preserved", () => {
    const mapping = mapMcpServers({ paseo: FIXTURES.paseo }, env);

    expect(mapping.servers).toEqual([
      {
        name: "paseo",
        config: {
          type: "http",
          url: "http://127.0.0.1:9/mcp",
          headers: { Authorization: `Bearer ${PASEO_TOKEN}`, "X-Trace": "1" },
          auth: false,
          ...EAGER,
        },
      },
    ]);
    expect(mapping.skipped).toEqual([]);
    expect(mapping.warnings).toEqual([]);
    const config = mapping.servers[0]?.config ?? {};
    expect("oauth" in config).toBe(false);
    expect(config.headers).toEqual({ Authorization: `Bearer ${PASEO_TOKEN}`, "X-Trace": "1" });
  });

  it("maps the hindsight-shaped server the same way and collects and redacts its token", () => {
    const mapping = mapMcpServers({ "hindsight-memory": FIXTURES["hindsight-memory"] }, env);

    expect(mapping.servers).toEqual([
      {
        name: "hindsight-memory",
        config: {
          type: "http",
          url: "http://127.0.0.1:9/mcp",
          headers: { Authorization: `Bearer ${HINDSIGHT_TOKEN}` },
          auth: false,
          ...EAGER,
        },
      },
    ]);
    expect(mapping.secrets).toContain(HINDSIGHT_TOKEN);

    const line = `Authorization: Bearer ${HINDSIGHT_TOKEN}`;
    const redacted = redactMcpSecrets(line, mapping.secrets);
    expect(redacted).toBe("Authorization: Bearer [redacted]");
    expect(redacted).not.toContain(HINDSIGHT_TOKEN);
  });

  it("keeps every header value out of every diagnostic shape", () => {
    const mapping = mapMcpServers({ ...FIXTURES, leaky: MALFORMED }, env);

    const names = mapping.servers.map((server) => server.name);
    const serialized = JSON.stringify({ skipped: mapping.skipped, warnings: mapping.warnings, names });
    const formatted = [...mapping.skipped, ...mapping.warnings]
      .map((entry) => `mcp ${entry.name}: ${entry.reason}`)
      .concat(names.map((name) => `mcp ${name}: injected`))
      .join("\n");

    for (const token of [PASEO_TOKEN, HINDSIGHT_TOKEN]) {
      expect(serialized).not.toContain(token);
      expect(formatted).not.toContain(token);
    }
    expect(mapping.skipped).toEqual([{ name: "leaky", reason: "http server headers must be an object of strings" }]);
    expect(mapping.warnings).toEqual([]);
    expect(names).toEqual(["paseo", "hindsight-memory"]);
  });

  it("only ever points fixtures at the loopback interface", () => {
    for (const [name, fixture] of [...Object.entries(FIXTURES), ["leaky", MALFORMED] as const]) {
      expect(fixture.type).toBe("http");
      if (fixture.type !== "http") continue;
      expect(name.length).toBeGreaterThan(0);
      expect(fixture.url.startsWith("http://127.0.0.1:")).toBe(true);
    }
  });
});
