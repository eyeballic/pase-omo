import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { agentSessionSource } from "./session-source.js";

/**
 * Paseo 0.18.1 writes the plugin session file inside `plugin:` envelopes and
 * copies it under `persistence.metadata`. The reader must follow that shape, a
 * metadata-only record, and a broken envelope, without inventing a session id.
 */

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function record(body: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), "omo-session-source-"));
  roots.push(root);
  vi.stubEnv("PASEO_HOME", join(root, "paseo"));
  const file = join(root, "paseo", "agents", "group", "agent-1.json");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(body));
  return agentSessionSource.session("agent-1");
}

const SESSION_FILE = "/work/state/omo/sessions/2026-09-15T00-00-00_sess-9.jsonl";
const envelope = (file: string): string => `plugin:${JSON.stringify({ version: 1, data: { sessionFile: file } })}`;

test("resolves the full 0.18.1 plugin record", async () => {
  const origin = await record({
    provider: "omo-mcp",
    cwd: "/work",
    runtimeInfo: { sessionId: envelope(SESSION_FILE) },
    persistence: {
      sessionId: envelope(SESSION_FILE),
      metadata: { pluginProviderPersistence: { data: { sessionFile: SESSION_FILE } } },
    },
  });
  expect(origin.provider).toBe("omo-mcp");
  expect(origin.sessionFile).toBe(SESSION_FILE);
  expect(origin.sessionId).toBe("sess-9");
});

test("falls back to persistence metadata without a runtime envelope", async () => {
  const origin = await record({
    provider: "omo-mcp",
    cwd: "/work",
    runtimeInfo: { sessionId: "sess-9" },
    persistence: { metadata: { pluginProviderPersistence: { data: { sessionFile: SESSION_FILE } } } },
  });
  expect(origin.sessionFile).toBe(SESSION_FILE);
  expect(origin.sessionId).toBe("sess-9");
});

test("a broken envelope with no metadata yields no session and no throw", async () => {
  const origin = await record({
    provider: "omo-mcp",
    cwd: "/work",
    runtimeInfo: { sessionId: 'plugin:{"version":1,"data":' },
    persistence: {},
  });
  expect(origin.sessionId).toBeNull();
  expect(origin.sessionFile).toBeUndefined();
});

test("omo-native bare UUID with a nativeHandle still resolves", async () => {
  const origin = await record({
    provider: "omo-native",
    cwd: "/work",
    runtimeInfo: { sessionId: "0f8c1a2e-1111-2222-3333-444455556666" },
    persistence: { nativeHandle: SESSION_FILE },
  });
  expect(origin.sessionFile).toBe(SESSION_FILE);
  expect(origin.sessionId).toBe("sess-9");
});
