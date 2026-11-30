import { execFile } from "node:child_process";
import { type Dirent, readFileSync, type Stats } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";
import { agentDir } from "./omo-store.js";

/**
 * Paseo's `mcpServers` mapped onto OmO's extension contract.
 *
 * Phase 0 measured the boundary (`docs/reports/thin-provider-phase0.md`):
 * `pi.registerMcpServer` expands nothing, accepts no `type:"sse"`, and treats
 * any invalid declaration as a failure of the whole extension. So every value
 * is final here, only valid servers reach the file, and nothing is left for
 * OmO to expand or reinterpret.
 */
export interface McpMapping {
  servers: Array<{ name: string; config: Record<string, unknown> }>;
  skipped: Array<{ name: string; reason: string }>;
  warnings: Array<{ name: string; reason: string }>;
  /** Values the caller must redact from anything it publishes. */
  secrets: string[];
}

const LIFECYCLE = "eager";
/** Phase 0 E: the window only bounds the wait; `connected` is the real signal. */
const STARTUP_TIMEOUT_MS = 15_000;

/** `${VAR}` / `${VAR:-default}`. Names follow the shell's identifier shape. */
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Env names whose value is a credential. Deliberately narrow: `AUTHORS`,
 * `TOKENIZERS` and `AUTH_MODE` are not secrets, and redacting them would hide
 * ordinary configuration from diagnostics.
 */
const SENSITIVE_NAME =
  /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|PAT|AUTH)$|_KEY$/;

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-goog-api-key",
]);

function isSensitiveName(name: string): boolean {
  return SENSITIVE_NAME.test(name.toUpperCase());
}

/** Collect a header's credential: the token after a scheme, else the whole value. */
function headerSecret(value: string): string {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*\s+(.+)$/.exec(value);
  return (match?.[1] ?? value).trim();
}

/** The userinfo of `scheme://user:pass@host/...`, without parsing the URL. */
function urlUserinfo(url: string): string | undefined {
  const scheme = url.indexOf("://");
  if (scheme < 0) return undefined;
  const rest = url.slice(scheme + 3);
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf("@");
  return at > 0 ? authority.slice(0, at) : undefined;
}

interface Expansion {
  value: string;
  missing?: string;
  sensitive: boolean;
}

function expandTemplate(template: string, env: Readonly<Record<string, string>>): Expansion {
  let missing: string | undefined;
  let sensitive = false;
  const value = template.replace(VARIABLE, (_match, name: string, fallback?: string) => {
    const resolved = env[name];
    // Shell semantics: `${VAR:-default}` also covers a set-but-empty variable.
    const present = resolved !== undefined && resolved !== "";
    if (!present && fallback === undefined) {
      missing ??= name;
      return "";
    }
    if (isSensitiveName(name)) sensitive = true;
    return present ? resolved : (fallback ?? "");
  });
  return { value, ...(missing === undefined ? {} : { missing }), sensitive };
}

type Mapped = { config: Record<string, unknown> } | { reason: string };

function mapStdio(
  record: Record<string, unknown>,
  env: Readonly<Record<string, string>>,
  secrets: Set<string>,
): Mapped {
  const command = record.command;
  if (typeof command !== "string" || !command.trim()) return { reason: "stdio server needs a command" };
  const config: Record<string, unknown> = { type: "stdio", command };
  if (record.args !== undefined) {
    if (!Array.isArray(record.args)) return { reason: "stdio server args must be an array of strings" };
    const args: string[] = [];
    for (const entry of record.args) {
      if (typeof entry !== "string") return { reason: "stdio server args must be an array of strings" };
      const expansion = expandTemplate(entry, env);
      if (expansion.missing !== undefined) return { reason: `unresolved variable ${expansion.missing} in args` };
      args.push(expansion.value);
      // Phase 0 A2: OmO expands nothing, and args are visible in the process
      // list, so a credential that came through one still needs redaction.
      if (expansion.sensitive && expansion.value) secrets.add(expansion.value);
    }
    config.args = args;
  }
  if (record.env !== undefined) {
    if (typeof record.env !== "object" || record.env === null || Array.isArray(record.env)) {
      return { reason: "stdio server env must be an object of strings" };
    }
    const childEnv: Record<string, string> = {};
    for (const [name, entry] of Object.entries(record.env as Record<string, unknown>)) {
      if (typeof entry !== "string") return { reason: "stdio server env must be an object of strings" };
      const expansion = expandTemplate(entry, env);
      if (expansion.missing !== undefined) return { reason: `unresolved variable ${expansion.missing} in env` };
      childEnv[name] = expansion.value;
      if (isSensitiveName(name) && expansion.value) secrets.add(expansion.value);
    }
    config.env = childEnv;
  }
  return { config };
}

function mapHttp(record: Record<string, unknown>, secrets: Set<string>): Mapped {
  const url = record.url;
  if (typeof url !== "string" || !url.trim()) return { reason: "http server needs a url" };
  // Phase 0 A4: `type:"sse"` is rejected outright; streamable HTTP is the only
  // path, and the HTTP client falls back to SSE on its own.
  const config: Record<string, unknown> = { type: "http", url };
  if (record.headers !== undefined) {
    if (typeof record.headers !== "object" || record.headers === null || Array.isArray(record.headers)) {
      return { reason: "http server headers must be an object of strings" };
    }
    const headers: Record<string, string> = {};
    for (const [name, entry] of Object.entries(record.headers as Record<string, unknown>)) {
      if (typeof entry !== "string") return { reason: "http server headers must be an object of strings" };
      headers[name] = entry;
      if (SENSITIVE_HEADERS.has(name.toLowerCase())) {
        const secret = headerSecret(entry);
        if (secret) secrets.add(secret);
      }
    }
    if (Object.keys(headers).length > 0) config.headers = headers;
  }
  // OmO autodetects auth from an Authorization header and falls back to OAuth
  // on a 401; Paseo's config carries no auth choice, so pin it to none.
  // `oauth` is never emitted: OmO requires an object there, and `oauth:false`
  // fails the whole extension (A4).
  config.auth = false;
  const userinfo = urlUserinfo(url);
  if (userinfo) secrets.add(userinfo);
  return { config };
}

function mapOne(value: unknown, env: Readonly<Record<string, string>>, secrets: Set<string>): Mapped {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { reason: "server config is not an object" };
  const record = value as Record<string, unknown>;
  const mapped =
    record.type === "stdio"
      ? mapStdio(record, env, secrets)
      : record.type === "http" || record.type === "sse"
        ? mapHttp(record, secrets)
        : undefined;
  if (!mapped) return { reason: "unsupported server type" };
  if ("reason" in mapped) return mapped;
  if (record.alwaysLoad === true) mapped.config.exposure = "direct";
  mapped.config.lifecycle = LIFECYCLE;
  mapped.config.startupTimeoutMs = STARTUP_TIMEOUT_MS;
  return mapped;
}

/**
 * Keys `mcp.json` defines under `agentDir`. OmO gives the user's own file
 * precedence over an extension declaration, so an overlapping name still
 * injects - the warning is what tells the user their copy is the one in use.
 */
function globalMcpServerNames(env: Readonly<Record<string, string>>): Set<string> {
  try {
    const parsed = JSON.parse(readFileSync(join(agentDir(env), "mcp.json"), "utf8")) as { mcpServers?: unknown };
    const servers = parsed.mcpServers;
    return servers && typeof servers === "object" ? new Set(Object.keys(servers)) : new Set();
  } catch {
    return new Set();
  }
}

/**
 * Map Paseo's servers onto OmO extension declarations.
 *
 * `env` is process.env merged with the session env: `${VAR}` resolves against
 * it because OmO expands extension declarations nowhere (A2).
 */
export function mapMcpServers(
  input: Readonly<Record<string, ProviderMcpServerConfig>>,
  env: Readonly<Record<string, string>>,
): McpMapping {
  const servers: McpMapping["servers"] = [];
  const skipped: McpMapping["skipped"] = [];
  const warnings: McpMapping["warnings"] = [];
  const secrets = new Set<string>();
  const injected = new Map<string, string>();
  const global = globalMcpServerNames(env);

  for (const [rawName, rawConfig] of Object.entries(input)) {
    const name = rawName.trim();
    if (!name) {
      skipped.push({ name: rawName, reason: "server name is empty" });
      continue;
    }
    // Phase 0 A1: OmO accepts any name at all, so a name usable as a tool
    // prefix is this module's job.
    const sanitized = name.replace(/[^A-Za-z0-9_-]/g, "_");
    if (!sanitized) {
      skipped.push({ name: rawName, reason: "server name is empty after sanitizing" });
      continue;
    }
    const mapped = mapOne(rawConfig as unknown, env, secrets);
    if ("reason" in mapped) {
      skipped.push({ name: sanitized, reason: mapped.reason });
      continue;
    }
    const first = injected.get(sanitized);
    if (first !== undefined) {
      warnings.push({ name: sanitized, reason: `sanitized name collision with "${first}"` });
      continue;
    }
    injected.set(sanitized, name);
    servers.push({ name: sanitized, config: mapped.config });
    if (global.has(sanitized)) {
      warnings.push({ name: sanitized, reason: "global mcp.json shadows this server" });
    }
  }

  return { servers, skipped, warnings, secrets: [...secrets] };
}

export interface McpExtensionFile {
  dir: string;
  file: string;
  servers: string[];
  cleanup(): Promise<void>;
}

/** Directories this process owns, so a concurrent sweep never removes them. */
const activeDirs = new Set<string>();

function extensionSource(mapping: McpMapping): string {
  const registrations = mapping.servers.map(
    (server) => `  pi.registerMcpServer(${JSON.stringify(server.name)}, ${JSON.stringify(server.config)});`,
  );
  return `export default function (pi) {\n${registrations.join("\n")}${registrations.length > 0 ? "\n" : ""}}\n`;
}

function checkSyntax(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--check", file], (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * Write one session's extension file.
 *
 * It holds literal server config, so the directory and every file in it are
 * private to the user. `owner.json` names the writer's pid for a sweep run by
 * another process; it never carries a secret.
 */
export async function createMcpExtensionFile(
  mapping: McpMapping,
  options: { sessionId?: string } = {},
): Promise<McpExtensionFile> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-omo-mcp-"));
  const file = join(dir, "mcp-extension.mjs");
  try {
    await chmod(dir, 0o700);
    await writeFile(file, extensionSource(mapping), { encoding: "utf8", mode: 0o600 });
    await chmod(file, 0o600);
    const owner = {
      pid: process.pid,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      createdAt: new Date().toISOString(),
    };
    const ownerFile = join(dir, "owner.json");
    await writeFile(ownerFile, `${JSON.stringify(owner)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(ownerFile, 0o600);
    // OmO fails the whole extension on a syntax error and reports it only as a
    // stderr line, so the failure is surfaced here, where a caller can act.
    await checkSyntax(file);
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  activeDirs.add(dir);
  let cleaned = false;
  return {
    dir,
    file,
    servers: mapping.servers.map((server) => server.name),
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      activeDirs.delete(dir);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function ownerPidAlive(dir: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, "owner.json"), "utf8")) as { pid?: unknown };
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM means the process exists but belongs to another user.
      return (error as { code?: string }).code === "EPERM";
    }
  } catch {
    return false;
  }
}

/**
 * Remove extension directories left behind by a crashed session.
 *
 * A directory survives only while it is fresh, owned by this process, or its
 * writer's pid is alive. Everything else is garbage from a previous run: OmO
 * keeps no reference to a file it was not started with.
 */
export async function sweepStaleMcpExtensions(
  options: { activeDirs?: Iterable<string>; now?: number; maxAgeMs?: number } = {},
): Promise<string[]> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
  const active = new Set<string>(activeDirs);
  for (const dir of options.activeDirs ?? []) active.add(dir);
  const root = tmpdir();
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("paseo-omo-mcp-")) continue;
    const path = join(root, entry.name);
    if (active.has(path)) continue;
    let info: Stats;
    try {
      info = await stat(path);
    } catch {
      continue;
    }
    if (now - info.mtimeMs <= maxAgeMs) continue;
    if (await ownerPidAlive(path)) continue;
    try {
      await rm(path, { recursive: true, force: true });
      removed.push(path);
    } catch (error) {
      // Another sweep won the race; only ENOENT is expected, and a directory
      // that is still there is retried by the next sweep.
      if ((error as { code?: string }).code !== "ENOENT") continue;
    }
  }
  return removed;
}

/** Longest first, so a shorter secret cannot re-match part of a lengthier one. */
export function redactMcpSecrets(text: string, secrets: readonly string[]): string {
  const ordered = [...new Set(secrets)].filter((secret) => secret.length > 0).sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const secret of ordered) redacted = redacted.split(secret).join("[redacted]");
  return redacted;
}
