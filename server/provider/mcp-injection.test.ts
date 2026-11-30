// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

import { execFile } from "node:child_process";
import {
  createMcpExtensionFile,
  type McpMapping,
  mapMcpServers,
  redactMcpSecrets,
  sweepStaleMcpExtensions,
} from "./mcp-injection.js";

let agentRoot: string;
let tmpRoot: string;
let previousTmp: string | undefined;

beforeEach(async () => {
  // These cases create machine-wide fixture directories. A provider connection
  // opened by another test file sweeps that same root for stale MCP extension
  // directories, so a private root is what keeps the fixtures from being swept
  // as if they were garbage from a crashed run.
  tmpRoot = await mkdtemp(join(tmpdir(), "omo-mcp-tmp-"));
  previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmpRoot;
  agentRoot = await mkdtemp(join(tmpdir(), "omo-mcp-agent-"));
});

afterEach(async () => {
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  await rm(agentRoot, { recursive: true, force: true });
  await rm(tmpRoot, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): Record<string, string> {
  return { OMO_CODING_AGENT_DIR: agentRoot, ...extra };
}

const EAGER = { lifecycle: "eager", startupTimeoutMs: 15_000 };

describe("mapMcpServers", () => {
  it("maps stdio with expanded args and env", () => {
    const mapping = mapMcpServers(
      {
        "my-server": {
          type: "stdio",
          command: "node",
          args: ["-e", "console.log('${HOME}')"],
          env: { AGENT_HOME: "${HOME}" },
        },
      },
      env({ HOME: "/home/person" }),
    );

    expect(mapping.servers).toEqual([
      {
        name: "my-server",
        config: {
          type: "stdio",
          command: "node",
          args: ["-e", "console.log('/home/person')"],
          env: { AGENT_HOME: "/home/person" },
          ...EAGER,
        },
      },
    ]);
    expect(mapping.skipped).toEqual([]);
    expect(mapping.warnings).toEqual([]);
  });

  it("maps http with auth false and never an oauth key", () => {
    const mapping = mapMcpServers(
      {
        remote: { type: "http", url: "https://example.test/mcp", headers: { "X-Trace": "1" } },
        bare: { type: "http", url: "https://example.test/bare" },
      },
      env(),
    );

    expect(mapping.servers).toEqual([
      {
        name: "remote",
        config: { type: "http", url: "https://example.test/mcp", headers: { "X-Trace": "1" }, auth: false, ...EAGER },
      },
      { name: "bare", config: { type: "http", url: "https://example.test/bare", auth: false, ...EAGER } },
    ]);
    for (const server of mapping.servers) {
      expect("oauth" in server.config).toBe(false);
      expect("headers" in server.config).toBe(server.name === "remote");
    }
  });

  it("maps sse onto type http with the same url and headers", () => {
    const mapping = mapMcpServers(
      { legacy: { type: "sse", url: "http://127.0.0.1:9/sse", headers: { Accept: "text/event-stream" } } },
      env(),
    );

    expect(mapping.servers[0]?.config).toEqual({
      type: "http",
      url: "http://127.0.0.1:9/sse",
      headers: { Accept: "text/event-stream" },
      auth: false,
      ...EAGER,
    });
  });

  it("maps alwaysLoad true to direct exposure and adds nothing otherwise", () => {
    const mapping = mapMcpServers(
      {
        direct: { type: "http", url: "https://example.test/direct", alwaysLoad: true },
        auto: { type: "http", url: "https://example.test/auto" },
        off: { type: "http", url: "https://example.test/off", alwaysLoad: false },
      },
      env(),
    );

    expect(mapping.servers[0]?.config.exposure).toBe("direct");
    expect("exposure" in (mapping.servers[1]?.config ?? {})).toBe(false);
    expect("exposure" in (mapping.servers[2]?.config ?? {})).toBe(false);
  });

  it("skips an invalid stdio server and keeps its valid neighbor", () => {
    const mapping = mapMcpServers(
      {
        broken: { type: "stdio", args: ["-e", "0"] } as unknown as ProviderMcpServerConfig,
        working: { type: "stdio", command: "node" },
      },
      env(),
    );

    expect(mapping.servers.map((server) => server.name)).toEqual(["working"]);
    expect(mapping.skipped).toEqual([{ name: "broken", reason: "stdio server needs a command" }]);
  });

  it("skips empty and whitespace-only names", () => {
    const mapping = mapMcpServers({ "": { type: "http", url: "https://example.test" }, "   ": { type: "http", url: "https://example.test" } }, env());

    expect(mapping.servers).toEqual([]);
    expect(mapping.skipped.map((entry) => entry.reason)).toEqual(["server name is empty", "server name is empty"]);
  });

  it("sanitizes names and drops a collision with a warning", () => {
    const mapping = mapMcpServers(
      {
        "a.b": { type: "http", url: "https://example.test/first" },
        "a/b": { type: "http", url: "https://example.test/second" },
      },
      env(),
    );

    expect(mapping.servers.map((server) => server.name)).toEqual(["a_b"]);
    expect(mapping.warnings).toHaveLength(1);
    expect(mapping.warnings[0]?.name).toBe("a_b");
    expect(mapping.warnings[0]?.reason).toContain("sanitized name collision");
  });

  it("expands ${VAR}, defaulted variables, and skips an unresolved one", () => {
    const mapping = mapMcpServers(
      {
        ok: { type: "stdio", command: "node", args: ["${HOME}", "${MISSING:-fallback}"], env: { FROM_ENV: "${HOME}" } },
        broken: { type: "stdio", command: "node", env: { NEEDED: "${MISSING}" } },
      },
      env({ HOME: "/home/person" }),
    );

    const ok = mapping.servers[0];
    expect(ok?.config.args).toEqual(["/home/person", "fallback"]);
    expect(ok?.config.env).toEqual({ FROM_ENV: "/home/person" });
    expect(mapping.skipped).toEqual([{ name: "broken", reason: "unresolved variable MISSING in env" }]);
  });

  it("gives every injected server eager lifecycle and a startup window", () => {
    const mapping = mapMcpServers(
      {
        one: { type: "stdio", command: "node" },
        two: { type: "http", url: "https://example.test" },
        three: { type: "sse", url: "https://example.test/sse" },
      },
      env(),
    );

    expect(mapping.servers).toHaveLength(3);
    for (const server of mapping.servers) {
      expect(server.config.lifecycle).toBe("eager");
      expect(server.config.startupTimeoutMs).toBe(15_000);
    }
  });

  it("never maps cwd and its input type does not accept one", () => {
    const input: Record<string, ProviderMcpServerConfig> = {
      // @ts-expect-error cwd is not part of ProviderMcpServerConfig
      probing: { type: "stdio", command: "node", cwd: "/tmp" },
    };

    const mapping = mapMcpServers(input, env());

    expect(mapping.servers).toHaveLength(1);
    expect(JSON.stringify(mapping.servers)).not.toContain('"cwd"');
  });

  it("warns without dropping when global mcp.json already defines the name", async () => {
    await writeFile(join(agentRoot, "mcp.json"), JSON.stringify({ mcpServers: { shared: { type: "http", url: "https://example.test" } } }));

    const mapping = mapMcpServers({ shared: { type: "http", url: "https://example.test/mine" } }, env());

    expect(mapping.servers.map((server) => server.name)).toEqual(["shared"]);
    expect(mapping.warnings).toEqual([{ name: "shared", reason: "global mcp.json shadows this server" }]);
  });
});

describe("createMcpExtensionFile", () => {
  it("writes a 0700/0600 extension that node accepts, then cleans up idempotently", async () => {
    const mapping = mapMcpServers({ srv: { type: "stdio", command: "node", args: ["-e", "0"] } }, env());
    const extension = await createMcpExtensionFile(mapping, { sessionId: "sess-1" });

    expect((await stat(extension.dir)).mode & 0o777).toBe(0o700);
    expect((await stat(extension.file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(extension.dir, "owner.json"))).mode & 0o777).toBe(0o600);
    const owner = JSON.parse(await readFile(join(extension.dir, "owner.json"), "utf8")) as Record<string, unknown>;
    expect(owner.pid).toBe(process.pid);
    expect(owner.sessionId).toBe("sess-1");
    expect(JSON.stringify(owner)).not.toContain("mcp-extension");

    expect(vi.mocked(execFile)).toHaveBeenCalledWith(process.execPath, ["--check", extension.file], expect.any(Function));

    const registered = vi.fn();
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(extension.file).href)) as {
      default(pi: { registerMcpServer: typeof registered }): void;
    };
    loaded.default({ registerMcpServer: registered });
    expect(registered).toHaveBeenCalledTimes(1);
    expect(registered).toHaveBeenCalledWith("srv", {
      type: "stdio",
      command: "node",
      args: ["-e", "0"],
      lifecycle: "eager",
      startupTimeoutMs: 15_000,
    });
    expect(extension.servers).toEqual(["srv"]);

    await extension.cleanup();
    await expect(stat(extension.dir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(extension.cleanup()).resolves.toBeUndefined();
  });
});

describe("sweepStaleMcpExtensions", () => {
  it("deletes stale unowned directories and keeps fresh, active and live-pid ones", async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const old = new Date(Date.now() - dayMs - 60 * 60 * 1000);
    const make = async (label: string): Promise<string> => {
      const path = join(tmpdir(), `paseo-omo-mcp-${label}-${randomUUID()}`);
      await mkdir(path);
      await writeFile(join(path, "mcp-extension.mjs"), "");
      return path;
    };

    const stale = await make("stale");
    const fresh = await make("fresh");
    const live = await make("live");
    await writeFile(join(live, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    await utimes(stale, old, old);
    await utimes(live, old, old);

    const active = await createMcpExtensionFile({ servers: [], skipped: [], warnings: [], secrets: [] } satisfies McpMapping);
    await utimes(active.dir, old, old);

    const removed = await sweepStaleMcpExtensions({ now: Date.now(), maxAgeMs: dayMs });

    expect(removed).toContain(stale);
    for (const kept of [fresh, live, active.dir]) expect(removed).not.toContain(kept);
    await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(fresh)).resolves.toBeTruthy();
    await expect(stat(live)).resolves.toBeTruthy();
    await expect(stat(active.dir)).resolves.toBeTruthy();

    await rm(fresh, { recursive: true, force: true });
    await rm(live, { recursive: true, force: true });
    await active.cleanup();
  });
});

describe("secret hygiene", () => {
  it("keeps secret values out of diagnostics", async () => {
    const mapping = mapMcpServers(
      { leaky: { type: "stdio", command: "node", env: { GITHUB_TOKEN: "ghp_diagnostic_secret" } } },
      env({ GITHUB_TOKEN: "ghp_diagnostic_secret" }),
    );

    const diagnostics = JSON.stringify({
      servers: mapping.servers.map((server) => server.name),
      skipped: mapping.skipped,
      warnings: mapping.warnings,
    });
    expect(diagnostics).not.toContain("ghp_diagnostic_secret");
    expect(redactMcpSecrets(JSON.stringify(mapping), mapping.secrets)).not.toContain("ghp_diagnostic_secret");
  });

  it("collects credentials from env, headers and url userinfo, and leaves ordinary values alone", () => {
    const mapping = mapMcpServers(
      {
        "stdio-a": {
          type: "stdio",
          command: "node",
          args: ["--token", "${GITHUB_TOKEN}", "--home", "${HOME}"],
          env: {
            GITHUB_TOKEN: "ghp_env_value",
            OPENAI_KEY: "sk-openai-value",
            GITHUB_PAT: "pat-value-123",
            DEBUG: "1",
            PORT: "3000",
            AUTHORS: "team",
            TOKENIZERS: "fast",
            AUTH_MODE: "local",
          },
        },
        "http-upper": {
          type: "http",
          url: "http://user:pass@127.0.0.1:9/mcp",
          headers: { Authorization: "Bearer header-token-value", "Content-Type": "application/json" },
        },
        "http-lower": { type: "http", url: "https://example.test", headers: { authorization: "Bearer lower-token-value", "x-api-key": "x-api-key-value" } },
      },
      env({ GITHUB_TOKEN: "ghp_env_value", HOME: "/home/person" }),
    );

    for (const secret of ["ghp_env_value", "sk-openai-value", "pat-value-123", "header-token-value", "lower-token-value", "x-api-key-value", "user:pass"]) {
      expect(mapping.secrets).toContain(secret);
    }
    for (const ordinary of ["1", "3000", "team", "fast", "local", "/home/person", "application/json"]) {
      expect(mapping.secrets).not.toContain(ordinary);
    }

    const text = [
      "token=ghp_env_value",
      "openai=sk-openai-value",
      "pat=pat-value-123",
      "auth=Bearer header-token-value",
      "lower=Bearer lower-token-value",
      "key=x-api-key-value",
      "url=http://user:pass@127.0.0.1:9/mcp",
      "DEBUG=1",
      "PORT=3000",
      "AUTHORS=team",
      "TOKENIZERS=fast",
      "AUTH_MODE=local",
      "home=/home/person",
      "type=application/json",
    ].join(" ");
    const redacted = redactMcpSecrets(text, mapping.secrets);

    for (const secret of mapping.secrets) expect(redacted).not.toContain(secret);
    expect(redacted).toContain("DEBUG=1");
    expect(redacted).toContain("PORT=3000");
    expect(redacted).toContain("AUTHORS=team");
    expect(redacted).toContain("TOKENIZERS=fast");
    expect(redacted).toContain("AUTH_MODE=local");
    expect(redacted).toContain("home=/home/person");
    expect(redacted).toContain("type=application/json");
    expect(redacted).toContain("Bearer [redacted]");
  });

  it("redacts the longest overlapping secret first", () => {
    expect(redactMcpSecrets("value=abcdef", ["abc", "abcdef"])).toBe("value=[redacted]");
  });
});
