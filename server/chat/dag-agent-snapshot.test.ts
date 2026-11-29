import type { DagSnapshotPayload } from "../../shared/dag.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const harness = vi.hoisted(() => ({
  calls: [] as Array<{ cwd: string; sessionId: string }>,
  snapshot: null as DagSnapshotPayload | null,
}));

vi.mock("../dag/dag-store.js", () => ({
  invalidRecord: (detail: string) => Object.assign(new Error(detail), { code: "PASEO_INVALID_RECORD" }),
  getDagSnapshot: async (input: { cwd: string; sessionId: string }) => {
    harness.calls.push(input);
    if (!harness.snapshot) throw new Error("missing snapshot fixture");
    return harness.snapshot;
  },
  listDagSessions: async () => [],
  locateDagDestination: async () => ({ destination: null }),
}));

import { agentDagSnapshot } from "./publisher.js";

const SESSION = "session-current";
const roots: string[] = [];

beforeEach(() => {
  harness.calls = [];
  harness.snapshot = null;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A temp daemon home with one agent record, or none for a daemon that has not seen it. */
async function fixture(record: ((cwd: string) => Record<string, unknown>) | null) {
  const root = await mkdtemp(join(tmpdir(), "omo-agent-snapshot-"));
  roots.push(root);
  const paseoHome = join(root, "paseo");
  const cwd = join(root, "project");
  vi.stubEnv("PASEO_HOME", paseoHome);
  if (record !== null) {
    const file = join(paseoHome, "agents", "group", "agent-1.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(record(cwd)));
  }
  return { cwd };
}

const legacyRecord = (cwd: string): Record<string, unknown> => ({
  provider: "omo",
  cwd,
  runtimeInfo: {
    sessionId: `plugin:${JSON.stringify({
      version: 1,
      data: { sessionFile: `/sessions/2026-09-15T00-00-00_${SESSION}.jsonl` },
    })}`,
  },
});

const piRecord = (cwd: string): Record<string, unknown> => ({
  provider: "omo-native",
  cwd,
  runtimeInfo: { provider: "omo-native", sessionId: SESSION },
  persistence: {
    provider: "omo-native",
    sessionId: SESSION,
    nativeHandle: `/sessions/2026-11-26T14-01-21-797Z_${SESSION}.jsonl`,
  },
});

const opencodeRecord = (cwd: string): Record<string, unknown> => ({
  provider: "opencode",
  cwd,
  runtimeInfo: { provider: "opencode", sessionId: "ses_de574db6dffeejG8GHuqmbOxGS" },
  persistence: {
    provider: "opencode",
    sessionId: "ses_de574db6dffeejG8GHuqmbOxGS",
    nativeHandle: "ses_de574db6dffeejG8GHuqmbOxGS",
  },
});

test("resolves daemon-local cwd and session data on the server from only an agent id", async () => {
  const { cwd } = await fixture(legacyRecord);
  harness.snapshot = { sessionId: SESSION, runs: [], tasks: [] };

  await expect(agentDagSnapshot({ agentId: "agent-1" })).resolves.toEqual(harness.snapshot);
  expect(harness.calls).toEqual([{ cwd, sessionId: SESSION }]);
});

test("an unresolved remote agent returns an empty snapshot without borrowing another session", async () => {
  await fixture(null);

  await expect(agentDagSnapshot({ agentId: "agent-1" })).resolves.toEqual({
    sessionId: null,
    runs: [],
    tasks: [],
  });
  expect(harness.calls).toEqual([]);
});

test("a Pi agent resolves its own session file into the snapshot", async () => {
  const { cwd } = await fixture(piRecord);
  harness.snapshot = { sessionId: SESSION, runs: [], tasks: [] };

  await expect(agentDagSnapshot({ agentId: "agent-1" })).resolves.toEqual(harness.snapshot);
  expect(harness.calls).toEqual([{ cwd, sessionId: SESSION }]);
});

test("another provider's opaque handle keeps returning an empty snapshot", async () => {
  await fixture(opencodeRecord);

  await expect(agentDagSnapshot({ agentId: "agent-1" })).resolves.toEqual({
    sessionId: null,
    runs: [],
    tasks: [],
  });
  expect(harness.calls).toEqual([]);
});
