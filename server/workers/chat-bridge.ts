import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { z } from "zod";
import { PLUGIN_ID } from "../../shared/ids.js";
import { cancelWorkerRpc, getWorkerRpc, launchWorkersRpc, listWorkersRpc, WorkerItemSpecSchema } from "../../shared/workers.js";

const text = z.string().min(1);
export const WorkerRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("launch"), repoRoot: text, workers: z.array(WorkerItemSpecSchema).min(1) }).strict(),
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("cancel"), workerId: text }).strict(),
  z.object({ action: z.literal("get"), workerId: text }).strict(),
]);
export type WorkerRequest = z.input<typeof WorkerRequestSchema>;
export type WorkerOwner = { sessionId: string } | { agentId: string; workspaceId: string };
export interface RpcPeer {
  connect(): Promise<void>;
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
  close(): Promise<void>;
}
export interface BridgeOptions {
  /** Paseo data directory, not the user's home directory. */
  home?: string;
  url?: string;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
  createPeer?: (url: string, timeoutMs: number) => RpcPeer;
}
export class BridgeError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BridgeError";
  }
}
const MetadataSchema = z.object({
  id: text, workspaceId: text.optional(), provider: z.string(),
  runtimeInfo: z.object({ sessionId: z.string().optional() }).nullish(),
  persistence: z.object({ sessionId: z.string().optional() }).nullish(),
  config: z.object({ model: text.optional() }).optional(),
});
type Metadata = z.infer<typeof MetadataSchema>;
/** Both OmO providers share one on-disk session store; only these may own workers. */
const SESSION_PROVIDERS = new Set(["omo", "omo-mcp"]);

/** The legacy `plugin:` envelope keeps the session file inside the session id. */
function envelopeSessionFile(sessionId: string): string | null {
  if (!sessionId.startsWith("plugin:")) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(sessionId.slice("plugin:".length)) as unknown; }
  catch { return null; }
  const file = (parsed as { data?: { sessionFile?: unknown } } | null)?.data?.sessionFile;
  return typeof file === "string" && file.length > 0 ? file : null;
}

/** `2026-09-15T00-00-00_<id>.jsonl` → `<id>`; a name without a stamp is the id. */
function sessionIdOfFile(file: string): string {
  const name = basename(file).replace(/\.jsonl$/i, "");
  const underscore = name.indexOf("_");
  return underscore >= 0 ? name.slice(underscore + 1) : name;
}

/** One session identity in both stored shapes: a raw id, or an envelope file. */
type SessionIdentity = { id: string; file: string | null };
function sessionIdentity(sessionId: string): SessionIdentity {
  const file = envelopeSessionFile(sessionId);
  return file === null ? { id: sessionId, file: null } : { id: sessionIdOfFile(file), file };
}

async function readAgentRecords(home: string): Promise<Array<{ fileName: string; metadata: Metadata }>> {
  const root = join(home, "agents");
  const directories = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new BridgeError("SESSION_MAPPING", `No persisted Paseo agents under ${root}`);
    throw error;
  });
  const records: Array<{ fileName: string; metadata: Metadata }> = [];
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    for (const file of await readdir(join(root, directory.name), { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const metadata = MetadataSchema.parse(JSON.parse(await readFile(join(root, directory.name, file.name), "utf8")));
      records.push({ fileName: file.name, metadata });
    }
  }
  return records;
}

export async function resolveSessionOwner(home: string, sessionId: string) {
  text.parse(sessionId);
  const wanted = sessionIdentity(sessionId);
  const matches: Metadata[] = [];
  // Directory order and timestamps have no authority over session ownership.
  for (const { metadata } of await readAgentRecords(home)) {
    if (!SESSION_PROVIDERS.has(metadata.provider)) continue;
    const identities = [metadata.runtimeInfo?.sessionId, metadata.persistence?.sessionId]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map(sessionIdentity);
    if (identities.some(identity => identity.id === wanted.id || (wanted.file !== null && identity.file === wanted.file))) matches.push(metadata);
  }
  const [match] = matches;
  if (matches.length !== 1 || !match) throw new BridgeError("SESSION_MAPPING", `Expected one persisted OmO agent for the exact session; found ${matches.length}`);
  if (!match.workspaceId) throw new BridgeError("SESSION_MAPPING", "Matched agent has no workspaceId");
  return { agentId: match.id, workspaceId: match.workspaceId, model: match.config?.model };
}

/** Env identity names the record directly; the persisted workspace must agree. */
export async function resolveAgentOwner(home: string, agentId: string, workspaceId: string) {
  text.parse(agentId);
  text.parse(workspaceId);
  const record = (await readAgentRecords(home)).find(entry => entry.fileName === `${agentId}.json` && entry.metadata.id === agentId);
  if (!record) throw new BridgeError("SESSION_MAPPING", `No persisted OmO agent named ${agentId} under ${join(home, "agents")}`);
  if (record.metadata.workspaceId !== workspaceId) throw new BridgeError("SESSION_MAPPING", `Persisted agent ${agentId} belongs to another workspace`);
  return { agentId, workspaceId, model: record.metadata.config?.model };
}

export async function resolveDaemonUrl(home: string, explicit?: string): Promise<string> {
  let endpoint = explicit;
  if (endpoint === undefined) {
    const config = z.object({ daemon: z.object({ listen: text.optional() }).optional() })
      .parse(JSON.parse(await readFile(join(home, "config.json"), "utf8")));
    endpoint = config.daemon?.listen ?? "127.0.0.1:6767";
    // A persisted listen may name several addresses; this home answers on the first.
    endpoint = endpoint.split(",")[0]?.trim() || endpoint;
  }
  if (/^\d+$/.test(endpoint)) endpoint = `127.0.0.1:${endpoint}`;
  if (!/^(wss?|https?):\/\//.test(endpoint)) endpoint = `ws://${endpoint}`;
  let url: URL;
  try { url = new URL(endpoint); }
  catch { throw new BridgeError("ENDPOINT", "Invalid daemon TCP endpoint; supply --url ws://host:port/ws"); }
  if (url.username || url.password || url.search || url.hash || !["ws:", "wss:", "http:", "https:"].includes(url.protocol)) {
    throw new BridgeError("ENDPOINT", "Use a TCP URL without credentials, query, or fragment; authentication uses PASEO_PASSWORD");
  }
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (url.hostname === "[::]") url.hostname = "[::1]";
  if (url.pathname === "/") url.pathname = "/ws";
  return url.toString();
}

function defaultPeer(url: string, timeoutMs: number): RpcPeer {
  return new DaemonClient({
    url, clientId: `omo-workers-${randomUUID()}`, clientType: "cli",
    connectTimeoutMs: timeoutMs, reconnect: { enabled: false },
    ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}),
  });
}

async function bounded<T>(operation: () => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new BridgeError("ABORTED", "Paseo workers request aborted");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BridgeError("TIMEOUT", "Paseo workers request timed out; its backend outcome may be unknown")), timeoutMs);
    abort = () => reject(new BridgeError("ABORTED", "Paseo workers request aborted; its backend outcome may be unknown"));
    signal?.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([operation(), interrupted]); }
  finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

export async function invokeWorkers(request: WorkerRequest, owner: WorkerOwner, options: BridgeOptions = {}): Promise<unknown> {
  const parsed = WorkerRequestSchema.parse(request);
  const timeoutMs = z.number().int().min(1).max(300_000).parse(options.timeoutMs ?? 30_000);
  const home = options.home ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  if (options.signal?.aborted) throw new BridgeError("ABORTED", "Paseo workers request aborted");
  let resolved: { agentId: string; workspaceId: string; model?: string | undefined };
  if ("sessionId" in owner) {
    resolved = await resolveSessionOwner(home, owner.sessionId);
  } else {
    const identity = z.object({ agentId: text, workspaceId: text }).strict().parse(owner);
    resolved = await resolveAgentOwner(home, identity.agentId, identity.workspaceId);
  }
  const identity = { agentId: resolved.agentId, workspaceId: resolved.workspaceId };
  const contract = { launch: launchWorkersRpc, list: listWorkersRpc, cancel: cancelWorkerRpc, get: getWorkerRpc }[parsed.action];
  const input = contract.input.parse(parsed.action === "launch"
    ? { ...identity, repoRoot: parsed.repoRoot, workers: parsed.workers.map(worker => ({
        ...worker,
        ...(!worker.model && "model" in resolved && resolved.model ? { model: resolved.model } : {}),
      })) }
    : { ...identity, ...("workerId" in parsed ? { workerId: parsed.workerId } : {}) });
  const url = await resolveDaemonUrl(home, options.url);
  if (options.signal?.aborted) throw new BridgeError("ABORTED", "Paseo workers request aborted");
  const peer = (options.createPeer ?? defaultPeer)(url, timeoutMs);
  let finished = false;
  let failure: BridgeError | undefined;
  let output: unknown;
  try {
    output = await bounded(async () => {
      await peer.connect();
      // Never send a mutating RPC after an aborted or timed-out connection.
      if (finished || options.signal?.aborted) throw new BridgeError("ABORTED", "Request ended before connection completed");
      return contract.output.parse(await peer.invokePluginRpc(PLUGIN_ID, contract.name, input));
    }, timeoutMs, options.signal);
  } catch (error) {
    failure = error instanceof BridgeError ? error : new BridgeError("RPC_FAILED", "Paseo workers RPC failed", { cause: error });
  }
  finished = true;
  try { await bounded(() => peer.close(), Math.min(timeoutMs, 5_000)); }
  catch (error) {
    throw new BridgeError("CLEANUP_FAILED", failure ? "Paseo workers request and connection cleanup failed" : "Paseo connection cleanup failed", { cause: new AggregateError(failure ? [failure, error] : [error]) });
  }
  if (failure) throw failure;
  return output;
}

export function bridgeErrorJson(error: unknown) {
  return { error: { code: error instanceof BridgeError ? error.code : "INVALID_REQUEST", message: error instanceof BridgeError ? error.message : "Invalid workers request or persisted Paseo metadata" } };
}
