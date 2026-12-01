import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { PluginTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHookContext } from "@getpaseo/plugin/server";

import { supportsCapability } from "../../shared/agent-capabilities.js";
import type { DagProject, DagSession } from "../../shared/dag.js";
import type { LocateDagPayload } from "../../shared/navigate.js";
import type { AgentDagSnapshotPayload, DagRow } from "../../shared/row.js";
import { readJson, readRows } from "../chat/runs.js";
import { getDagSnapshot, invalidRecord, listDagSessions, locateDagDestination } from "../dag/dag-store.js";
import { listProjects as readProjects } from "../dag/projects.js";

/**
 * Where a Paseo agent's OmO work lives: who owns it and which session file
 * carries it.
 *
 * Records reach this daemon in two shapes. The plugin shape (Paseo 0.18.1,
 * e.g. `omo-mcp`) keeps the session file inside `plugin:{version,data:{sessionFile}}`
 * envelopes in both `runtimeInfo.sessionId` and `persistence.sessionId`, with a
 * copy at `persistence.metadata.pluginProviderPersistence.data.sessionFile`.
 * Paseo's Pi provider (`omo-native`) stores a bare UUID in
 * `runtimeInfo.sessionId` and the file itself in `persistence.nativeHandle`.
 * All resolve to the same session-id suffix and the same on-disk store, so
 * everything downstream reads one shape.
 */
export type AgentOrigin = {
  provider: string | null;
  cwd: string | null;
  sessionId: string | null;
  sessionFile?: string;
};

export type LocateQuery = {
  agentId?: string | undefined;
  cwd?: string | undefined;
  sessionId?: string | undefined;
  runId?: string | undefined;
  taskId?: string | undefined;
};

/**
 * The one door between this plugin's UI surfaces and the provider that owns an
 * agent's session.
 *
 * Every method reads the store the provider already writes, so no disk format
 * is copied here and no RPC schema changes with a provider swap. `session` is
 * the identity every other agent-scoped method starts from; `dagRows` takes an
 * already-resolved origin because its callers log and dedupe by session id.
 */
export interface AgentSessionSource {
  session(agentId: string): Promise<AgentOrigin>;
  dagSnapshot(agentId: string): Promise<AgentDagSnapshotPayload>;
  dagRows(origin: AgentOrigin, sinceMs: number): Promise<DagRow[]>;
  listSessions(cwd: string): Promise<DagSession[]>;
  listProjects(): Promise<DagProject[]>;
  locate(query: LocateQuery): Promise<LocateDagPayload>;
  appendTimeline(
    agentId: string,
    item: Omit<PluginTimelineItem, "pluginId">,
    context: PluginHookContext,
  ): Promise<void>;
}

const NO_ORIGIN: AgentOrigin = { provider: null, cwd: null, sessionId: null };

const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

/** `2026-09-15T00-00-00_<id>.jsonl` → `<id>`; a name without a stamp is the id. */
function sessionIdOfFile(file: string): string {
  const name = basename(file).replace(/\.jsonl$/i, "");
  const underscore = name.indexOf("_");
  return underscore >= 0 ? name.slice(underscore + 1) : name;
}

/** The plugin envelope keeps the session file inside `sessionId`'s `data`. */
function sessionFileFromRuntime(runtimeSessionId: string): string | null {
  const brace = runtimeSessionId.indexOf("{");
  if (brace < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(runtimeSessionId.slice(brace)) as unknown;
  } catch {
    return null;
  }
  const file = (parsed as { data?: { sessionFile?: unknown } } | null)?.data?.sessionFile;
  return typeof file === "string" ? file : null;
}

type AgentRecord = {
  provider?: unknown;
  cwd?: unknown;
  runtimeInfo?: { sessionId?: unknown };
  persistence?: {
    nativeHandle?: unknown;
    sessionId?: unknown;
    metadata?: { pluginProviderPersistence?: { data?: { sessionFile?: unknown } } };
  };
};

/**
 * A durable session handle is a file path; other providers' handles are opaque
 * ids (opencode's `ses_…`), and reading one as a file name invents a session.
 */
function isSessionFilePath(handle: string | null): handle is string {
  return handle !== null && isAbsolute(handle) && /\.jsonl$/i.test(handle);
}

function originOf(record: AgentRecord): AgentOrigin {
  const provider = text(record.provider);
  const cwd = text(record.cwd);
  // Identity is resolved only for the providers this adapter serves. Every
  // other provider keeps the old answer of "no OmO session", which the surfaces
  // already render as an empty success.
  const served = supportsCapability(provider, "dag");
  const runtime = typeof record.runtimeInfo?.sessionId === "string" ? record.runtimeInfo.sessionId : null;
  const envelopeFile = runtime === null ? null : sessionFileFromRuntime(runtime);
  // Metadata carries the same path as the runtime envelope; it is a fallback
  // for records whose envelopes are missing or malformed, not a second truth.
  const metadataFile = text(record.persistence?.metadata?.pluginProviderPersistence?.data?.sessionFile);
  const metadata = isSessionFilePath(metadataFile) ? metadataFile : null;
  const nativeHandle = text(record.persistence?.nativeHandle);
  const sessionFile = envelopeFile ?? metadata ?? (served && isSessionFilePath(nativeHandle) ? nativeHandle : null);
  if (sessionFile !== null) {
    const id = sessionIdOfFile(sessionFile);
    return { provider, cwd, sessionId: id.length > 0 ? id : null, sessionFile };
  }
  // A runtime id with no envelope is Pi's bare UUID. An envelope that failed to
  // parse is not an id: the reader returns "unresolved" for it, and handing the
  // raw envelope to the store would point every read at nothing.
  if (served && runtime !== null && !runtime.includes("{")) return { provider, cwd, sessionId: runtime };
  return { provider, cwd, sessionId: null };
}

/**
 * The daemon's record for one agent.
 *
 * Records are written by atomic rename, so an absent file is the only benign
 * failure; an unreadable or unparseable one is a real error and is reported,
 * because treating it as "unknown agent" empties every surface for that chat.
 */
async function readAgentRecord(agentId: string): Promise<AgentRecord | null> {
  const agentsDir = join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "agents");
  let groups: string[];
  try {
    groups = await readdir(agentsDir);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw invalidRecord("agents directory", { path: agentsDir, cause: error });
  }
  for (const group of groups) {
    const record = (await readJson(join(agentsDir, group, `${agentId}.json`))) as AgentRecord | null;
    if (record) return record;
  }
  return null;
}

async function sessionOf(agentId: string): Promise<AgentOrigin> {
  const record = await readAgentRecord(agentId);
  return record === null ? { ...NO_ORIGIN } : originOf(record);
}

export const agentSessionSource: AgentSessionSource = {
  session: sessionOf,

  async dagSnapshot(agentId) {
    const origin = await sessionOf(agentId);
    if (origin.cwd === null || origin.sessionId === null) return { sessionId: null, runs: [], tasks: [] };
    return getDagSnapshot({ cwd: origin.cwd, sessionId: origin.sessionId });
  },

  async dagRows(origin, sinceMs) {
    if (origin.cwd === null || origin.sessionId === null) return [];
    return readRows(origin.cwd, origin.sessionId, sinceMs);
  },

  async listSessions(cwd) {
    return listDagSessions({ cwd });
  },

  async listProjects() {
    return (await readProjects()).projects;
  },

  async locate(query) {
    let cwd = query.cwd;
    let sessionId = query.sessionId;
    if (query.agentId !== undefined && (cwd === undefined || sessionId === undefined)) {
      const origin = await sessionOf(query.agentId);
      cwd = cwd ?? origin.cwd ?? undefined;
      sessionId = sessionId ?? origin.sessionId ?? undefined;
    }
    if (cwd === undefined) {
      return { destination: null, reason: "This conversation has no recorded OmO workspace yet." };
    }
    return locateDagDestination({
      cwd,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(query.runId === undefined ? {} : { runId: query.runId }),
      ...(query.taskId === undefined ? {} : { taskId: query.taskId }),
    });
  },

  async appendTimeline(agentId, item, context) {
    await context.paseo.agents.ref(agentId).timeline.append(item);
  },
};

/** `dag.projects`: the global surface has no workspace, so the daemon lists them. */
export async function listProjects(): Promise<{ projects: DagProject[] }> {
  return { projects: await agentSessionSource.listProjects() };
}
