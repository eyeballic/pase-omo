import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderNotice,
  type ProviderRegistration,
  type ProviderSessionSummary,
} from "@getpaseo/plugin/server/provider";
import { PROVIDER_ID, PROVIDER_LABEL } from "../../shared/ids.js";
import { type OmoLaunch, modelConfigFingerprint, resolveOmoLaunch } from "./omo-cli.js";
import { createOmoInstallation } from "./installation.js";
import { OmoProcess } from "./omo-process.js";
import {
  allThinkingOptions,
  decodeModelId,
  describe,
  encodeModelId,
  OMO_MODES,
  OmoSession,
  type OmoModelRecord,
  settledModels,
  toProviderModels,
} from "./omo-session.js";
import { agentDir, readSessionHeaders, sameCwd, sessionsDir } from "./omo-store.js";
import {
  createMcpExtensionFile,
  mapMcpServers,
  redactMcpSecrets,
  sweepStaleMcpExtensions,
  type McpExtensionFile,
} from "./mcp-injection.js";

const CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.configure",
  "session.list",
  // Whole-session footer rows (tokens, cost, tool calls, failures), published
  // from the one `get_session_stats` answer the context meter already reads.
  "session.metrics",
  "session.persistence",
  // Rewinding a conversation moves OmO's session leaf with `navigate_tree`; the
  // daemon then replays the provider history for the new branch.
  "session.revert.conversation",
  // Child sessions for `task()` runs. The daemon rejects a child whose parent
  // did not negotiate this - "Provider parent session did not negotiate
  // session.subsession" - so the subagent rows depend on it being offered here.
  "session.subsession",
  "permission",
] as const;

function log(message: string): void {
  console.log(`[omo] ${message}`);
}

/** Remove a persisted model selection when OmO no longer advertises it. */
export function sanitizeSessionModel(model: string | null | undefined, catalog: readonly OmoModelRecord[]): string | undefined {
  if (!model) return undefined;
  const parsed = decodeModelId(model);
  return parsed && catalog.some((record) => record.provider === parsed.provider && record.id === parsed.modelId)
    ? model
    : undefined;
}

/**
 * Catalog discovery needs a live OmO; spawn a short-lived one and ask it.
 *
 * `fingerprint` is the model-config identity the answer belongs to. It is
 * captured before the CLI starts and returned with the models so a caller can
 * tell whether the catalog it holds still describes the config on disk: a probe
 * that raced an edit would otherwise be stored as if it were current.
 *
 * `defaultModel` is OmO's own default, the model `get_state` reports, encoded
 * the same way catalog ids are. It is absent when that call fails or names no
 * model: the model list is still the answer, and the caller falls back to the
 * first entry.
 */
/** The OmO configuration a probe answers for: one cwd, one agent directory. */
interface ProbeScope {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

async function probeCatalog(
  launch: OmoLaunch,
  cwd: string,
  fingerprint: string | undefined,
): Promise<{
  models: OmoModelRecord[];
  fingerprint: string | undefined;
  defaultModel: string | undefined;
}> {
  const proc = new OmoProcess({
    launch,
    args: ["--mode", "rpc", "--no-session"],
    cwd,
    env: { ...(process.env as Record<string, string>), NO_COLOR: "1" },
    onEvent: () => {},
    onExit: () => {},
  });
  proc.start();
  try {
    const models = await settledModels(
      async () => (await proc.call<{ models: OmoModelRecord[] }>("get_available_models", {}, 240_000)).models ?? [],
    );
    let defaultModel: string | undefined;
    try {
      const state = await proc.call<{ model?: { provider?: unknown; id?: unknown } }>("get_state", {}, 240_000);
      const model = state?.model;
      if (model && typeof model.provider === "string" && typeof model.id === "string") {
        defaultModel = encodeModelId({ provider: model.provider, id: model.id });
      }
    } catch (error) {
      // Advisory. A probe that listed models still answers; Paseo falls back to
      // the first entry when OmO's own default cannot be read.
      log(`get_state during catalog probe failed: ${describe(error)}`);
    }
    return { models, fingerprint, defaultModel };
  } finally {
    proc.stop();
  }
}

/** Knobs a provider variant can turn on without changing the shared factory. */
export interface OmoProviderFeatures {
  /** Inject the session's `mcpServers` through a per-session MCP extension. */
  mcpInjection?: boolean;
}

/** Overrides for one registered provider variant; every field defaults to `omo`. */
export interface OmoProviderOptions {
  id?: string;
  label?: string;
  description?: string;
  capabilities?: readonly string[];
  features?: OmoProviderFeatures;
}

export function createOmoProvider(options: OmoProviderOptions = {}): ProviderRegistration {
  const id = options.id ?? PROVIDER_ID;
  const capabilities = options.capabilities ?? CAPABILITIES;
  const features = options.features ?? { mcpInjection: false };
  return {
    id,
    label: options.label ?? PROVIDER_LABEL,
    description: options.description ?? "OmO (oh-my-openagent) running as a native Paseo agent",
    icon: "icon.svg",
    installation: createOmoInstallation(),
    // The launch path alone is not a catalog identity: adding a model to OmO's
    // own config changes the answer the CLI gives without changing how the CLI
    // is invoked. Folding in the model config's fingerprint makes the key move
    // when the models do, which is what makes the daemon re-ask instead of
    // reusing a catalog that no longer matches omo.json / models.json. The id
    // prefix keeps `omo` and `omo-mcp` catalogs from sharing one cache entry.
    async getCatalogCacheKey() {
      try {
        const launch = resolveOmoLaunch();
        const fingerprint = await modelConfigFingerprint();
        return `${id}|${launch.command}|${launch.base.join(" ")}|${fingerprint}`;
      } catch {
        return undefined;
      }
    },
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      return createOmoConnection(negotiateProviderCapabilities(request.capabilities, capabilities), features);
    },
  };
}

function createOmoConnection(capabilities: readonly string[], features: OmoProviderFeatures): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, OmoSession>();
  /** The scope each live session was opened under, for its own configure calls. */
  const sessionScopes = new Map<string, ProbeScope>();
  let catalog: OmoModelRecord[] | undefined;
  /** Model-config identity the cached `catalog` was discovered under. */
  let catalogFingerprint: string | undefined;
  /** OmO's own default from the same probe as `catalog`, encoded like a catalog id. */
  let catalogDefaultModel: string | undefined;
  /** cwd and agent directory the cached `catalog` answers for. */
  let catalogScope: ProbeScope | undefined;
  let closed = false;

  // Directories a crashed run left behind are garbage no session can refer to,
  // so one sweep per connection is enough. It must not hold up the first open.
  void sweepStaleMcpExtensions().then(
    (removed) => {
      if (removed.length > 0) log(`removed ${removed.length} stale MCP extension director${removed.length === 1 ? "y" : "ies"}`);
    },
    (error: unknown) => log(`MCP extension sweep failed: ${describe(error)}`),
  );

  const emit = (event: ProviderEvent): void => {
    if (closed) return;
    for (const listener of listeners) listener(event);
  };

  const fail = (requestId: string, error: unknown): void => {
    emit({ type: "request.failed", requestId, error: { message: describe(error) } });
  };

  /**
   * The same OmO configuration: a probe run in one working directory against
   * one agent directory answers for that pair only. A session may run with its
   * own `cwd` and its own `OMO_CODING_AGENT_DIR`, so a catalog probed for the
   * daemon's environment cannot speak for it - and a model missing from the
   * wrong catalog must never be read as removed.
   */
  function sameScope(a: ProbeScope, b: ProbeScope): boolean {
    return sameCwd(a.cwd, b.cwd) && sameCwd(agentDir(a.env), agentDir(b.env));
  }

  async function ensureCatalog(scope: ProbeScope): Promise<OmoModelRecord[]> {
    const launch = resolveOmoLaunch(scope.env);
    const fingerprint = await modelConfigFingerprint(scope.env);
    if (!catalog || catalogFingerprint !== fingerprint || !catalogScope || !sameScope(catalogScope, scope)) {
      const probed = await probeCatalog(launch, scope.cwd, fingerprint);
      catalog = probed.models;
      catalogFingerprint = probed.fingerprint;
      catalogDefaultModel = probed.defaultModel;
      catalogScope = scope;
    }
    return catalog;
  }

  async function handleCatalog(input: Extract<ProviderInput, { type: "catalog" }>): Promise<void> {
    // Re-probe whenever the model config moved under us. Paseo may or may not
    // treat the changed cache key as a reason to ask again, so the provider
    // cannot rely on it: consulting the fingerprint here is what guarantees a
    // freshly started agent window lists the models OmO currently registers.
    const models = toProviderModels(await ensureCatalog({ cwd: input.cwd ?? process.cwd(), env: process.env }));
    const defaultModel =
      catalogDefaultModel !== undefined && models.some((entry) => entry.id === catalogDefaultModel)
        ? catalogDefaultModel
        : models[0]?.id;
    emit({
      type: "catalog",
      requestId: input.requestId,
      catalog: {
        models,
        modes: OMO_MODES.map((mode) => ({ ...mode })),
        thinkingOptions: allThinkingOptions(models),
        ...(defaultModel !== undefined ? { defaultModel } : {}),
        defaultMode: "default",
      },
    });
  }

  async function handleSessions(input: Extract<ProviderInput, { type: "sessions" }>): Promise<void> {
    const headers = await readSessionHeaders(sessionsDir());
    const query = input.query?.trim().toLowerCase();
    const summaries: ProviderSessionSummary[] = headers
      .filter((header) => !header.child)
      .filter((header) => (input.cwd ? sameCwd(header.cwd, input.cwd) : true))
      .filter((header) => (query ? (header.name ?? header.id).toLowerCase().includes(query) : true))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, input.limit ?? 50)
      .map((header) => ({
        persistence: { version: 1, data: { sessionFile: header.file } },
        cwd: header.cwd,
        ...(header.name ? { title: header.name } : {}),
        updatedAt: header.updatedAt,
      }));
    emit({ type: "sessions", requestId: input.requestId, sessions: summaries });
  }

  async function handleOpen(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    const launch = resolveOmoLaunch(input.config.env);
    let config = input.config;
    try {
      // Probed under the session's own scope, so the catalog is the one OmO
      // answers with for this session's cwd and agent directory.
      const models = await ensureCatalog({ cwd: config.cwd, env: { ...process.env, ...config.env } });
      const model = sanitizeSessionModel(config.model, models);
      if (config.model && !model) {
        log(`dropping stale model "${config.model}" for session ${input.sessionId}`);
        const { model: _staleModel, ...withoutModel } = config;
        config = withoutModel;
      }
    } catch (error) {
      log(`catalog check skipped for ${input.sessionId}: ${describe(error)}`);
    }
    const stored = input.persistence?.data;
    const sessionFile =
      typeof stored === "object" && stored !== null && typeof (stored as { sessionFile?: unknown }).sessionFile === "string"
        ? ((stored as { sessionFile: string }).sessionFile as string)
        : undefined;
    log(`opening session ${input.sessionId} via ${launch.origin}${sessionFile ? " (resume)" : ""}`);
    // The extension file is written from what this open request carries, never
    // from a stored record: a server injected at open time (a Hindsight hook,
    // for instance) exists only here, and a daemon restart has no earlier file
    // to reuse.
    const notices: ProviderNotice[] = [];
    let mcpExtension: McpExtensionFile | undefined;
    let mcpSecrets: string[] = [];
    if (features.mcpInjection !== false && Object.keys(config.mcpServers).length > 0) {
      // `${VAR}` resolves against the session's own environment, as OmO expands
      // nothing in an extension declaration.
      const mapping = mapMcpServers(config.mcpServers, { ...process.env, ...config.env } as Record<string, string>);
      mcpSecrets = mapping.secrets;
      mapping.skipped.forEach((skipped, index) => {
        // A server whose name is empty still needs its own id: the index is the
        // only part of the name that is unique then.
        const label = skipped.name.trim() || String(index);
        notices.push({
          id: `mcp-skip-${label}`,
          severity: "warning",
          title: `MCP server "${skipped.name}" was not injected`,
          description: skipped.reason,
        });
      });
      mapping.warnings.forEach((warning) => {
        notices.push({
          id: `mcp-warning-${warning.name}`,
          severity: "warning",
          title: `MCP server "${warning.name}": ${warning.reason}`,
        });
      });
      if (mapping.servers.length > 0) {
        try {
          mcpExtension = await createMcpExtensionFile(mapping, { sessionId: input.sessionId });
        } catch (error) {
          // A file this process cannot write costs the MCP tools, not the
          // session. The reason is redacted because a syntax-check failure
          // quotes the file, which holds the server declarations.
          log(`MCP extension for ${input.sessionId} was not written: ${redactMcpSecrets(describe(error), mcpSecrets)}`);
          notices.push({
            id: "mcp-extension-failed",
            severity: "warning",
            title: "MCP servers were not injected",
            description: "The session-scoped MCP extension could not be written; the session opened without them.",
          });
        }
      }
    }
    const session = new OmoSession({
      paseoSessionId: input.sessionId,
      launch,
      config,
      capabilities,
      features,
      ...(sessionFile ? { sessionFile } : {}),
      ...(mcpExtension ? { mcpExtension } : {}),
      ...(mcpSecrets.length > 0 ? { mcpSecrets } : {}),
      ...(notices.length > 0 ? { notices } : {}),
      emit,
      log,
      onRuntimeFailure: (message) => {
        emit({ type: "session.runtime_failed", sessionId: input.sessionId, error: { message } });
      },
    });
    sessions.set(input.sessionId, session);
    sessionScopes.set(input.sessionId, { cwd: config.cwd, env: { ...process.env, ...config.env } });
    try {
      await session.open(input.requestId, input.history);
    } catch (error) {
      sessions.delete(input.sessionId);
      await session.close();
      throw error;
    }
  }

  function requireSession(sessionId: string): OmoSession {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Unknown OmO session: ${sessionId}`);
    return session;
  }

  async function dispatch(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog":
        try {
          await handleCatalog(input);
        } catch (error) {
          fail(input.requestId, error);
        }
        return;
      case "sessions":
        try {
          await handleSessions(input);
        } catch (error) {
          fail(input.requestId, error);
        }
        return;
      case "session.open":
        try {
          await handleOpen(input);
        } catch (error) {
          fail(input.requestId, error);
        }
        return;
      case "session.prompt": {
        const session = requireSession(input.sessionId);
        if (input.prompt.input.type === "command") {
          const args = input.prompt.input.arguments.trim();
          // `compact` and `autocompact` are RPC calls, not prompt text; every
          // other command keeps the slash/dollar prompt mapping.
          if (await session.runCommand(input.prompt.input.name, args, input.prompt.clientMessageId)) return;
          const text = session.commandText(input.prompt.input.name, args);
          session.prompt(input.prompt.clientMessageId, text, [], input.prompt.delivery === "steer");
          return;
        }
        const texts: string[] = [];
        const images: Array<{ data: string; mimeType: string }> = [];
        for (const part of input.prompt.input.content) {
          if (part.type === "text") {
            texts.push(part.text);
          } else if (part.type === "image") {
            images.push({ data: part.data, mimeType: part.mimeType });
          } else if (part.type === "uploaded_file") {
            texts.push(`Attached file: ${part.path}`);
          } else if ("text" in part && typeof part.text === "string") {
            texts.push(part.text);
          } else if ("body" in part && typeof part.body === "string") {
            texts.push(part.body);
          }
        }
        session.prompt(input.prompt.clientMessageId, texts.join("\n\n"), images, input.prompt.delivery === "steer");
        return;
      }
      case "session.interrupt":
        try {
          await requireSession(input.sessionId).interrupt();
          emit({ type: "request.completed", requestId: input.requestId });
        } catch (error) {
          fail(input.requestId, error);
        }
        return;
      case "session.configure":
        try {
          let changes = input.changes;
          if (changes.model) {
            try {
              // The session's own scope, not the daemon's: a model this session
              // can reach may simply be absent from the daemon's catalog.
              const scope = sessionScopes.get(input.sessionId) ?? { cwd: process.cwd(), env: process.env };
              const models = await ensureCatalog(scope);
              if (!sanitizeSessionModel(changes.model, models)) {
                log(`ignoring stale model "${changes.model}" on configure`);
                const { model: _staleModel, ...withoutModel } = changes;
                changes = withoutModel;
              }
            } catch (error) {
              log(`catalog check skipped on configure: ${describe(error)}`);
            }
          }
          await requireSession(input.sessionId).configure(changes);
          emit({ type: "request.completed", requestId: input.requestId });
        } catch (error) {
          fail(input.requestId, error);
        }
        return;
      case "session.permission":
        requireSession(input.sessionId).respondToPermission(input.permissionId, input.response);
        return;
      case "session.close": {
        const session = sessions.get(input.sessionId);
        sessions.delete(input.sessionId);
        // Awaiting is what makes the temp extension stay until the child that
        // reads it is gone, and what lets a caller rely on its removal.
        await session?.close();
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.revert":
        try {
          if (input.scope !== "conversation") {
            throw new Error(`OmO cannot rewind ${input.scope}`);
          }
          await requireSession(input.sessionId).revert(input.token);
          emit({ type: "request.completed", requestId: input.requestId });
        } catch (error) {
          fail(input.requestId, error);
        }
        return;
      case "session.archive":
      case "session.unarchive":
        emit({ type: "request.failed", requestId: input.requestId, error: { message: "Not supported by OmO" } });
        return;
      default:
        return;
    }
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("OmO provider connection is closed");
      if (input.type !== "session.open" && "sessionId" in input && !sessions.has(input.sessionId)) {
        throw new Error(`Unknown OmO session: ${input.sessionId}`);
      }
      // An unsupported rewind scope is answered in dispatch, so it fails the
      // request instead of throwing out of the send call.
      const unsupportedRewind =
        input.type === "session.revert" && input.scope !== "conversation";
      if (!unsupportedRewind) requireProviderCapabilities(capabilities, input);
      queueMicrotask(() => {
        if (closed) return;
        void dispatch(input).catch((error: unknown) => log(`dispatch failed: ${describe(error)}`));
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      const open = [...sessions.values()];
      sessions.clear();
      await Promise.all(open.map((session) => session.close()));
      listeners.clear();
    },
  };
}
