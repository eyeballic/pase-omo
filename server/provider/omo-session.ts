import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ProviderCommand,
  ProviderConfigState,
  ProviderEvent,
  ProviderModel,
  ProviderMetric,
  ProviderNotice,
  ProviderPermissionResponse,
  ProviderSessionConfig,
  ProviderSetting,
  ProviderThinkingOption,
  ProviderTimelineItem,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import type { ApprovalResponse, PendingApprovalRequest } from "../../shared/approval.js";
import { omoSessionRegistry } from "./session-registry.js";
import type { OmoLaunch } from "./omo-cli.js";
import { createMcpExtensionFile, type McpExtensionFile, mapMcpServers, redactMcpSecrets } from "./mcp-injection.js";
import {
  type SessionStats,
  type TurnStep,
  type TurnStepUsage,
  type TurnTiming,
  mergeTimeIntervals,
  sessionMetrics,
  turnMetrics,
} from "./omo-metrics.js";
import { type OmoEvent, OmoProcess } from "./omo-process.js";
import { todoItems, toolCallDetail, toolResultText } from "./tool-detail.js";
import { finalTodoPublication, holdTodo, type TodoPublishItem } from "./todo-publish.js";
import { lastPublishedTodo, rememberPublishedTodo } from "./todo-memory.js";
import { readTaskRecords, taskChildEvents, type TaskState } from "./task-watch.js";
import { type UserMessageIdentity, visibleTimelineItems } from "./text-wrap.js";

type Json = Record<string, unknown>;

const STREAM_FLUSH_MS = 60;

/** Longest `open()`/`resume()` waits for injected MCP servers to connect. */
export const MCP_CONNECT_TIMEOUT_MS = 15_000;

/** Spacing of `get_loaded_surfaces` reads while the connect window is open. */
const MCP_CONNECT_POLL_MS = 250;

/**
 * How long a suspend waits for the old child to exit before moving on. `stop()`
 * closes stdin and kills after its own backstop, so this only bounds the case
 * where the process is already unreachable.
 */
const PROCESS_EXIT_GRACE_MS = 5_000;
// Paseo times out a reload's session.close reply after 3 s; stop() sends SIGTERM after 1.5 s.
export const CLOSE_EXIT_WAIT_MS = 2_500;

/**
 * How often the task records on disk are re-read.
 *
 * Fast while a turn is running, because that is when subagents are spawned and
 * a live row is worth having; slow otherwise, because a background task can
 * outlive the turn that started it and still deserves its closing status.
 */
const TASK_POLL_ACTIVE_MS = 2_000;
const TASK_POLL_IDLE_MS = 15_000;

/**
 * How many submitted prompts may wait for OmO to name their entry. Prompts are
 * acknowledged within the same turn, so this only bounds a prompt whose child
 * died before persisting.
 */
const USER_ECHO_LIMIT = 16;

function withTimeout(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Thinking levels OmO understands, ordered from cheapest to most expensive. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const OMO_MODES = [
  { id: "default", label: "Ask", description: "OmO asks before risky tool calls" },
  { id: "auto", label: "Auto-approve", description: "Pre-approve tool calls", isUnattended: true },
] as const;

export interface OmoModelRecord {
  id: string;
  name?: string;
  provider: string;
  api?: string;
  reasoning?: boolean;
  contextWindow?: number;
  supportedThinkingLevels?: string[];
}

export interface OmoStateRecord {
  model?: { id: string; provider: string; name?: string; contextWindow?: number };
  thinkingLevel?: string;
  fastMode?: boolean;
  /** Effective value for this session; `set_auto_compaction` changes it only here. */
  autoCompactionEnabled?: boolean;
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  cwd?: string;
}

export interface OmoCommandRecord {
  name: string;
  description?: string;
  syntax?: string;
  source?: string;
}

/** Commands Paseo shows that OmO does not list in `get_commands`. */
const BUILTIN_COMMANDS: readonly ProviderCommand[] = [
  { name: "compact", description: "Compact the conversation", kind: "command" },
  { name: "autocompact", description: "Toggle automatic compaction", kind: "command" },
];

/** A skill row is named `skill:<name>` and is invoked with `$<name>`. */
function skillBaseName(record: OmoCommandRecord): string | undefined {
  const isSkill = record.syntax === "dollar" || record.source === "skill" || record.name.startsWith("skill:");
  return isSkill ? record.name.replace(/^skill:/, "") : undefined;
}

/** The Paseo command list for one OmO `get_commands` reply. */
export function toProviderCommands(
  records: readonly OmoCommandRecord[],
  log?: (message: string) => void,
): ProviderCommand[] {
  const rows: ProviderCommand[] = [];
  const published = new Set<string>();
  const logged = new Set<string>();
  for (const record of records) {
    const base = skillBaseName(record);
    const name = base ?? record.name;
    if (!name) continue;
    if (published.has(name)) {
      if (!logged.has(name)) {
        logged.add(name);
        log?.(`command ${name} published once: duplicate ${record.name} ignored`);
      }
      continue;
    }
    published.add(name);
    rows.push({
      name,
      description: record.description ?? `OmO ${name}`,
      kind: base === undefined ? "command" : "skill",
    });
  }
  for (const command of BUILTIN_COMMANDS) {
    if (published.has(command.name)) continue;
    published.add(command.name);
    rows.push(command);
  }
  return rows;
}

/**
 * The OmO prompt text a Paseo command invocation becomes.
 *
 * A skill is listed as `skill:<name>` by OmO and reached with `$<name>` or
 * `/skill:<name>`. An explicit `skill:` (or OmO's own `$name`) therefore always
 * asks for the skill, even where a slash command shares its base name. Any other
 * name follows the kind `toProviderCommands` published, so the row the user sees
 * is the row that runs: an ambiguous base name published as a command stays
 * `/name`.
 */
export function promptCommand(records: readonly OmoCommandRecord[], name: string, args: string): string {
  const trimmed = name.trim();
  // `$name` is OmO's own skill syntax; a `skill:` prefix names one explicitly.
  const dollar = trimmed.startsWith("$");
  const prefixed = trimmed.replace(/^[$/]/, "");
  const explicitSkill = dollar || prefixed.startsWith("skill:");
  const base = prefixed.replace(/^skill:/, "");
  const skill = explicitSkill || publishedKind(records, base) === "skill";
  const marker = skill ? `$${base}` : `/${base}`;
  const rest = args.trim();
  return rest ? `${marker} ${rest}` : marker;
}

/** The kind the command list publishes for a base name: the first row wins. */
function publishedKind(records: readonly OmoCommandRecord[], base: string): "command" | "skill" {
  for (const record of records) {
    const recordBase = skillBaseName(record);
    if ((recordBase ?? record.name) !== base) continue;
    return recordBase === undefined ? "command" : "skill";
  }
  return "command";
}

/** Paseo model ids are flat strings; OmO addresses a model by provider + id. */
export function encodeModelId(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

export function decodeModelId(value: string): { provider: string; modelId: string } | undefined {
  const index = value.indexOf("/");
  if (index <= 0 || index === value.length - 1) return undefined;
  return { provider: value.slice(0, index), modelId: value.slice(index + 1) };
}

/** OmO API adapters whose models offer a service tier (`-fast` sibling). */
export const SERVICE_TIER_APIS = new Set(["openai-responses", "openai-codex-responses"]);

/**
 * True when the active model can switch service tier: OmO offers the toggle only
 * for an API that carries it and a `-fast` sibling under the same provider
 * (its own `findFastModel` + `supportsServiceTier` check).
 */
export function serviceTierSupported(
  records: readonly OmoModelRecord[],
  activeModelId: string | undefined,
): boolean {
  if (!activeModelId) return false;
  const record = records.find((candidate) => encodeModelId(candidate) === activeModelId);
  if (!record || !record.api || !SERVICE_TIER_APIS.has(record.api)) return false;
  const fastId = encodeModelId({ provider: record.provider, id: `${record.id}-fast` });
  return records.some((candidate) => encodeModelId(candidate) === fastId);
}

export function toProviderModels(records: readonly OmoModelRecord[]): ProviderModel[] {
  return records.map((record) => {
    const levels = (record.supportedThinkingLevels ?? []).filter((level) =>
      (THINKING_LEVELS as readonly string[]).includes(level),
    );
    const thinkingOptions: ProviderThinkingOption[] = levels.map((level) => ({ id: level, label: thinkingLabel(level) }));
    return {
      id: encodeModelId(record),
      label: record.name ?? record.id,
      ...(record.contextWindow ? { contextWindowMaxTokens: record.contextWindow } : {}),
      ...(thinkingOptions.length > 0 ? { thinkingOptions } : {}),
    };
  });
}

export function thinkingLabel(level: string): string {
  if (level === "off") return "Off";
  return level.charAt(0).toUpperCase() + level.slice(1);
}

export function allThinkingOptions(models: readonly ProviderModel[]): ProviderThinkingOption[] {
  const seen = new Set<string>();
  for (const model of models) for (const option of model.thinkingOptions ?? []) seen.add(option.id);
  return THINKING_LEVELS.filter((level) => seen.has(level)).map((level) => ({ id: level, label: thinkingLabel(level) }));
}

/**
 * Ask OmO for its models until the list holds still.
 *
 * Extensions such as the CPA plugin register their providers asynchronously,
 * a few hundred milliseconds after the RPC channel answers. The first
 * `get_available_models` reply can therefore carry only the static models.json
 * entries (measured: 3 models, then 103 a quarter second later), and caching
 * that first answer is what left new agents with an almost empty model picker.
 *
 * The answer is trusted only after it has stopped changing for
 * `stablePolls` consecutive replies, and the result is the union of every
 * reply seen. Both halves matter: a registration that lands after an
 * earlier answer of the same size is still caught because only the change
 * matters, not the size, and a reply that momentarily drops a provider cannot
 * shrink the answer or end the wait early. A late registration that never
 * lands inside the window is still bounded by `maxAttempts` so a probe cannot
 * hang forever.
 */
export async function settledModels(
  fetchModels: () => Promise<OmoModelRecord[]>,
  options: { intervalMs?: number; stablePolls?: number; maxAttempts?: number } = {},
): Promise<OmoModelRecord[]> {
  const intervalMs = options.intervalMs ?? 250;
  const stablePolls = options.stablePolls ?? 3;
  const maxAttempts = options.maxAttempts ?? 24;
  const seen = new Map<string, OmoModelRecord>();
  let signature = "";
  let unchanged = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const next = await fetchModels();
    let grew = false;
    for (const record of next) {
      const key = encodeModelId(record);
      if (!seen.has(key)) {
        seen.set(key, record);
        grew = true;
      }
    }
    const nextSignature = [...seen.keys()].sort().join("\n");
    if (grew || nextSignature !== signature) {
      signature = nextSignature;
      unchanged = 0;
    } else {
      unchanged += 1;
    }
    if (unchanged >= stablePolls) break;
    if (attempt < maxAttempts - 1) await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
  return [...seen.values()];
}

/**
 * Env var carrying this client's RPC capabilities to the OmO child, comma
 * separated.
 */
const RPC_CLIENT_CAPABILITIES_ENV = "SENPI_RPC_CLIENT_CAPABILITIES";

/**
 * OmO sends `extension_ui_request{method:"question"}` only to a client that
 * advertised it; a client that stays quiet gets the old behaviour, where a
 * question never reaches the UI at all.
 *
 * Confirmations and selections are not gated, which is why those always worked
 * while the panel's question branch sat waiting for an event that could not
 * arrive. Advertising is additive and idempotent: a capability list set by the
 * environment keeps everything it already asked for.
 */
export function withQuestionCapability(existing: string | undefined): string {
  const advertised = (existing ?? "")
    .split(",")
    .map((capability) => capability.trim())
    .filter((capability) => capability.length > 0);
  return advertised.includes("question")
    ? advertised.join(",")
    : [...advertised, "question"].join(",");
}

/** One OmO question as Paseo's question card answers it: keyed by `header`. */
export interface FormQuestion {
  id: string;
  header: string;
  labels: string[];
  multiSelect: boolean;
}

/**
 * Paseo draws a `kind: "question"` permission with its own question card, built
 * from `request.input.questions` in Claude's AskUserQuestion shape, and ignores
 * `actions` for that kind. Without this input the card had nothing to show and
 * no way to answer. The card keys answers by header, so headers are made unique.
 */
export function questionForm(questions: readonly Json[], allowOther = true) {
  const seen = new Set<string>();
  const form: FormQuestion[] = [];
  const cards = questions.map((q, index) => {
    const base = typeof q.header === "string" && q.header.trim() ? q.header.trim() : `Question ${index + 1}`;
    let header = base;
    for (let n = 2; seen.has(header); n++) header = `${base} (${n})`;
    seen.add(header);
    const options = (Array.isArray(q.options) ? q.options : []).flatMap((option) => {
      if (typeof option !== "object" || option === null) return [];
      const { label, description } = option as Json;
      if (typeof label !== "string") return [];
      return [typeof description === "string" ? { label, description } : { label }];
    });
    const multiSelect = q.multiSelect === true;
    form.push({
      id: typeof q.id === "string" ? q.id : "answer",
      header,
      labels: options.map((option) => option.label),
      multiSelect,
    });
    return { question: String(q.question ?? header), header, options, multiSelect, allowOther };
  });
  return { input: { questions: cards }, form };
}

/**
 * One answer from Paseo's question card in OmO's shape. The card sends a single
 * string per question: the chosen label or the typed text, or for multi-select
 * the chosen labels followed by any typed text, joined by ", ".
 */
export function parseFormAnswer(value: string, question: FormQuestion): { selected: string[]; text?: string } {
  if (question.labels.includes(value)) return { selected: [value] };
  if (!question.multiSelect) return { selected: [], text: value };
  const parts = value.split(", ");
  const selected: string[] = [];
  let start = 0;
  scan: while (start < parts.length) {
    // Longest match first, so a label that itself contains ", " stays whole.
    for (let end = parts.length; end > start; end--) {
      const label = parts.slice(start, end).join(", ");
      if (question.labels.includes(label)) {
        selected.push(label);
        start = end;
        continue scan;
      }
    }
    break;
  }
  const text = parts.slice(start).join(", ");
  return text ? { selected, text } : { selected };
}

interface PendingUi {
  method: "confirm" | "select" | "question";
  title: string;
  /** Option label per action id, for select and question. */
  optionByAction: Map<string, string>;
  /** Question key used by `extension_ui_response.answers`. */
  questionKey?: string;
  /** Every question of a question request, as Paseo's question card answers them. */
  form?: FormQuestion[];
}

/** A published user bubble whose OmO entry id has not arrived yet. */
interface PendingUserEcho {
  /** Timeline id of the bubble already published for this prompt. */
  itemId: string;
  clientMessageId: string;
  /** The text sent to OmO, which is what its entry echoes back. */
  promptText: string;
  /** The prose the bubble shows; empty when the prompt was only harness XML. */
  visibleText: string;
}

export interface OmoSessionOptions {
  paseoSessionId: string;
  launch: OmoLaunch;
  config: ProviderSessionConfig;
  /** Negotiated connection capabilities, echoed back on `session.opened`. */
  capabilities: readonly string[];
  sessionFile?: string;
  /** This session's own MCP extension file, cleaned up when the session closes. */
  mcpExtension?: McpExtensionFile;
  /** Classified credentials that must never reach a published surface. */
  mcpSecrets?: readonly string[];
  /** Mapping outcomes published once, right after `session.opened`. */
  notices?: readonly ProviderNotice[];
  emit(event: ProviderEvent): void;
  log(message: string): void;
  onRuntimeFailure(error: string): void;
}

/**
 * `import.meta.url` when the bundle kept it.
 *
 * Paseo compiles a plugin's server bundle to CJS and evaluates it, where
 * `import.meta` is an empty object: the module has no URL of its own and every
 * path relative to it has to come from elsewhere.
 */
function moduleUrl(): string | undefined {
  const url: unknown = import.meta.url;
  return typeof url === "string" && url ? url : undefined;
}

function extensionFromModuleUrl(metaUrl: string | undefined, relative: string): string | undefined {
  if (typeof metaUrl !== "string" || !metaUrl) return undefined;
  try {
    return fileURLToPath(new URL(relative, metaUrl));
  } catch {
    return undefined;
  }
}

/**
 * The workers extension that gives every OmO session the `paseo_workers` tool.
 *
 * OmO loads a TypeScript extension itself, so the source in this package is the
 * path a session normally gets. It resolves through the installed module rather
 * than a build output, which is what keeps a linked checkout and a published
 * plugin pointing at the same file. Undefined in the CJS daemon bundle, where
 * `resolveWorkersExtension` falls back to the installed config.
 */
export function workersExtensionPath(): string | undefined {
  return extensionFromModuleUrl(moduleUrl(), "../../extension/omo-tools.ts");
}

/** Self-contained ESM build of the workers extension, used only as a fallback. */
export function workersBundlePath(): string | undefined {
  return extensionFromModuleUrl(moduleUrl(), "../../.qa/thin-provider/omo-tools.mjs");
}

/** The bundle that sits beside a resolved `extension/omo-tools.ts`. */
function bundleBesideTsPath(tsPath: string): string {
  return join(dirname(dirname(tsPath)), ".qa", "thin-provider", "omo-tools.mjs");
}

/**
 * Paseo homes to look for the installed plugin in, most specific first.
 *
 * An explicit `PASEO_HOME` wins. Without one, the old
 * `PASEO_OMO_MCP_PROVIDER=on` value remains a fallback hint that tries
 * `~/.paseo-dev` before `~/.paseo`; both homes are still tried when it is
 * unset.
 */
export function workersHomeCandidates(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string[] {
  const homes: string[] = [];
  const add = (value: string | undefined): void => {
    if (value && !homes.includes(value)) homes.push(value);
  };
  add(env.PASEO_HOME);
  if (env.PASEO_OMO_MCP_PROVIDER === "on") add(join(home, ".paseo-dev"));
  add(join(home, ".paseo"));
  add(join(home, ".paseo-dev"));
  return homes;
}

/**
 * The `omo` plugin checkout a Paseo home installed, if it is this plugin.
 *
 * `config.json` is the only record that survives the CJS bundle having no
 * module URL. The manifest check keeps a different plugin that happens to be
 * installed as `omo` from being loaded as this extension.
 */
function installedOmoPath(home: string): string | undefined {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof config !== "object" || config === null) return undefined;
  const plugins = (config as Json).plugins;
  if (typeof plugins !== "object" || plugins === null) return undefined;
  const omo = (plugins as Json).omo;
  if (typeof omo !== "object" || omo === null) return undefined;
  const record = omo as Json;
  const installation =
    typeof record.installation === "object" && record.installation !== null ? (record.installation as Json) : undefined;
  const identity =
    installation && typeof installation.identity === "object" && installation.identity !== null
      ? (installation.identity as Json)
      : undefined;
  const path = typeof record.path === "string" ? record.path : undefined;
  const identityPath = typeof identity?.path === "string" ? identity.path : undefined;
  const checkout = path ?? identityPath;
  if (!checkout) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(join(checkout, "paseo-plugin.json"), "utf8")) as { id?: unknown };
    if (manifest.id !== "omo") return undefined;
  } catch {
    return undefined;
  }
  return checkout;
}

/**
 * Resolve the workers extension from installed Paseo homes, without a module URL.
 *
 * Each home's `config.json` names the checkout the daemon runs, so the extension
 * is always the one that belongs to the code the daemon loaded. The TypeScript
 * source is preferred because OmO can load it directly; a checkout whose source
 * is gone still answers with its prebuilt bundle.
 */
export function resolveWorkersExtensionFromHomes(
  homes: readonly string[],
  deps: { exists?(path: string): boolean } = {},
): string | undefined {
  const exists = deps.exists ?? existsSync;
  for (const home of homes) {
    const checkout = installedOmoPath(home);
    if (checkout === undefined) continue;
    const tsPath = join(checkout, "extension", "omo-tools.ts");
    if (exists(tsPath)) return tsPath;
    const bundlePath = join(checkout, ".qa", "thin-provider", "omo-tools.mjs");
    if (exists(bundlePath)) return bundlePath;
  }
  return undefined;
}

export interface WorkersExtensionPaths {
  tsPath?: string;
  bundlePath?: string;
}

export interface WorkersResolveOptions {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  /** Overrides the module URL; `null` models the CJS bundle's empty `import.meta`. */
  metaUrl?: string | null;
  exists?(path: string): boolean;
}

/**
 * Both workers extension files a spawn may use, resolved the CJS-safe way.
 *
 * The module URL wins when the bundle kept it, because it names this exact
 * package. The installed-home lookup is what makes the daemon path work: there
 * `import.meta` is `{}`, and only `config.json` says which checkout is running.
 */
export function resolveWorkersExtension(options: WorkersResolveOptions = {}): WorkersExtensionPaths {
  const metaUrl = options.metaUrl === undefined ? moduleUrl() : (options.metaUrl ?? undefined);
  const moduleTs = extensionFromModuleUrl(metaUrl, "../../extension/omo-tools.ts");
  const tsPath =
    moduleTs ?? resolveWorkersExtensionFromHomes(workersHomeCandidates(options.env, options.home), options);
  const moduleBundle = extensionFromModuleUrl(metaUrl, "../../.qa/thin-provider/omo-tools.mjs");
  const bundlePath = moduleBundle ?? (tsPath === undefined ? undefined : bundleBesideTsPath(tsPath));
  return {
    ...(tsPath === undefined ? {} : { tsPath }),
    ...(bundlePath === undefined ? {} : { bundlePath }),
  };
}

export interface WorkersExtensionChoice {
  tsPath?: string;
  bundlePath?: string;
  /** True once a child reported that the TypeScript extension failed to load. */
  tsLoadFailed?: boolean;
  bunAvailable?: boolean;
}

export interface WorkersExtensionDeps {
  exists?(path: string): boolean;
  build?(input: { tsPath: string; bundlePath: string }): void;
}

function buildWorkersBundle(input: { tsPath: string; bundlePath: string }): void {
  mkdirSync(dirname(input.bundlePath), { recursive: true });
  execFileSync("bun", ["build", input.tsPath, "--target", "node", "--format", "esm", "--outfile", input.bundlePath], {
    stdio: "ignore",
  });
}

/**
 * Which workers extension a spawn should receive.
 *
 * The source path is the normal answer. A recorded load failure is the only
 * reason to build the bundle, and the bundle is usable afterwards even on a
 * runtime where building is no longer possible. `tsPath` is the last resort so
 * a session always gets the tool or a file OmO will complain about, never
 * silence.
 */
export function selectWorkersExtension(
  input: WorkersExtensionChoice,
  deps: WorkersExtensionDeps = {},
): string | undefined {
  const exists = deps.exists ?? existsSync;
  const { tsPath, bundlePath } = input;
  if (tsPath !== undefined && input.tsLoadFailed !== true && exists(tsPath)) return tsPath;
  if (tsPath !== undefined && input.tsLoadFailed === true && input.bunAvailable === true && bundlePath !== undefined) {
    try {
      (deps.build ?? buildWorkersBundle)({ tsPath, bundlePath });
    } catch {
      // A build that cannot run leaves the bundle check below to decide.
    }
    if (exists(bundlePath)) return bundlePath;
  }
  if (bundlePath !== undefined && exists(bundlePath)) return bundlePath;
  return tsPath;
}

let bunOnPath: boolean | undefined;

/** Whether this host can build the fallback bundle. Checked once per process. */
function bunAvailable(): boolean {
  if (bunOnPath === undefined) {
    const name = process.platform === "win32" ? "bun.exe" : "bun";
    bunOnPath = (process.env.PATH ?? "")
      .split(delimiter)
      .filter(Boolean)
      .some((entry) => existsSync(join(entry, name)));
  }
  return bunOnPath;
}

const LOCK_STDERR = /This session is open in another process \(pid (\d+)/;

/**
 * A classified reason for an OmO child that exited, never its stderr body.
 *
 * Phase 0 C: the lock refusal is the only stderr text a user can act on, and it
 * is rewritten to a fixed sentence. Everything else is reduced to the exit
 * code, because the child's stderr can carry MCP credentials that arrived
 * through its command line.
 */
export function runtimeFailureMessage(code: number | null, stderr: string): string {
  const lock = LOCK_STDERR.exec(stderr);
  if (lock) return `This session is open in another process (pid ${lock[1]}); close it there and reopen.`;
  return `OmO exited with code ${code ?? "null"}`;
}

/** Rewrite every string inside a value, keeping the shape everything else has. */
function redactStrings<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((entry) => redactStrings(entry, redact)) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = redactStrings(entry, redact);
    return out as T;
  }
  return value;
}

/**
 * One Paseo session backed by one `omo --mode rpc` child.
 *
 * OmO streams cumulative-free deltas; Paseo wants complete snapshots per
 * timeline item id, so this class keeps the running text per item and republishes
 * the whole item, throttled while streaming and flushed on every boundary.
 */
export class OmoSession {
  proc: OmoProcess;
  private readonly options: OmoSessionOptions;
  private config: ProviderSessionConfig;
  private models: ProviderModel[] = [];
  private modelRecords: OmoModelRecord[] = [];
  private state: OmoStateRecord = {};
  private commands: OmoCommandRecord[] = [];

  private turnSeq = 0;
  private messageSeq = 0;
  /** Random tag that keeps generated ids distinct from an earlier instance on the same session file. */
  private instanceTag: string | undefined;
  /** True once this conversation carries any visible user or assistant message. */
  private hasMessages = false;
  /** How many `/compact`/`/autocompact` invocations this session has run. */
  private commandSeq = 0;
  /** How many compactions have started, so each pair of rows has its own id. */
  private compactionSeq = 0;
  /** Id of the compaction row still waiting for its `compaction_end`. */
  private compactionItemId: string | undefined;
  private activeTurnId: string | null = null;
  private readonly textBuffers = new Map<string, string>();
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly toolCalls = new Map<string, { name: string; args: unknown }>();
  private readonly pendingUi = new Map<string, PendingUi>();
  /** User bubbles published before OmO named the entry that stored them. */
  private readonly pendingUserEchoes: PendingUserEcho[] = [];
  /** Rendered content of the last todo card published for this session. */
  private lastTodoSignature: string | undefined;
  /** Latest list seen this turn, drawn once when the turn ends. */
  private pendingTodoItems: TodoPublishItem[] | undefined;
  /** Finished-turn list waiting for the turn-ended hook to draw it. */
  private todoCardReady: TodoPublishItem[] | undefined;
  private readonly unregisterSession: () => void;
  private closed = false;
  /** True between `suspend()` and `resume()`, when no child process exists. */
  private suspended = false;
  /** True while `open()` is still starting the child, before the session is live. */
  private opening = false;
  /** What has already been published for each `task()` run, keyed by task id. */
  private readonly taskStates = new Map<string, TaskState>();
  private taskTimer: ReturnType<typeof setTimeout> | null = null;
  private taskScanning = false;
  /** Set once a child reported the workers TypeScript extension would not load. */
  private workersLoadFailed = false;
  /** This session's MCP extension; replaced when its file disappears on resume. */
  private mcpExtension: McpExtensionFile | undefined;
  /** Credentials of the current extension, which a replacement refreshes. */
  private mcpSecrets: readonly string[];
  /** The live turn's timing sources, reset at each turn boundary. */
  private turnRequestedAt: number | undefined;
  private turnFirstDeltaAt: number | undefined;
  private turnLastDeltaAt: number | undefined;
  /** Every assistant step of the live turn, in arrival order. */
  private turnSteps: TurnStep[] = [];
  /** Start of each running tool of the live turn, keyed by `toolCallId`. */
  private turnToolStarts = new Map<string, number>();
  /** Finished tool intervals of the live turn; still-running tools contribute nothing. */
  private turnToolRuns: Array<[number, number]> = [];
  /** The last assistant message's usage, which is where a real turn carries it. */
  private turnUsage: ProviderUsage | undefined;
  /** The last assistant reply's full usage, which the session cache row describes. */
  private lastReplyUsage: TurnStepUsage | undefined;
  /** The last published turn usage; Paseo keeps one usage slot, so a context reading must repeat it. */
  private lastTurnUsage: ProviderUsage | undefined;

  constructor(options: OmoSessionOptions) {
    this.options = options;
    this.config = options.config;
    this.mcpExtension = options.mcpExtension;
    this.mcpSecrets = options.mcpSecrets ?? [];
    this.proc = this.createProcess(options.sessionFile);
    this.unregisterSession = omoSessionRegistry.add(this);
  }

  /**
   * A child speaking for this session, resuming `sessionFile` when one is known.
   *
   * Built here rather than inline in the constructor because `resume()` needs an
   * identical child around the session file the previous one was writing.
   */
  private createProcess(sessionFile: string | undefined): OmoProcess {
    const { options } = this;
    return new OmoProcess({
      launch: options.launch,
      args: this.spawnArgs(sessionFile),
      cwd: options.config.cwd,
      env: {
        ...(process.env as Record<string, string>),
        ...options.config.env,
        NO_COLOR: "1",
        [RPC_CLIENT_CAPABILITIES_ENV]: withQuestionCapability(
          options.config.env?.[RPC_CLIENT_CAPABILITIES_ENV] ?? process.env[RPC_CLIENT_CAPABILITIES_ENV],
        ),
      },
      onEvent: (event) => this.handleEvent(event),
      onExit: ({ code, stderr }) => {
        this.noteWorkersLoadFailure(stderr);
        // A suspended session asked for this exit; reporting it would surface
        // the pause as a crash and mark the agent failed in Paseo. An exit while
        // the session is still opening is the failed open itself: `open()`
        // rethrows that refusal on its request, so publishing it here too would
        // show the same lock twice.
        if (this.closed || this.suspended || this.opening) return;
        options.onRuntimeFailure(runtimeFailureMessage(code, stderr));
      },
      log: (message) => this.log(message),
    });
  }

  /**
   * Remember that the workers source would not load, so the next spawn can use
   * the bundle instead of paying the same failed load again.
   */
  private noteWorkersLoadFailure(stderr: string): void {
    if (this.workersLoadFailed) return;
    const tsPath = resolveWorkersExtension().tsPath;
    if (tsPath === undefined) return;
    if (!stderr.includes("Failed to load extension") || !stderr.includes(tsPath)) return;
    this.workersLoadFailed = true;
    this.log("workers extension failed to load from source; the next spawn uses the bundle");
  }

  get sessionId(): string {
    return this.options.paseoSessionId;
  }

  get durableSessionFile(): string | undefined {
    return this.state.sessionFile ?? this.options.sessionFile;
  }

  /**
   * Timeline id of this session's todo card.
   *
   * Stable for the session so each turn's card replaces the last one: the
   * daemon replaces a plugin row re-appended under the same id, which a
   * provider `todo` item never does.
   */
  private get todoItemId(): string {
    return `todo-${this.sessionId}`;
  }

  /**
   * The card the turn that just ended wants drawn, retained until acknowledged.
   *
   * Drawn from the `agent.turn_ended` hook through `timeline.append`, because
   * only that path replaces an earlier row; a provider `todo` item is appended
   * as another card every time and left one per turn in the chat.
   */
  takeTodoCard(): { id: string; items: TodoPublishItem[] } | undefined {
    const items = this.todoCardReady;
    return items === undefined ? undefined : { id: this.todoItemId, items };
  }

  /** Called only after timeline.append succeeds; a failed append stays retryable. */
  async acknowledgeTodoCard(items: TodoPublishItem[]): Promise<void> {
    const signature = holdTodo(items).signature;
    this.lastTodoSignature = signature;
    // An append in flight must not clear a newer finished turn's card.
    if (this.todoCardReady === items) this.todoCardReady = undefined;
    await rememberPublishedTodo(this.todoMemoryKey, signature).catch((error: unknown) => {
      // Losing the note costs one duplicate card after a reload, not the card.
      this.log(`todo card memory write failed: ${describe(error)}`);
    });
  }

  getPendingUiRequests(): PendingApprovalRequest[] {
    return [...this.pendingUi].map(([id, pending]) => ({
      id,
      method: pending.method,
      title: pending.title,
      options: [...pending.optionByAction].map(([action, label]) => ({ action, label })),
      ...(pending.questionKey ? { questionKey: pending.questionKey } : {}),
    }));
  }

  private spawnArgs(sessionFile: string | undefined): string[] {
    const args = ["--mode", "rpc"];
    if (sessionFile) args.push("--session", sessionFile);
    const model = this.config.model ? decodeModelId(this.config.model) : undefined;
    if (model) args.push("--provider", model.provider, "--model", model.modelId);
    if (this.config.thinkingOption) args.push("--thinking", this.config.thinkingOption);
    if (this.config.mode === "auto") args.push("--approve");
    if (this.config.systemPrompt) args.push("--append-system-prompt", this.config.systemPrompt);
    // One file per session, holding this session's servers only. It is created
    // by the provider and removed when this session closes.
    if (this.mcpExtension) args.push("--extension", this.mcpExtension.file);
    // `paseo_workers` is how an agent drives Paseo's worker surface, so every
    // OmO session loads it whether or not MCP servers were configured.
    const resolved = resolveWorkersExtension();
    const workers = selectWorkersExtension({
      ...(resolved.tsPath === undefined ? {} : { tsPath: resolved.tsPath }),
      ...(resolved.bundlePath === undefined ? {} : { bundlePath: resolved.bundlePath }),
      tsLoadFailed: this.workersLoadFailed,
      bunAvailable: bunAvailable(),
    });
    if (workers) args.push("--extension", workers);
    // Paseo titles an agent from its session; OmO needs the name at spawn time.
    const title = this.config.title?.trim();
    if (title) args.push("--name", title);
    return args;
  }

  /** This session's classified credentials, or none. Tolerates partial harnesses. */
  private get secrets(): readonly string[] {
    return this.mcpSecrets ?? this.options.mcpSecrets ?? [];
  }

  /** Redact classified values from text headed for a published surface. */
  private redact(text: string): string {
    const secrets = this.secrets;
    return secrets.length === 0 ? text : redactMcpSecrets(text, secrets);
  }

  /**
   * True when `text` ends inside a classified value without being all of it.
   *
   * Publishing such a snapshot would put the value's prefix in the chat before
   * the delta that completes it arrives, so the flush waits for more text. A
   * value shorter than 4 characters is only redacted once complete: holding on
   * a one- or two-character prefix would stall ordinary prose.
   */
  private holdsSecretPrefix(text: string): boolean {
    for (const secret of this.secrets) {
      if (secret.length < 4 || text.endsWith(secret)) continue;
      for (let length = Math.min(secret.length - 1, text.length); length >= 1; length -= 1) {
        if (text.endsWith(secret.slice(0, length))) return true;
      }
    }
    return false;
  }

  private emit(event: ProviderEvent): void {
    if (this.closed && event.type !== "session.closed") return;
    // Every published string is a boundary a credential must not cross: text,
    // reasoning, tool detail and output, notices, permission titles, config.
    this.options.emit(this.secrets.length === 0 ? event : redactStrings(event, (text) => this.redact(text)));
  }

  private log(message: string): void {
    this.options.log(this.redact(message));
  }

  private item(item: ProviderTimelineItem): void {
    this.emit({ type: "timeline.item", sessionId: this.sessionId, item });
  }

  /** Publish user/assistant text, wrapping OmO harness XML as compact bars. */
  private publishVisibleText(
    role: "user" | "assistant",
    id: string,
    text: string,
    extra?: UserMessageIdentity,
  ): void {
    this.hasMessages = true;
    for (const item of visibleTimelineItems(role, id, text, extra)) this.item(item);
  }

  /** Random tag that keeps ids this instance generates distinct from an earlier one on the same session. */
  private get idPrefix(): string {
    if (this.instanceTag === undefined) this.instanceTag = randomBytes(4).toString("hex");
    return this.instanceTag;
  }

  /**
   * Publish a user bubble and keep it until OmO names the entry that stored it.
   *
   * Paseo will not rewind a submitted prompt the provider has not acknowledged,
   * so an entry id has to be attached after the fact (`handleEntryAppended`).
   */
  private publishUserPrompt(itemId: string, clientMessageId: string, text: string): void {
    const items = visibleTimelineItems("user", itemId, text, { clientMessageId });
    for (const item of items) this.item(item);
    const bubble = items.find((item) => item.type === "user_message");
    this.pendingUserEchoes.push({
      itemId,
      clientMessageId,
      promptText: text,
      // A harness-only prompt publishes no bubble, but its entry still needs an
      // identity: Paseo keeps the submitted row and refuses to rewind it otherwise.
      visibleText: bubble?.type === "user_message" ? bubble.text : "",
    });
    if (this.pendingUserEchoes.length > USER_ECHO_LIMIT) this.pendingUserEchoes.shift();
  }

  /**
   * Key the drawn-card memory belongs to.
   *
   * The session file, when OmO has told us one: a Paseo session id is new on
   * every reopen of the same conversation, which is exactly the case that drew
   * the duplicate card.
   */
  private get todoMemoryKey(): string {
    const file = this.durableSessionFile;
    return file === undefined ? this.sessionId : file.replace(/\\/g, "/").toLowerCase();
  }

  /** Spawn, wait for the agent session to exist, and publish the opened state. */
  async open(requestId: string, history: "replay" | "skip"): Promise<void> {
    this.opening = true;
    try {
      this.proc.start();
      this.state = await this.proc.call<OmoStateRecord>("get_state", {}, 240_000);
      // What the chat already shows, so a reopened session does not redraw it.
      this.lastTodoSignature = await lastPublishedTodo(this.todoMemoryKey);
      await this.refreshCatalog();

      // Hoisted: under exactOptionalPropertyTypes a second call to persistence()
      // inside the spread is not narrowed by the guard, so the optional property
      // would widen back to `| undefined`.
      const persistence = this.persistence();
      const title = this.config.title?.trim();

      this.emit({
        type: "session.opened",
        requestId,
        sessionId: this.sessionId,
        capabilities: this.options.capabilities,
        restoration: "core",
        ...(persistence ? { persistence } : {}),
        ...(title ? { title } : {}),
        cwd: this.config.cwd,
      });
      // Mapping outcomes are known before the spawn and matter after the session
      // exists, so they ride the opened state instead of the open request.
      for (const notice of this.options.notices ?? []) {
        this.emit({ type: "session.notice", sessionId: this.sessionId, notice });
      }
      this.emit({ type: "session.config", sessionId: this.sessionId, config: this.configState() });
      this.publishCommands();
      // A reopened conversation already has a live context window; publish it
      // before the first turn so the footer starts from the real numbers.
      await this.refreshContextUsage();
      if (history === "replay") await this.replay();
      // Paseo sends the first turn on `session.ready`, so the servers have to be
      // attaching before it is published or the turn can race their tools.
      await this.waitForInjectedMcp();
      this.emit({ type: "session.ready", requestId, sessionId: this.sessionId });
      this.scheduleTaskScan(TASK_POLL_ACTIVE_MS);
    } catch (error) {
      throw this.openFailure(error);
    } finally {
      this.opening = false;
    }
  }

  /**
   * A startup rejection, rewritten when the child was refused by the session lock.
   *
   * OmO's second opener answers nothing and exits, so `get_state` is rejected by
   * its exit. Only the lock sentence is actionable, and it is rebuilt from the
   * pid so no other stderr body - which can carry MCP credentials off the
   * child's command line - reaches the daemon. Every other failure keeps the
   * original error, whose message already names the exit code.
   */
  private openFailure(error: unknown): unknown {
    const stderr = this.proc.stderr ?? "";
    if (!LOCK_STDERR.test(stderr)) return error;
    return new Error(runtimeFailureMessage(this.proc.exitCode ?? null, stderr));
  }

  /**
   * Wait, bounded, for this session's injected MCP servers to reach `connected`.
   *
   * Phase 0 E: `startupTimeoutMs` only bounds OmO's own wait; it does not move
   * the moment a server connects, so the provider observes the real
   * `get_loaded_surfaces` status instead. A server that reports a terminal
   * failure is not waited on, a server that never settles costs one notice, and
   * the session opens either way: an MCP failure never fails the session.
   */
  private async waitForInjectedMcp(): Promise<void> {
    const names = this.mcpExtension?.servers ?? [];
    if (names.length === 0) return;
    const pending = new Set(names);
    const connected = new Set<string>();
    const deadline = Date.now() + MCP_CONNECT_TIMEOUT_MS;
    for (;;) {
      const data = await this.proc
        .call<{ mcpServers?: Array<{ name?: unknown; status?: unknown }> }>("get_loaded_surfaces", {}, 60_000)
        .catch(() => undefined);
      const statusOf = new Map<string, unknown>();
      for (const row of Array.isArray(data?.mcpServers) ? data.mcpServers : []) {
        if (typeof row !== "object" || row === null) continue;
        if (typeof row.name === "string") statusOf.set(row.name, row.status);
      }
      for (const name of [...pending]) {
        const status = statusOf.get(name);
        if (status === "connected") {
          pending.delete(name);
          connected.add(name);
        } else if (status === "degraded" || status === "failed" || status === "error") {
          // Terminal: this server will not connect during this window.
          pending.delete(name);
        }
      }
      if (pending.size === 0 || this.closed || Date.now() >= deadline) break;
      await new Promise<void>((resolve) => setTimeout(resolve, MCP_CONNECT_POLL_MS));
    }
    if (this.closed) return;
    const missing = names.filter((name) => !connected.has(name));
    if (missing.length === 0) return;
    this.emit({
      type: "session.notice",
      sessionId: this.sessionId,
      notice: {
        // `timeout` means servers were still attaching at the deadline;
        // `incomplete` means every missing one had already reported a failure.
        id: pending.size > 0 ? "mcp-connect-timeout" : "mcp-connect-incomplete",
        severity: "warning",
        title: `${missing.length === 1 ? "MCP server" : "MCP servers"} did not connect: ${missing.join(", ")}`,
      },
    });
  }

  // ------------------------------------------------------------- subagents

  /**
   * Publishes this session's `task()` runs as child sessions.
   *
   * OmO writes a record per spawned task; the daemon turns a child
   * `session.opened` into the rows behind the subagent panel and the agent
   * tracks. Polling is how a background task that finishes after its turn still
   * gets its closing status.
   */
  private async scanTasks(): Promise<void> {
    if (this.closed || this.taskScanning) return;
    const cwd = this.state.cwd ?? this.config.cwd;
    const omoSessionId = this.state.sessionId;
    if (!cwd || !omoSessionId) return;
    this.taskScanning = true;
    try {
      for (const record of await readTaskRecords(cwd, omoSessionId)) {
        if (this.closed) return;
        const { events, state } = taskChildEvents({
          record,
          parentSessionId: this.sessionId,
          cwd,
          previous: this.taskStates.get(record.task_id),
        });
        this.taskStates.set(record.task_id, state);
        for (const event of events) this.emit(event);
      }
    } catch (error) {
      this.log(`task scan failed: ${describe(error)}`);
    } finally {
      this.taskScanning = false;
    }
  }

  private scheduleTaskScan(delayMs: number): void {
    if (this.closed || this.taskTimer !== null) return;
    this.taskTimer = setTimeout(() => {
      this.taskTimer = null;
      void this.scanTasks().finally(() => {
        this.scheduleTaskScan(this.activeTurnId === null ? TASK_POLL_IDLE_MS : TASK_POLL_ACTIVE_MS);
      });
    }, delayMs);
    this.taskTimer.unref?.();
  }

  private persistence(): { version: number; data: { sessionFile: string } } | undefined {
    const file = this.durableSessionFile;
    return file ? { version: 1, data: { sessionFile: file } } : undefined;
  }

  private async refreshCatalog(): Promise<void> {
    try {
      const models = await settledModels(
        async () =>
          (await this.proc.call<{ models: OmoModelRecord[] }>("get_available_models", {}, 60_000)).models ?? [],
      );
      this.modelRecords = models;
      this.models = toProviderModels(models);
    } catch (error) {
      this.log(`get_available_models failed: ${describe(error)}`);
    }
    try {
      const commands = await this.proc.call<{ commands: OmoCommandRecord[] }>("get_commands", {}, 60_000);
      this.commands = commands.commands ?? [];
    } catch (error) {
      this.log(`get_commands failed: ${describe(error)}`);
    }
  }

  private publishCommands(): void {
    this.emit({
      type: "session.commands",
      sessionId: this.sessionId,
      commands: toProviderCommands(this.commands, (message) => this.log(message)),
    });
  }

  /** The prompt text a Paseo command invocation sends to OmO. */
  commandText(name: string, args: string): string {
    return promptCommand(this.commands, name, args);
  }

  /**
   * Run the commands OmO exposes as RPC rather than as prompt text.
   *
   * Returns true when this method answered the command, false when the caller
   * should send it to OmO as an ordinary slash prompt. Neither command starts a
   * turn: `/compact` is answered by the compaction rows OmO emits, and
   * `/autocompact` by the config it reports. A failure becomes a timeline error
   * row only - a command Paseo offered must never end the session or reject its
   * caller.
   */
  async runCommand(name: string, args: string, clientMessageId: string): Promise<boolean> {
    const command = name.trim().replace(/^[$/]/, "");
    if (command !== "compact" && command !== "autocompact") return false;
    this.commandSeq += 1;
    const seq = this.commandSeq;
    this.publishVisibleText("user", `user-command-${seq}`, args ? `/${command} ${args}` : `/${command}`, {
      clientMessageId,
    });
    this.emit({ type: "session.prompt_result", sessionId: this.sessionId, clientMessageId, result: { type: "completed" } });
    try {
      if (command === "compact") await this.runCompact(args);
      else await this.runAutocompact(args);
    } catch (error) {
      this.item({ type: "error", id: `error-${command}-${seq}`, message: describe(error) });
    }
    return true;
  }

  /** `/compact [instructions]`: OmO names the free text `customInstructions`. */
  private async runCompact(args: string): Promise<void> {
    await this.proc.call("compact", args ? { customInstructions: args } : {}, 240_000);
    await this.refreshSessionState();
    // The window is smaller now; a fresh figure is what the footer should show.
    await this.refreshContextUsage();
  }

  /** `/autocompact on|off|toggle`: flips this session's effective value. */
  private async runAutocompact(args: string): Promise<void> {
    const choice = args.trim().toLowerCase() || "toggle";
    if (choice !== "on" && choice !== "off" && choice !== "toggle") {
      throw new Error(`/autocompact takes on, off or toggle; got "${args.trim()}"`);
    }
    let current = this.state.autoCompactionEnabled;
    if (typeof current !== "boolean") {
      const state = await this.proc.call<OmoStateRecord>("get_state", {}, 60_000);
      this.state = state;
      current = state.autoCompactionEnabled === true;
    }
    const enabled = choice === "toggle" ? !current : choice === "on";
    await this.proc.call("set_auto_compaction", { enabled }, 60_000);
    // `set_auto_compaction` acknowledges without the new value; get_state is the
    // only report of what this session now runs with.
    await this.refreshSessionState();
  }

  /** Re-read `get_state` and republish the config it answers for. */
  private async refreshSessionState(): Promise<void> {
    try {
      this.state = await this.proc.call<OmoStateRecord>("get_state", {}, 60_000);
    } catch (error) {
      this.log(`get_state refresh failed: ${describe(error)}`);
      return;
    }
    this.emit({ type: "session.config", sessionId: this.sessionId, config: this.configState() });
  }

  configState(): ProviderConfigState {
    const activeModel = this.state.model ? encodeModelId(this.state.model) : this.config.model;
    const settings: ProviderSetting[] = [];
    if (serviceTierSupported(this.modelRecords, activeModel)) {
      settings.push({ type: "toggle", id: "fastMode", label: "Priority tier", value: this.state.fastMode === true });
    }
    if (typeof this.state.autoCompactionEnabled === "boolean") {
      settings.push({
        type: "toggle",
        id: "autoCompactionEnabled",
        label: "Auto-compaction",
        value: this.state.autoCompactionEnabled,
      });
    }
    const known = this.models.some((model) => model.id === activeModel);
    const models =
      activeModel && !known
        ? [...this.models, { id: activeModel, label: this.state.model?.name ?? activeModel }]
        : this.models;
    return {
      ...(activeModel ? { model: activeModel } : {}),
      mode: this.config.mode ?? "default",
      ...(this.state.thinkingLevel ? { thinkingOption: this.state.thinkingLevel } : {}),
      models,
      modes: OMO_MODES.map((mode) => ({ ...mode })),
      thinkingOptions: allThinkingOptions(models),
      settings,
    };
  }

  /** Rebuild the visible conversation from OmO's own message log. */
  private async replay(): Promise<void> {
    const identities = await this.replayIdentities();
    let identityAt = 0;
    /** The entry id of the next replayed message with this role and text. */
    const takeIdentity = (role: string, text: string): string | undefined => {
      for (let position = identityAt; position < identities.length; position += 1) {
        const candidate = identities[position];
        if (!candidate || candidate.role !== role || candidate.text !== text) continue;
        identityAt = position + 1;
        return candidate.id;
      }
      return undefined;
    };

    let messages: unknown;
    try {
      const data = await this.proc.call<{ messages?: unknown }>("get_messages", {}, 60_000);
      messages = data?.messages ?? data;
    } catch (error) {
      this.log(`replay skipped: ${describe(error)}`);
      return;
    }
    if (!Array.isArray(messages)) return;
    let index = 0;
    for (const raw of messages) {
      index += 1;
      if (typeof raw !== "object" || raw === null) continue;
      const message = raw as Json;
      const role = message.role;
      if (message.display === false) continue;
      if (role === "user" || role === "assistant") this.hasMessages = true;
      const text = messageText(message.content);
      if (role === "user" && text) {
        const entryId = takeIdentity("user", text);
        this.publishVisibleText(
          "user",
          `replay-user-${index}`,
          text,
          entryId ? { messageId: entryId, revertToken: entryId } : undefined,
        );
        continue;
      }
      if (role !== "assistant") continue;
      if (text) this.publishVisibleText("assistant", `replay-assistant-${index}`, text);
      for (const call of messageToolCalls(message.content)) {
        this.item({
          type: "tool_call",
          id: `replay-tool-${call.id}`,
          callId: call.id,
          name: call.name,
          detail: toolCallDetail(call.name, call.arguments),
          status: "completed",
          error: null,
        });
      }
    }
  }

  /**
   * The active branch's message entries, in conversation order.
   *
   * `get_messages` carries message bodies but no entry ids, so a replayed bubble
   * would lose the identity rewind needs. Walking the durable tree from its leaf
   * gives each message the id OmO stored it under and leaves out the abandoned
   * branches that `get_messages` never showed.
   */
  private async replayIdentities(): Promise<Array<{ role: string; id: string; text: string }>> {
    let data: { entries?: unknown; leafId?: unknown };
    try {
      data = await this.proc.call<{ entries?: unknown; leafId?: unknown }>("get_entries", {}, 60_000);
    } catch (error) {
      this.log(`get_entries for replay skipped: ${describe(error)}`);
      return [];
    }
    const byId = new Map<string, Json>();
    if (Array.isArray(data?.entries)) {
      for (const value of data.entries) {
        if (typeof value !== "object" || value === null) continue;
        const entry = value as Json;
        if (typeof entry.id === "string") byId.set(entry.id, entry);
      }
    }
    const branch: Json[] = [];
    const seen = new Set<string>();
    let cursor = typeof data?.leafId === "string" ? data.leafId : undefined;
    while (cursor !== undefined && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      const entry = byId.get(cursor);
      if (!entry) break;
      branch.push(entry);
      cursor = typeof entry.parentId === "string" ? entry.parentId : undefined;
    }
    branch.reverse();

    const identities: Array<{ role: string; id: string; text: string }> = [];
    for (const entry of branch) {
      if (entry.type !== "message" || typeof entry.id !== "string") continue;
      const message = entry.message;
      if (typeof message !== "object" || message === null) continue;
      const role = roleOf(message);
      if (role !== "user" && role !== "assistant") continue;
      if ((message as Json).display === false) continue;
      identities.push({ role, id: entry.id, text: messageText((message as Json).content) ?? "" });
    }
    return identities;
  }

  // ---------------------------------------------------------------- prompting

  prompt(clientMessageId: string, text: string, images: Array<{ data: string; mimeType: string }>, steer: boolean): void {
    if (steer) {
      if (!this.activeTurnId) {
        this.emit({
          type: "session.prompt_result",
          sessionId: this.sessionId,
          clientMessageId,
          result: { type: "failed", error: { message: "There is no active OmO turn to steer" } },
        });
        return;
      }
      this.publishUserPrompt(`user-steer-${clientMessageId}`, clientMessageId, text);
      void this.proc
        .call("steer", { message: text, ...(images.length > 0 ? { images } : {}) })
        .catch((error: unknown) => this.reportPromptFailure(clientMessageId, error));
      this.emit({
        type: "session.prompt_result",
        sessionId: this.sessionId,
        clientMessageId,
        result: { type: "steer", turnId: this.activeTurnId },
      });
      return;
    }

    this.turnSeq += 1;
    const turnId = `turn-${this.idPrefix}-${this.turnSeq}`;
    // The UI's hidden manual-continue submission is a lone dot with no images.
    // OmO turns it into its own hidden `manual-continue` entry and starts a
    // continuation run, so the prompt still goes out; only the user row it would
    // otherwise draw is withheld, because the user typed nothing they meant to say.
    const manualContinue = text.trim() === "." && images.length === 0 && this.hasMessages;
    this.activeTurnId = turnId;
    this.beginTurnTracking();
    if (!manualContinue) this.publishUserPrompt(`user-${this.idPrefix}-${this.turnSeq}`, clientMessageId, text);
    this.emit({ type: "session.prompt_result", sessionId: this.sessionId, clientMessageId, result: { type: "turn", turnId } });
    this.emit({ type: "session.turn", sessionId: this.sessionId, turnId, state: "started" });
    void this.proc
      .call<{ disposition?: string }>(
        "prompt",
        { message: text, ...(images.length > 0 ? { images } : {}) },
        24 * 60 * 60 * 1000,
      )
      .then((result) => {
        // A local command (`/todo`, …) is consumed by OmO's input handler and
        // starts no run, so no agent_end will ever close this turn: the prompt
        // response itself is the completion signal. A later agent_end is a
        // no-op because completeTurn has already cleared activeTurnId.
        if (result?.disposition === "handled") this.completeTurn(undefined);
      })
      .catch((error: unknown) => {
        this.item({ type: "error", id: `error-${turnId}`, message: describe(error) });
        this.failTurn(turnId, describe(error));
      });
  }

  private reportPromptFailure(clientMessageId: string, error: unknown): void {
    this.item({ type: "error", id: `error-steer-${clientMessageId}`, message: describe(error) });
  }

  private failTurn(turnId: string, message: string): void {
    if (this.activeTurnId !== turnId) return;
    this.activeTurnId = null;
    this.resetTurnTracking();
    this.emit({ type: "session.turn", sessionId: this.sessionId, turnId, state: "failed", error: { message } });
  }

  async interrupt(): Promise<void> {
    await this.proc.call("abort", {}, 30_000);
  }

  /**
   * Move OmO's session leaf in front of `token`, the entry id of a user message.
   *
   * `navigate_tree` applies the `/tree` selection rule: a user message moves the
   * leaf to its parent and returns its text, which is exactly what rewinding the
   * conversation means — the target message and everything after it leave the
   * active branch. Paseo replaces this session with a replayed one right after,
   * so the child is stopped here to release the session file for its successor.
   */
  async revert(token: unknown): Promise<void> {
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("OmO rewind needs the entry id of a user message");
    }
    const data = await this.navigateTree(token);
    if (data?.outcome !== "navigated") throw new Error(`OmO refused to rewind to entry ${token}`);
    this.discardStreams();
    // Intentional exit: the reopened session speaks for this conversation now.
    this.suspended = true;
    this.proc.stop();
    await withTimeout(this.proc.whenExited, PROCESS_EXIT_GRACE_MS);
  }

  /**
   * Move the leaf, waiting out a response OmO is still finishing.
   *
   * Paseo considers a turn done when its reply lands, while OmO refuses a tree
   * move until the run has fully settled and answers `errorCode: "streaming"`.
   * The refusal comes before anything is written, so retrying it is safe.
   */
  private async navigateTree(token: string): Promise<{ outcome?: unknown }> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const response = await this.proc.request("navigate_tree", { entryId: token }, 60_000);
      if (response.success) return (response.data ?? {}) as { outcome?: unknown };
      if (response.errorCode !== "streaming" || Date.now() >= deadline) {
        throw new Error(response.error || "OmO refused to navigate the session tree");
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }

  /** Drop what the branch being abandoned was still streaming. */
  private discardStreams(): void {
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
    this.textBuffers.clear();
    this.toolCalls.clear();
    this.pendingTodoItems = undefined;
    this.todoCardReady = undefined;
    this.pendingUserEchoes.length = 0;
    this.activeTurnId = null;
    this.resetTurnTracking();
  }

  /** Start the clock a turn's footer metrics fall back to. */
  private beginTurnTracking(): void {
    this.turnRequestedAt = Date.now();
    this.turnFirstDeltaAt = undefined;
    this.turnLastDeltaAt = undefined;
    this.turnSteps = [];
    this.turnToolStarts = new Map();
    this.turnToolRuns = [];
    this.turnUsage = undefined;
  }

  private resetTurnTracking(): void {
    this.turnRequestedAt = undefined;
    this.turnFirstDeltaAt = undefined;
    this.turnLastDeltaAt = undefined;
    this.turnSteps = [];
    this.turnToolStarts = new Map();
    this.turnToolRuns = [];
    this.turnUsage = undefined;
  }

  /** Drop a failed attempt's steps and tool clock; the turn itself stays open. */
  private resetRetryTracking(): void {
    this.turnFirstDeltaAt = undefined;
    this.turnLastDeltaAt = undefined;
    this.turnSteps = [];
    this.turnToolStarts = new Map();
    this.turnToolRuns = [];
    this.turnUsage = undefined;
  }

  /**
   * The footer rows this turn earned.
   *
   * Paseo's own providers stamp `durationMs`; OmO sends each assistant step's
   * real `timing` and `usage` instead, so the provider sums the steps itself.
   */
  private currentTurnMetrics(completedAt: number): ProviderMetric[] {
    const toolTimeMs = totalToolTime(this.turnToolRuns);
    return turnMetrics({
      steps: this.turnSteps,
      requestedAt: this.turnRequestedAt ?? completedAt,
      completedAt,
      ...(this.turnFirstDeltaAt !== undefined ? { firstDeltaAt: this.turnFirstDeltaAt } : {}),
      ...(toolTimeMs !== undefined ? { toolTimeMs } : {}),
    });
  }

  /** Remember the turn's first and latest assistant delta. */
  private markDelta(): void {
    const now = Date.now();
    if (this.turnFirstDeltaAt === undefined) this.turnFirstDeltaAt = now;
    this.turnLastDeltaAt = now;
  }

  /** Append one assistant step: its timing, model and full usage. */
  private captureTurnStep(message: Json): void {
    const step: TurnStep = {};
    const timing = message.timing;
    if (typeof timing === "object" && timing !== null) {
      const source = timing as Json;
      const next: TurnTiming = {};
      for (const key of ["requestedAt", "firstTokenAt", "lastTokenAt", "endedAt", "generationMs"] as const) {
        const value = source[key];
        if (typeof value === "number" && Number.isFinite(value)) next[key] = value;
      }
      if (Object.keys(next).length > 0) step.timing = next;
    }
    const usage = stepUsageFromValue(message.usage);
    if (usage) {
      step.usage = usage;
      this.lastReplyUsage = usage;
    }
    if (typeof message.model === "string") step.model = message.model;
    if (typeof message.responseModel === "string") step.responseModel = message.responseModel;
    if (typeof message.thinkingLevel === "string") step.thinkingLevel = message.thinkingLevel;
    this.turnSteps.push(step);
  }

  /** True while this session has no child process, i.e. between suspend and resume. */
  get isSuspended(): boolean {
    return this.suspended;
  }

  /**
   * Stop this session's OmO child and wait for it to let go of the session file.
   *
   * Everything the dead child was going to answer is settled first: an active
   * turn is aborted and reported canceled, and pending confirm/select/question
   * requests are resolved, because the process that would have received those
   * answers is about to be gone.
   *
   * Idempotent, so a caller suspending every session does not have to know which
   * ones it already stopped.
   */
  async suspend(): Promise<void> {
    if (this.closed || this.suspended) return;
    this.suspended = true;

    if (this.activeTurnId) {
      try {
        await this.interrupt();
      } catch (error) {
        this.log(`abort before suspend failed: ${describe(error)}`);
      }
    }

    this.flushAll();

    for (const permissionId of [...this.pendingUi.keys()]) {
      this.pendingUi.delete(permissionId);
      this.emit({ type: "session.permission_resolved", sessionId: this.sessionId, permissionId });
    }

    const turnId = this.activeTurnId;
    if (turnId) {
      this.activeTurnId = null;
      this.emit({ type: "session.turn", sessionId: this.sessionId, turnId, state: "canceled" });
    }

    this.proc.stop();
    await withTimeout(this.proc.whenExited, PROCESS_EXIT_GRACE_MS);
  }

  /**
   * Wait, bounded, for the child to exit after `close()` stopped it; false means the grace ran out.
   * `close()` itself stays fast for plugin teardown, so callers that must see the session file released wait here.
   */
  async waitForProcessExit(ms = CLOSE_EXIT_WAIT_MS): Promise<boolean> {
    return withTimeout(this.proc.whenExited, ms);
  }

  /**
   * Start a fresh child on the same session file and republish the session's
   * state, so the conversation continues where the suspended one stopped.
   */
  async resume(): Promise<void> {
    if (this.closed || !this.suspended) return;
    const sessionFile = this.durableSessionFile;
    // The child is what reads the extension, and a file removed since the last
    // spawn would only make the resumed session lose its MCP tools silently.
    await this.ensureMcpExtension();
    this.proc = this.createProcess(sessionFile);
    this.suspended = false;
    this.proc.start();
    this.state = await this.proc.call<OmoStateRecord>("get_state", {}, 240_000);
    await this.refreshCatalog();
    this.emit({ type: "session.config", sessionId: this.sessionId, config: this.configState() });
    this.publishCommands();
    const persistence = this.persistence();
    if (persistence) this.emit({ type: "session.persistence", sessionId: this.sessionId, persistence });
    // Repairs and updates call resume() directly, so the connect wait cannot
    // live only in open().
    await this.waitForInjectedMcp();
  }

  /**
   * Rewrite or drop this session's MCP extension when its file is gone.
   *
   * Only a resume can find it missing: the temp directory is this process's own
   * and a sweep skips it, so a deletion came from outside. The servers are
   * re-mapped from the live config rather than remembered, because the config is
   * what a regenerated file must describe. A config that no longer yields any
   * server leaves the session without the extension instead of handing OmO a
   * path that does not exist.
   */
  private async ensureMcpExtension(): Promise<void> {
    const current = this.mcpExtension;
    if (!current || existsSync(current.file)) return;
    const mapping = mapMcpServers(this.config.mcpServers, {
      ...process.env,
      ...this.config.env,
    } as Record<string, string>);
    try {
      await current.cleanup();
    } catch (error) {
      this.log(`MCP extension cleanup failed: ${describe(error)}`);
    }
    this.mcpSecrets = mapping.secrets;
    if (mapping.servers.length === 0) {
      this.mcpExtension = undefined;
      this.log("MCP extension file is gone and no server can be re-injected; resuming without MCP tools");
      return;
    }
    try {
      this.mcpExtension = await createMcpExtensionFile(mapping, { sessionId: this.sessionId });
      this.log(`re-injected ${mapping.servers.length} MCP server${mapping.servers.length === 1 ? "" : "s"} for this resume`);
    } catch (error) {
      this.mcpExtension = undefined;
      this.log(`MCP extension could not be rewritten: ${redactMcpSecrets(describe(error), mapping.secrets)}`);
    }
  }

  async configure(changes: {
    model?: string | null;
    mode?: string | null;
    thinkingOption?: string | null;
    settings?: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    if (changes.model) {
      const model = decodeModelId(changes.model);
      if (model) await this.proc.call("set_model", { provider: model.provider, modelId: model.modelId }, 60_000);
    }
    if (changes.thinkingOption) await this.proc.call("set_thinking_level", { level: changes.thinkingOption }, 60_000);
    if (changes.mode) this.config = { ...this.config, mode: changes.mode };
    const fast = changes.settings?.fastMode;
    const activeModel = changes.model ?? (this.state.model ? encodeModelId(this.state.model) : this.config.model);
    if (typeof fast === "boolean" && serviceTierSupported(this.modelRecords, activeModel)) {
      await this.proc.call("set_fast_mode", { enabled: fast }, 60_000);
    }
    const auto = changes.settings?.autoCompactionEnabled;
    if (typeof auto === "boolean") await this.proc.call("set_auto_compaction", { enabled: auto }, 60_000);
    try {
      this.state = await this.proc.call<OmoStateRecord>("get_state", {}, 60_000);
    } catch (error) {
      this.log(`get_state after configure failed: ${describe(error)}`);
    }
    this.emit({ type: "session.config", sessionId: this.sessionId, config: this.configState() });
  }

  respondToUiRequest(permissionId: string, response: ApprovalResponse): void {
    const pending = this.pendingUi.get(permissionId);
    if (!pending) throw new Error(`Unknown pending OmO UI request: ${permissionId}`);

    let wireResponse: Record<string, unknown>;
    if (response.behavior === "deny") {
      wireResponse = { type: "extension_ui_response", id: permissionId, cancelled: true };
    } else if (pending.method === "confirm") {
      if ("action" in response || "answer" in response) {
        throw new Error(`Confirmation request ${permissionId} only accepts allow or deny`);
      }
      wireResponse = { type: "extension_ui_response", id: permissionId, confirmed: true };
    } else if (pending.method === "select") {
      if (!("action" in response)) throw new Error(`Selection request ${permissionId} requires an action`);
      const label = pending.optionByAction.get(response.action);
      if (label === undefined) throw new Error(`Unknown action for OmO UI request ${permissionId}: ${response.action}`);
      wireResponse = { type: "extension_ui_response", id: permissionId, value: label };
    } else if ("action" in response) {
      const label = pending.optionByAction.get(response.action);
      if (label === undefined) throw new Error(`Unknown action for OmO UI request ${permissionId}: ${response.action}`);
      const key = pending.questionKey ?? "answer";
      wireResponse = {
        type: "extension_ui_response",
        id: permissionId,
        answers: { [key]: { selected: [label] } },
      };
    } else if ("answer" in response) {
      const answer = response.answer.trim();
      if (!answer) throw new Error(`Question request ${permissionId} requires a non-empty answer`);
      const key = pending.questionKey ?? "answer";
      wireResponse = {
        type: "extension_ui_response",
        id: permissionId,
        answers: { [key]: { selected: [], text: answer } },
      };
    } else {
      throw new Error(`Question request ${permissionId} requires an action or answer`);
    }

    this.proc.notify(wireResponse);
    this.pendingUi.delete(permissionId);
    this.emit({ type: "session.permission_resolved", sessionId: this.sessionId, permissionId });
  }

  respondToPermission(permissionId: string, response: ProviderPermissionResponse): void {
    const pending = this.pendingUi.get(permissionId);
    this.pendingUi.delete(permissionId);
    if (!pending) return;
    const cardAnswers = response.behavior === "allow" ? response.updatedInput?.answers : undefined;
    if (response.behavior === "deny") {
      this.proc.notify({ type: "extension_ui_response", id: permissionId, cancelled: true });
    } else if (pending.method === "confirm") {
      this.proc.notify({ type: "extension_ui_response", id: permissionId, confirmed: true });
    } else if (
      pending.method === "select" &&
      pending.form &&
      typeof cardAnswers === "object" &&
      cardAnswers !== null &&
      !Array.isArray(cardAnswers)
    ) {
      // A selection has exactly one card question and must resolve to one of its
      // labels; anything else would hand OmO a value it never offered.
      const [choice] = pending.form;
      const value = choice ? cardAnswers[choice.header] : undefined;
      this.proc.notify(
        typeof value === "string" && choice?.labels.includes(value)
          ? { type: "extension_ui_response", id: permissionId, value }
          : { type: "extension_ui_response", id: permissionId, cancelled: true },
      );
    } else if (pending.form && typeof cardAnswers === "object" && cardAnswers !== null && !Array.isArray(cardAnswers)) {
      const answers = Object.fromEntries(pending.form.flatMap((question) => {
        const value = cardAnswers[question.header];
        return typeof value === "string" && value.trim()
          ? [[question.id, parseFormAnswer(value, question)]]
          : [];
      }));
      // OmO keeps a question open on an empty answer set, and this request is
      // already gone from the pending map, so an empty submission is a cancel.
      this.proc.notify(
        Object.keys(answers).length > 0
          ? { type: "extension_ui_response", id: permissionId, answers }
          : { type: "extension_ui_response", id: permissionId, cancelled: true },
      );
    } else {
      const label = response.selectedActionId ? pending.optionByAction.get(response.selectedActionId) : undefined;
      if (pending.method === "select") {
        this.proc.notify(
          label !== undefined
            ? { type: "extension_ui_response", id: permissionId, value: label }
            : { type: "extension_ui_response", id: permissionId, cancelled: true },
        );
      } else {
        const key = pending.questionKey ?? "answer";
        this.proc.notify({
          type: "extension_ui_response",
          id: permissionId,
          answers: { [key]: { selected: label ? [label] : [] } },
        });
      }
    }
    this.emit({ type: "session.permission_resolved", sessionId: this.sessionId, permissionId });
  }

  /**
   * Stop this session's OmO child and remove its temporary MCP extension.
   *
   * Nothing on disk that outlives the session is touched: the session JSONL is
   * what a later reopen resumes from, so only this session's own temp directory
   * is removed. Cleanup failures are logged and never thrown, because a session
   * that is going away cannot fail its caller.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.taskTimer !== null) {
      clearTimeout(this.taskTimer);
      this.taskTimer = null;
    }
    this.unregisterSession();
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
    this.proc.stop();
    const extension = this.mcpExtension;
    if (extension) {
      try {
        await extension.cleanup();
      } catch (error) {
        this.log(`MCP extension cleanup failed: ${describe(error)}`);
      }
    }
  }

  // ------------------------------------------------------------------- events

  private handleEvent(event: OmoEvent): void {
    switch (event.type) {
      case "agent_start":
        if (!this.activeTurnId) {
          this.turnSeq += 1;
          this.activeTurnId = `turn-${this.idPrefix}-${this.turnSeq}`;
          this.beginTurnTracking();
          this.emit({ type: "session.turn", sessionId: this.sessionId, turnId: this.activeTurnId, state: "started" });
        }
        return;
      case "agent_end":
        this.flushAll();
        this.completeTurn(event);
        return;
      case "agent_settled":
      case "agent_idle":
        this.flushAll();
        this.completeTurn(undefined);
        return;
      case "session_abort": {
        this.flushAll();
        const turnId = this.activeTurnId;
        if (!turnId) return;
        this.activeTurnId = null;
        this.resetTurnTracking();
        this.emit({ type: "session.turn", sessionId: this.sessionId, turnId, state: "canceled" });
        return;
      }
      case "message_start":
        if (roleOf(event.message) === "assistant") {
          this.messageSeq += 1;
          this.textBuffers.clear();
        }
        return;
      case "message_update":
        this.handleStream(event.assistantMessageEvent);
        return;
      case "message_end":
        this.handleMessageEnd(event.message);
        return;
      case "entry_appended":
        this.handleEntryAppended(event.entry);
        return;
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        this.handleTool(event);
        return;
      case "extension_ui_request":
        this.handleUiRequest(event);
        return;
      case "model_changed":
      case "thinking_level_changed":
        this.handleConfigChanged(event);
        return;
      case "compaction_start":
        this.compactionSeq += 1;
        this.compactionItemId = `compaction-${this.compactionSeq}`;
        this.publishCompaction("loading", event);
        return;
      case "compaction_end":
        // A manual compact can race an automatic one, so end always closes the
        // row the last start opened; an end with no start still gets its row.
        if (this.compactionItemId === undefined) {
          this.compactionSeq += 1;
          this.compactionItemId = `compaction-${this.compactionSeq}`;
        }
        {
          const failure = compactionFailure(event);
          if (failure === undefined) this.publishCompaction("completed", event);
          else this.publishCompactionError(failure);
        }
        this.compactionItemId = undefined;
        return;
      case "continuation_error":
        this.item({
          type: "error",
          id: `continuation-${this.idPrefix}-${this.turnSeq}-${this.messageSeq}`,
          message: typeof event.errorMessage === "string" ? event.errorMessage : "OmO continuation error",
        });
        return;
      default:
        return;
    }
  }

  private completeTurn(event: OmoEvent | undefined): void {
    // One card per turn, in the state the turn finished in: each publication is
    // its own timeline row, and the composer already counts the live progress.
    const finalTodo = finalTodoPublication(this.lastTodoSignature, this.pendingTodoItems);
    this.pendingTodoItems = undefined;
    if (finalTodo.publish && finalTodo.items !== undefined && finalTodo.signature !== undefined) {
      this.todoCardReady = finalTodo.items;
    }

    const turnId = this.activeTurnId;
    if (!turnId) {
      this.resetTurnTracking();
      return;
    }
    this.activeTurnId = null;
    if (event && event.willRetry === true) {
      this.activeTurnId = turnId;
      this.resetRetryTracking();
      return;
    }
    const completedAt = Date.now();
    const metrics = this.currentTurnMetrics(completedAt);
    // A real turn ends with `agent_end` carrying no `messages`: OmO reports the
    // turn's usage on each assistant `message_end`, so the last one stands in.
    const usage = usageOf(event) ?? this.turnUsage;
    this.resetTurnTracking();
    this.emit({
      type: "session.turn",
      sessionId: this.sessionId,
      turnId,
      state: "completed",
      ...(metrics.length > 0 ? { metrics } : {}),
    });
    if (usage) {
      this.lastTurnUsage = usage;
      this.emit({ type: "session.usage", sessionId: this.sessionId, turnId, usage });
    }
    // The turn's own usage says nothing about how full the window is now; OmO
    // only answers that from its stats, so read it for this turn's footer.
    // todo 13 calls the same refresh after compaction.
    void this.refreshContextUsage(turnId);
    const persistence = this.persistence();
    if (persistence) this.emit({ type: "session.persistence", sessionId: this.sessionId, persistence });
  }

  /**
   * Publish how much of the context window the conversation currently occupies.
   *
   * The same `get_session_stats` answer also carries the session totals, so one
   * call feeds both the context meter and the session footer. `contextUsage`
   * being null is not zero percent: Paseo keeps its previous/absent figure.
   */
  private async refreshContextUsage(turnId?: string): Promise<void> {
    let data: SessionStats & { contextUsage?: unknown };
    try {
      data = await this.proc.call<SessionStats & { contextUsage?: unknown }>("get_session_stats", {}, 60_000);
    } catch (error) {
      this.log(`get_session_stats failed: ${describe(error)}`);
      return;
    }
    if (this.options.capabilities?.includes("session.metrics") === true) {
      const metrics = sessionMetrics({
        stats: data ?? {},
        ...(this.lastReplyUsage !== undefined ? { lastReply: this.lastReplyUsage } : {}),
      });
      if (metrics.length > 0) {
        this.emit({ type: "session.metrics", sessionId: this.sessionId, metrics });
      }
    }
    const raw = data?.contextUsage;
    if (typeof raw !== "object" || raw === null) return;
    const context = raw as Json;
    if (typeof context.tokens !== "number" || typeof context.contextWindow !== "number") return;
    this.emit({
      type: "session.usage",
      sessionId: this.sessionId,
      ...(turnId !== undefined ? { turnId } : {}),
      usage: {
        ...this.lastTurnUsage,
        contextWindowUsedTokens: context.tokens,
        contextWindowMaxTokens: context.contextWindow,
      },
    });
  }

  /** One compaction row: `loading` when it starts, `completed` when it ends. */
  private publishCompaction(status: "loading" | "completed", event: OmoEvent): void {
    const id = this.compactionItemId;
    if (id === undefined) return;
    const result = typeof event.result === "object" && event.result !== null ? (event.result as Json) : undefined;
    const preTokens = typeof result?.tokensBefore === "number" ? result.tokensBefore : event.preTokens;
    const reason = typeof event.reason === "string" ? event.reason : undefined;
    this.item({
      type: "compaction",
      id,
      status,
      ...(reason !== undefined ? { trigger: reason === "manual" ? ("manual" as const) : ("auto" as const) } : {}),
      ...(status === "completed" && typeof preTokens === "number" ? { preTokens } : {}),
    });
  }

  /**
   * Replace a compaction's loading row with its failure, under the same id.
   *
   * A compaction that never finished must not read as one that did; the id is
   * reused so the row the user is watching becomes the error instead of a
   * second row appearing next to a success.
   */
  private publishCompactionError(reason: string): void {
    const id = this.compactionItemId;
    if (id === undefined) return;
    this.item({ type: "error", id, message: this.redact(`Compaction failed: ${reason}`) });
  }

  private handleConfigChanged(event: OmoEvent): void {
    if (event.type === "model_changed" && typeof event.model === "object" && event.model !== null) {
      const model = event.model as Json;
      if (typeof model.id === "string" && typeof model.provider === "string") {
        this.state = {
          ...this.state,
          model: {
            id: model.id,
            provider: model.provider,
            ...(typeof model.name === "string" ? { name: model.name } : {}),
          },
        };
      }
    }
    if (typeof event.level === "string") this.state = { ...this.state, thinkingLevel: event.level };
    if (typeof event.thinkingLevel === "string") this.state = { ...this.state, thinkingLevel: event.thinkingLevel };
    this.emit({ type: "session.config", sessionId: this.sessionId, config: this.configState() });
  }

  private streamItemId(kind: "assistant" | "reasoning", contentIndex: number): string {
    return `${kind}-${this.idPrefix}-${this.turnSeq}-${this.messageSeq}-${contentIndex}`;
  }

  private handleStream(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const event = raw as Json;
    const contentIndex = typeof event.contentIndex === "number" ? event.contentIndex : 0;
    switch (event.type) {
      case "text_start":
        this.textBuffers.set(this.streamItemId("assistant", contentIndex), "");
        return;
      case "text_delta": {
        this.markDelta();
        const id = this.streamItemId("assistant", contentIndex);
        const next = (this.textBuffers.get(id) ?? "") + String(event.delta ?? "");
        this.textBuffers.set(id, next);
        this.scheduleFlush(id, "assistant");
        return;
      }
      case "text_end": {
        const id = this.streamItemId("assistant", contentIndex);
        this.textBuffers.set(id, String(event.content ?? this.textBuffers.get(id) ?? ""));
        this.flush(id, "assistant");
        return;
      }
      case "thinking_start":
        this.textBuffers.set(this.streamItemId("reasoning", contentIndex), "");
        return;
      case "thinking_delta": {
        this.markDelta();
        const id = this.streamItemId("reasoning", contentIndex);
        const next = (this.textBuffers.get(id) ?? "") + String(event.delta ?? "");
        this.textBuffers.set(id, next);
        this.scheduleFlush(id, "reasoning");
        return;
      }
      case "thinking_end": {
        const id = this.streamItemId("reasoning", contentIndex);
        this.textBuffers.set(id, String(event.content ?? this.textBuffers.get(id) ?? ""));
        this.flush(id, "reasoning");
        return;
      }
      case "error": {
        const message = messageText((event.error as Json | undefined)?.content) ?? "OmO stream error";
        this.item({ type: "error", id: `stream-error-${this.idPrefix}-${this.turnSeq}-${this.messageSeq}`, message });
        return;
      }
      default:
        return;
    }
  }

  private scheduleFlush(id: string, kind: "assistant" | "reasoning"): void {
    if (this.flushTimers.has(id)) return;
    const timer = setTimeout(() => {
      this.flushTimers.delete(id);
      this.flush(id, kind);
    }, STREAM_FLUSH_MS);
    this.flushTimers.set(id, timer);
  }

  private flush(id: string, kind: "assistant" | "reasoning", force = false): void {
    const timer = this.flushTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.flushTimers.delete(id);
    }
    const text = this.textBuffers.get(id);
    if (text === undefined || text === "") return;
    // A snapshot whose end is only the start of a classified value waits for
    // the delta that completes it. A turn still ends: `flushAll` forces.
    if (!force && this.holdsSecretPrefix(text)) {
      this.scheduleFlush(id, kind);
      return;
    }
    if (kind === "reasoning") {
      this.item({ type: "reasoning", id, text });
      return;
    }
    this.publishVisibleText("assistant", id, text);
  }

  private flushAll(force = true): void {
    for (const id of [...this.textBuffers.keys()]) {
      this.flush(id, id.startsWith("reasoning-") ? "reasoning" : "assistant", force);
    }
  }

  /**
   * Publish the final text under each text block's real content index.
   *
   * contentIndex in OmO stream events indexes the message content array
   * (thinking and toolCall blocks included), so a streamed text block that
   * follows thinking lives at index 1, not 0. Publishing the final snapshot
   * under a hardcoded 0 created a second timeline item with a different id —
   * the visible duplicate answer. Blocks that streamed already own their
   * buffer id, so this only refreshes that id's snapshot; unstreamed text
   * (string content, silent providers) falls back to index 0.
   */
  private handleMessageEnd(raw: unknown): void {
    if (roleOf(raw) !== "assistant") return;
    const message = raw as Json;
    this.captureTurnStep(message);
    const usage = usageFromValue(message.usage);
    if (usage) this.turnUsage = usage;
    const content = message.content;
    if (Array.isArray(content)) {
      let published = false;
      for (let index = 0; index < content.length; index += 1) {
        const part = content[index];
        if (typeof part !== "object" || part === null) continue;
        const text = (part as Json).text;
        if (typeof text !== "string" || !text.trim()) continue;
        const id = this.streamItemId("assistant", index);
        this.textBuffers.set(id, text);
        this.flush(id, "assistant");
        published = true;
      }
      if (published) return;
    }
    const text = messageText(content);
    if (!text) return;
    const id = this.streamItemId("assistant", 0);
    this.textBuffers.set(id, text);
    this.flush(id, "assistant");
  }

  /**
   * OmO's durable entry id for a message it just stored.
   *
   * The user bubble published at prompt time has no provider id yet, and Paseo
   * refuses to rewind a submitted prompt the provider has not acknowledged.
   * Matching the entry back to its prompt and publishing the bubble again under
   * a fresh id with that entry id is what lets the daemon record
   * `providerMessageId`; the repeated text under a new id survives the daemon's
   * identical-snapshot filter, which would drop it under the original id.
   */
  private handleEntryAppended(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const entry = raw as Json;
    if (entry.type !== "message") return;
    const message = entry.message;
    if (typeof message !== "object" || message === null) return;
    if (roleOf(message) !== "user") return;
    const entryId = typeof entry.id === "string" ? entry.id : undefined;
    if (!entryId) return;
    const text = messageText((message as Json).content) ?? "";
    const index = this.pendingUserEchoes.findIndex((pending) => samePrompt(pending.promptText, text));
    if (index < 0) return;
    const pending = this.pendingUserEchoes.splice(index, 1)[0];
    if (!pending) return;
    this.item({
      type: "user_message",
      id: `${pending.itemId}-entry`,
      text: pending.visibleText || pending.promptText,
      clientMessageId: pending.clientMessageId,
      messageId: entryId,
      revertToken: entryId,
    });
  }

  private handleTool(event: OmoEvent): void {
    const callId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
    if (!callId) return;
    if (event.type === "tool_execution_start") {
      this.turnToolStarts.set(callId, Date.now());
    } else if (event.type === "tool_execution_end") {
      const startedAt = this.turnToolStarts.get(callId);
      if (startedAt !== undefined) {
        this.turnToolStarts.delete(callId);
        this.turnToolRuns.push([startedAt, Date.now()]);
      }
    }
    const known = this.toolCalls.get(callId);
    const args = event.args !== undefined ? event.args : known?.args;
    this.toolCalls.set(callId, { name: toolName, args });

    if (toolName === "todo") {
      // The arguments only carry the list as it was submitted; every status the
      // turn moves through lives in the RESULT, so a card built from arguments
      // alone can never show a task as done.
      const items = todoItems(args, event.result);
      if (items) {
        // Paseo appends every published item as its own timeline row, even under
        // a stable id, so each publication is another card in the chat. Only a
        // list that actually READS differently earns one: the start event's
        // all-pending snapshot of a list that is about to be updated, and a
        // result that repeats the previous state, are the repeated cards the
        // user was looking at.
        this.pendingTodoItems = holdTodo(items).items;
        if (event.type !== "tool_execution_end") return;
      }
    }

    const id = `tool-${callId}`;
    if (event.type === "tool_execution_end") {
      const output = toolResultText(event.result);
      const failed = event.isError === true;
      this.item({
        type: "tool_call",
        id,
        callId,
        name: toolName,
        detail: toolCallDetail(toolName, args, output),
        ...(failed
          ? { status: "failed" as const, error: (output ?? "Tool call failed") as string }
          : { status: "completed" as const, error: null }),
      });
      this.toolCalls.delete(callId);
      return;
    }
    const partial = event.type === "tool_execution_update" ? toolResultText(event.partialResult) : undefined;
    this.item({
      type: "tool_call",
      id,
      callId,
      name: toolName,
      detail: toolCallDetail(toolName, args, partial),
      status: "running",
      error: null,
    });
  }

  private handleUiRequest(event: OmoEvent): void {
    const id = typeof event.id === "string" ? event.id : undefined;
    const method = typeof event.method === "string" ? event.method : "";
    if (!id) return;

    if (method === "notify") {
      const severity = event.notifyType === "error" ? "error" : event.notifyType === "warning" ? "warning" : "info";
      this.emit({
        type: "session.notice",
        sessionId: this.sessionId,
        notice: { id, severity, title: String(event.message ?? "OmO notice") },
      });
      return;
    }
    if (method === "confirm") {
      const title = String(event.title ?? "OmO needs confirmation");
      this.pendingUi.set(id, { method: "confirm", title, optionByAction: new Map() });
      this.emit({
        type: "session.permission",
        sessionId: this.sessionId,
        request: {
          id,
          name: "confirm",
          kind: "other",
          title,
          description: String(event.message ?? ""),
          actions: [
            { id: "allow", label: "Yes", behavior: "allow", variant: "primary" },
            { id: "deny", label: "No", behavior: "deny" },
          ],
        },
      });
      return;
    }
    if (method === "select") {
      const options = Array.isArray(event.options) ? event.options.filter((o): o is string => typeof o === "string") : [];
      const optionByAction = new Map<string, string>();
      const actions = options.slice(0, 8).map((label, index) => {
        const actionId = `option-${index}`;
        optionByAction.set(actionId, label);
        return { id: actionId, label, behavior: "allow" as const };
      });
      const title = String(event.title ?? "OmO needs a choice");
      // Same native question card as `question`, as one single-select question
      // with every option and no free text: OmO only accepts a listed value.
      const { input, form } = questionForm(
        [{ header: "Choice", question: title, options: options.map((label) => ({ label })), multiSelect: false }],
        false,
      );
      this.pendingUi.set(id, { method: "select", title, optionByAction, form });
      this.emit({
        type: "session.permission",
        sessionId: this.sessionId,
        request: {
          id,
          name: "select",
          kind: "question",
          title,
          input,
          actions: [...actions, { id: "deny", label: "Cancel", behavior: "deny" as const }],
        },
      });
      return;
    }
    if (method === "question") {
      const questions = (Array.isArray(event.questions) ? event.questions : []).filter(
        (q): q is Json => typeof q === "object" && q !== null,
      );
      const first = questions[0];
      if (!first) {
        this.proc.notify({ type: "extension_ui_response", id, cancelled: true });
        return;
      }
      const rawOptions = Array.isArray(first.options) ? first.options : [];
      const optionByAction = new Map<string, string>();
      const actions = rawOptions.slice(0, 8).flatMap((option, index) => {
        if (typeof option !== "object" || option === null) return [];
        const label = (option as Json).label;
        if (typeof label !== "string") return [];
        const actionId = `option-${index}`;
        optionByAction.set(actionId, label);
        return [{ id: actionId, label, behavior: "allow" as const }];
      });
      const title = String(first.question ?? first.header ?? "OmO has a question");
      const { input, form } = questionForm(questions);
      this.pendingUi.set(id, {
        method: "question",
        title,
        optionByAction,
        ...(typeof first.id === "string" ? { questionKey: first.id } : {}),
        form,
      });
      this.emit({
        type: "session.permission",
        sessionId: this.sessionId,
        request: {
          id,
          name: "question",
          kind: "question",
          title: String(first.header ?? "OmO has a question"),
          description: String(first.question ?? ""),
          input,
          actions: [...actions, { id: "deny", label: "Skip", behavior: "deny" as const }],
        },
      });
      return;
    }
    if (method === "input" || method === "editor") {
      // Paseo's permission surface has no free-text field; let OmO fall back.
      this.proc.notify({ type: "extension_ui_response", id, cancelled: true });
      this.emit({
        type: "session.notice",
        sessionId: this.sessionId,
        notice: {
          id,
          severity: "info",
          title: String(event.title ?? "OmO asked for text input"),
          description: "Free-text prompts are not supported in Paseo yet; OmO continued without an answer.",
        },
      });
    }
  }
}

function roleOf(message: unknown): string | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const role = (message as Json).role;
  return typeof role === "string" ? role : undefined;
}

/** The prompt text OmO stores for an RPC submission is the text it was sent. */
function samePrompt(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/** OmO message content is a string or an array of typed parts. */
export function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const value = part as Json;
    if (value.type === "text" && typeof value.text === "string") parts.push(value.text);
  }
  const text = parts.join("\n").trim();
  return text ? text : undefined;
}

function messageToolCalls(content: unknown): Array<{ id: string; name: string; arguments: unknown }> {
  if (!Array.isArray(content)) return [];
  const calls: Array<{ id: string; name: string; arguments: unknown }> = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const value = part as Json;
    if (value.type !== "toolCall") continue;
    if (typeof value.id !== "string" || typeof value.name !== "string") continue;
    calls.push({ id: value.id, name: value.name, arguments: value.arguments });
  }
  return calls;
}

/**
 * Why a `compaction_end` reports no finished compaction, or undefined on success.
 *
 * OmO sends `result:null` with `errorMessage` when compaction failed and
 * `aborted:true` when it was cancelled; only a `result` object means the
 * conversation was actually compacted.
 */
export function compactionFailure(event: OmoEvent): string | undefined {
  const error = typeof event.errorMessage === "string" ? event.errorMessage.trim() : "";
  if (error) return error;
  if (event.aborted === true) return "Compaction was cancelled";
  if (event.result === null || event.result === undefined) return "Compaction did not complete";
  return undefined;
}

export function usageOf(event: OmoEvent | undefined): ProviderUsage | undefined {
  if (!event) return undefined;
  const messages = event.messages;
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (typeof message !== "object" || message === null) continue;
    const usage = usageFromValue((message as Json).usage);
    if (usage) return usage;
  }
  return undefined;
}

/** Every finite field of one OmO assistant `usage`, including the prompt-cache write. */
function stepUsageFromValue(value: unknown): TurnStepUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Json;
  const usage: TurnStepUsage = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const field = record[key];
    if (typeof field === "number" && Number.isFinite(field)) usage[key] = field;
  }
  const cost = record.cost;
  const total = typeof cost === "object" && cost !== null ? (cost as Json).total : undefined;
  if (typeof total === "number" && Number.isFinite(total)) usage.costTotal = total;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** Wall time of a turn's tools, overlapping runs counted once. */
function totalToolTime(intervals: readonly (readonly [number, number])[]): number | undefined {
  if (intervals.length === 0) return undefined;
  return mergeTimeIntervals(intervals).reduce((sum, [start, end]) => sum + (end - start), 0);
}

/**
 * A Paseo usage read from one OmO `usage` object.
 *
 * OmO carries this on every assistant message (`message_end.message.usage`) and
 * inside `agent_end.messages`; `cost` nests the price, and anything that is not
 * a number stays unpublished so Paseo never renders a string as a cost.
 */
export function usageFromValue(value: unknown): ProviderUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Json;
  const input = typeof record.input === "number" ? record.input : undefined;
  const output = typeof record.output === "number" ? record.output : undefined;
  const cached = typeof record.cacheRead === "number" ? record.cacheRead : undefined;
  const cost = record.cost;
  const total = typeof cost === "object" && cost !== null ? (cost as Json).total : undefined;
  const totalCostUsd = typeof total === "number" ? total : undefined;
  if (input === undefined && output === undefined && cached === undefined && totalCostUsd === undefined) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
}

export function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : JSON.stringify(error);
}
