import type { RpcInput } from "@getpaseo/plugin";
import {
  getSnapshotRpc,
  listSessionsRpc,
  type DagSessionsPayload,
  type DagSnapshotPayload,
} from "../../shared/dag.js";
import { locateDagRpc, type LocateDagPayload } from "../../shared/navigate.js";
import { agentSessionSource } from "../provider/session-source.js";
import { getDagSnapshot } from "./dag-store.js";

export async function listSessions(input: RpcInput<typeof listSessionsRpc>): Promise<DagSessionsPayload> {
  return { sessions: await agentSessionSource.listSessions(input.cwd) };
}

export async function getSnapshot(input: RpcInput<typeof getSnapshotRpc>): Promise<DagSnapshotPayload> {
  return getDagSnapshot({ cwd: input.cwd, sessionId: input.sessionId });
}

/**
 * Where an "Open in OmO DAG" action should land.
 *
 * A chat knows its Paseo agent, not an OmO session, so the daemon reads the
 * agent record for the workspace and session behind it and then resolves
 * ownership from there.
 */
export async function locateDag(input: RpcInput<typeof locateDagRpc>): Promise<LocateDagPayload> {
  return agentSessionSource.locate(input);
}
