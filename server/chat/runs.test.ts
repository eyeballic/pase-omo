import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { agentSessionSource } from "../provider/session-source.js";
import { readRows } from "./runs.js";

/**
 * The chat reader turns the OmO run store into timeline cards. Every failure it
 * swallows looks exactly like "this chat has no DAG" on screen, so an
 * unreadable store, an unreadable agent record, and a timestamp that cannot be
 * placed in time each have a pinned outcome here.
 */

const SESSION = "sess-1";
const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "omo-chat-runs-"));
  roots.push(root);
  const cwd = join(root, "project");
  const paseoHome = join(root, "paseo");
  // Keep this machine's real OmO project trees out of the fixture: they are a
  // read root too, and runs there would leak into every assertion below.
  const agent = join(root, "agent");
  vi.stubEnv("PASEO_HOME", paseoHome);
  vi.stubEnv("OMO_CODING_AGENT_DIR", agent);
  vi.stubEnv("PASEO_OMO_TASK_STATE_DIR", "");
  vi.stubEnv("OMO_HERDR_DAG_TASK_STATE_DIR", "");

  const write = async (file: string, body: string): Promise<void> => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  };
  const runsDir = join(cwd, ".omo", "senpi-task", "dag", "runs");
  const saveRunIn = (directory: string, file: string, record: Record<string, unknown>): Promise<void> =>
    write(
      join(directory, `${file}.json`),
      JSON.stringify({
        schemaVersion: 1,
        parentSessionId: SESSION,
        status: "running",
        updatedAt: "2026-09-15T00:00:00.000Z",
        nodes: [{ id: "n1", label: "node", state: "running" }],
        ...record,
      }),
    );
  const saveRun = (file: string, record: Record<string, unknown>): Promise<void> =>
    saveRunIn(runsDir, file, record);
  const projectTree = (name: string): string => join(agent, "projects", name, "senpi-task");
  const saveProjectRun = (name: string, file: string, record: Record<string, unknown>): Promise<void> =>
    saveRunIn(join(projectTree(name), "dag", "runs"), file, record);
  const agentRecord = join(paseoHome, "agents", "group", "agent-1.json");
  return { cwd, write, runsDir, saveRun, projectTree, saveProjectRun, agentRecord };
}

test("a run file that cannot be parsed is a visible error, not an empty chat", async () => {
  const { cwd, write, runsDir } = await fixture();
  const file = join(runsDir, "dag_torn.json");
  await write(file, '{"schemaVersion":1,"runId":"dag_torn"');

  await expect(readRows(cwd, SESSION, 0)).rejects.toMatchObject({ code: "PASEO_INVALID_RECORD", path: file });
});

test("a workspace that has never written a run reads as no runs", async () => {
  const { cwd } = await fixture();

  await expect(readRows(cwd, SESSION, 0)).resolves.toEqual([]);
});

/**
 * OmO 5.x writes runs under the agent directory, not the checkout, so a chat
 * that read only `.omo/senpi-task` never drew a run the board already listed.
 */
test("runs from the workspace tree and a project tree merge for one session", async () => {
  const { cwd, saveRun, saveProjectRun } = await fixture();
  await saveRun("local", { runId: "dag_local" });
  await saveProjectRun("proj", "remote", { runId: "dag_remote" });

  const rows = await readRows(cwd, SESSION, 0);

  expect(rows.map((row) => row.runId)).toEqual(["dag_local", "dag_remote"]);
});

test("a run id recorded in both trees resolves once, to the workspace copy", async () => {
  const { cwd, saveRun, saveProjectRun } = await fixture();
  await saveRun("dup", { runId: "dag_dup", name: "workspace copy" });
  await saveProjectRun("proj", "dup", { runId: "dag_dup", name: "project copy" });

  const rows = await readRows(cwd, SESSION, 0);

  expect(rows.map((row) => row.runId)).toEqual(["dag_dup"]);
  expect(rows[0]?.name).toBe("workspace copy");
});

test("another workspace's project runs stay out of this chat", async () => {
  const { cwd, saveRun, saveProjectRun } = await fixture();
  await saveRun("mine", { runId: "dag_mine" });
  await saveProjectRun("other", "foreign", { runId: "dag_foreign", parentSessionId: "sess-2" });

  const rows = await readRows(cwd, SESSION, 0);

  expect(rows.map((row) => row.runId)).toEqual(["dag_mine"]);
});

test("a project tree with no runs directory is benign", async () => {
  const { cwd, saveRun, projectTree } = await fixture();
  await mkdir(join(projectTree("empty"), "tasks"), { recursive: true });
  await saveRun("mine", { runId: "dag_mine" });

  const rows = await readRows(cwd, SESSION, 0);

  expect(rows.map((row) => row.runId)).toEqual(["dag_mine"]);
});

test("an unreadable project tree is skipped, not fatal to the chat tick", async () => {
  const { cwd, write, saveRun, projectTree } = await fixture();
  await write(join(projectTree("torn"), "dag", "runs", "dag_torn.json"), '{"schemaVersion":1');
  await saveRun("mine", { runId: "dag_mine" });

  const rows = await readRows(cwd, SESSION, 0);

  expect(rows.map((row) => row.runId)).toEqual(["dag_mine"]);
});

test("the workspace tree still reports even when a project tree is also broken", async () => {
  const { cwd, write, runsDir, projectTree } = await fixture();
  const file = join(runsDir, "dag_torn.json");
  await write(file, '{"schemaVersion":1');
  await write(join(projectTree("torn"), "dag", "runs", "dag_torn.json"), '{"schemaVersion":1');

  await expect(readRows(cwd, SESSION, 0)).rejects.toMatchObject({ code: "PASEO_INVALID_RECORD", path: file });
});

test("a run whose timestamp cannot be read stays out of the lookback window", async () => {
  const { cwd, saveRun } = await fixture();
  await saveRun("bad", { runId: "dag_bad", updatedAt: "last tuesday" });
  await saveRun("good", { runId: "dag_good" });

  const rows = await readRows(cwd, SESSION, Date.parse("2026-09-01T00:00:00.000Z"));

  expect(rows.map((row) => row.runId)).toEqual(["dag_good"]);
});

test("runs that share a timestamp keep one order, whatever the directory returns", async () => {
  const { cwd, saveRun } = await fixture();
  // File names sort the other way round, so directory order cannot be what
  // decides the result.
  await saveRun("aaa", { runId: "dag_z" });
  await saveRun("zzz", { runId: "dag_a" });

  const rows = await readRows(cwd, SESSION, 0);

  expect(rows.map((row) => row.runId)).toEqual(["dag_a", "dag_z"]);
});

test("a run's dependency links reach the card as edges", async () => {
  const { cwd, saveRun } = await fixture();
  await saveRun("linked", {
    runId: "dag_linked",
    nodes: [
      { id: "plan", label: "plan", state: "completed" },
      { id: "build", label: "build", state: "running", dependsOn: ["plan"] },
      { id: "ship", label: "ship", state: "pending", dependsOn: ["build", "plan"] },
    ],
  });

  const [row] = await readRows(cwd, SESSION, 0);

  expect(row?.edges).toEqual([
    { from: "plan", to: "build" },
    { from: "build", to: "ship" },
    { from: "plan", to: "ship" },
  ]);
});

test("a link to a node that truncation dropped never reaches the card", async () => {
  const { cwd, saveRun } = await fixture();
  // The card keeps the first 60 nodes, so the 61st and every link into it have
  // to disappear together: an edge to a node the card cannot draw would point
  // an arrow at empty canvas.
  const nodes = Array.from({ length: 61 }, (_, index) => ({
    id: `n${index + 1}`,
    label: `node ${index + 1}`,
    state: "pending",
    dependsOn: index === 0 ? [] : ["n1"],
  }));
  await saveRun("big", { runId: "dag_big", nodes });

  const [row] = await readRows(cwd, SESSION, 0);

  expect(row?.truncated).toBe(true);
  expect(row?.edges).toHaveLength(59);
  expect(row?.edges.some((edge) => edge.to === "n61")).toBe(false);
});

test("an agent record that cannot be parsed is a visible error, not an unknown agent", async () => {
  const { write, agentRecord } = await fixture();
  await write(agentRecord, "{ broken");

  await expect(agentSessionSource.session("agent-1")).rejects.toMatchObject({
    code: "PASEO_INVALID_RECORD",
    path: agentRecord,
  });
});

test("a daemon that has written no agent records resolves to nothing", async () => {
  await fixture();

  await expect(agentSessionSource.session("agent-1")).resolves.toEqual({
    provider: null,
    cwd: null,
    sessionId: null,
  });
});

/** The legacy provider keeps its session file inside a plugin envelope. */
test("a legacy OmO record resolves the session id inside its plugin envelope", async () => {
  const { cwd, write, agentRecord } = await fixture();
  const sessionFile = "/home/daemon/.omo/agent/sessions/bucket/2026-09-15T00-00-00_session-current.jsonl";
  await write(
    agentRecord,
    JSON.stringify({
      provider: "omo",
      cwd,
      runtimeInfo: { provider: "omo", sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionFile } })}` },
    }),
  );

  await expect(agentSessionSource.session("agent-1")).resolves.toEqual({
    provider: "omo",
    cwd,
    sessionId: "session-current",
    sessionFile,
  });
});

/** Pi writes a bare UUID into runtimeInfo and the file path into persistence. */
test("a Pi record resolves the session id from persistence.nativeHandle", async () => {
  const { cwd, write, agentRecord } = await fixture();
  const sessionId = "01a21829-2e85-75b5-be44-a28a67e68067";
  const nativeHandle = `/home/daemon/.omo/agent/sessions/bucket/2026-11-26T14-01-21-797Z_${sessionId}.jsonl`;
  await write(
    agentRecord,
    JSON.stringify({
      provider: "omo-native",
      cwd,
      runtimeInfo: { provider: "omo-native", sessionId },
      persistence: { provider: "omo-native", sessionId, nativeHandle },
    }),
  );

  await expect(agentSessionSource.session("agent-1")).resolves.toEqual({
    provider: "omo-native",
    cwd,
    sessionId,
    sessionFile: nativeHandle,
  });
});

test("a Pi record without a native handle falls back to the bare runtime session id", async () => {
  const { cwd, write, agentRecord } = await fixture();
  const sessionId = "01a21829-2e85-75b5-be44-a28a67e68067";
  await write(
    agentRecord,
    JSON.stringify({
      provider: "omo-native",
      cwd,
      runtimeInfo: { provider: "omo-native", sessionId },
    }),
  );

  await expect(agentSessionSource.session("agent-1")).resolves.toEqual({
    provider: "omo-native",
    cwd,
    sessionId,
  });
});

/** Other providers' handles are opaque ids, not session files. */
test("an opencode record does not turn its opaque handle into a session id", async () => {
  const { cwd, write, agentRecord } = await fixture();
  const handle = "ses_de574db6dffeejG8GHuqmbOxGS";
  await write(
    agentRecord,
    JSON.stringify({
      provider: "opencode",
      cwd,
      runtimeInfo: { provider: "opencode", sessionId: handle },
      persistence: { provider: "opencode", sessionId: handle, nativeHandle: handle },
    }),
  );

  await expect(agentSessionSource.session("agent-1")).resolves.toEqual({
    provider: "opencode",
    cwd,
    sessionId: null,
  });
});

test("an unparseable plugin envelope resolves to no session, as it always did", async () => {
  const { cwd, write, agentRecord } = await fixture();
  await write(
    agentRecord,
    JSON.stringify({ provider: "omo", cwd, runtimeInfo: { sessionId: 'plugin:{"broken' } }),
  );

  await expect(agentSessionSource.session("agent-1")).resolves.toEqual({
    provider: "omo",
    cwd,
    sessionId: null,
  });
});
