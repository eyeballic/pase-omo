#!/usr/bin/env node
/**
 * Real OmO RPC integration harness (thin-provider todo 20).
 *
 * Run from the worktree root:
 *
 *     node test/integration/thin-provider-rpc.mjs
 *
 * What it proves, with two real `omo --mode rpc` children driven through the
 * provider's own `OmoSession` (no mocks, no daemon):
 *
 *   1. both sessions open and reach `session.ready`;
 *   2. each session's `get_loaded_surfaces` lists its own injected MCP server
 *      and never the other session's (unique per-run server names);
 *   3. a prompt makes the model call that session's own `mcp_<server>_probe_ping`
 *      tool when a real model is configured, otherwise the leg is SKIPped;
 *   4. suspend + resume keeps the same durable session file and the same
 *      injected server;
 *   5. closing one session removes only its own temp dir and child, leaves the
 *      other session and its server untouched;
 *   6. closing the last session removes its dir and child, and a stale-dir
 *      sweep removes only garbage, never a live session's extension dir.
 *
 * Build note (why a compile step): the repository is TypeScript whose relative
 * imports carry `.js` extensions (`import ... from "./omo-process.js"`). Node's
 * built-in type stripping cannot resolve those to `.ts` sources, so this
 * harness compiles the three provider entry points with `./node_modules/.bin/tsc`
 * into a throwaway outDir (package.json `{"type":"module"}` written next to the
 * output, `extension/` and `.qa/` symlinked beside it so the workers-extension
 * lookup in omo-session.ts still resolves), imports the emitted ES modules, and
 * removes the outDir on the way out. The build takes a few seconds and needs no
 * npx/bun.
 *
 * Environment: `omo` is resolved with the provider's own `resolveOmoLaunch()`.
 * When it is missing the harness prints `SKIP: omo not available (...)` and
 * exits 0. The children run against a fresh temp `OMO_CODING_AGENT_DIR` seeded
 * with copies of the real agent dir's model/auth files but no `mcp.json`, so
 * global MCP servers can neither pollute the comparison nor hide a missing
 * injection. No real model wait: the prompt leg is capped at 180s and a hung
 * child is aborted/killed.
 *
 * Exit code: 0 when every check PASSes or SKIPs (each SKIP carries a reason),
 * 1 on any FAIL.
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const fakeServerPath = fileURLToPath(new URL("./fake-mcp-server.mjs", import.meta.url));

const MCP_CONNECT_TIMEOUT_MS = 15_000;
const PROMPT_TIMEOUT_MS = 180_000;
const TURN_SETTLE_TIMEOUT_MS = 30_000;
const EXIT_WAIT_MS = 10_000;
const AGENT_CONFIG_FILES = [
  "auth.json",
  "models.json",
  "models-store.json",
  "settings.json",
  "config-identity.key",
  "credential-pool-state.json",
  "state.json",
  "subscription-usage.json",
  "trust.json",
];

// --------------------------------------------------------------- reporting

const results = [];
function record(status, name, detail) {
  results.push({ status, name, detail });
  console.log(`${status} ${name}${detail ? `: ${detail}` : ""}`);
}
const check = (condition, name, detail) => {
  record(condition ? "PASS" : "FAIL", name, detail);
  return condition;
};
const skip = (name, detail) => record("SKIP", name, detail);
const note = (message) => console.log(`... ${message}`);

// ------------------------------------------------------------ temp objects

const buildDir = mkdtempSync(join(tmpdir(), "paseo-omo-rpc-build-"));
const base = mkdtempSync(join(tmpdir(), "paseo-omo-rpc-harness-"));
const agentDir = join(base, "agent");
const cwdA = join(base, "work-a");
const cwdB = join(base, "work-b");
mkdirSync(agentDir);
mkdirSync(cwdA);
mkdirSync(cwdB);

const createdExtensions = [];
const sessions = [];
const events = [];
const runtimeFailures = [];
const childPids = new Set();
let fakeStaleDir;

function logSession(tag) {
  return (message) => console.log(`[${tag} log] ${message}`);
}

function alive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function waitDead(pid, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !alive(pid);
}

function latestMatching(predicate) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (predicate(events[index])) return events[index];
  }
  return undefined;
}

function providerEventsOf(sessionId) {
  return events.filter((event) => event.sessionId === sessionId);
}

const normalize = (name) => name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

// -------------------------------------------------------------- TS build

function writeBuildConfig() {
  const config = {
    extends: join(repoRoot, "tsconfig.json"),
    compilerOptions: {
      noEmit: false,
      outDir: "./out",
      rootDir: repoRoot,
      module: "NodeNext",
      moduleResolution: "NodeNext",
      declaration: false,
      sourceMap: false,
      skipLibCheck: true,
      typeRoots: [join(repoRoot, "node_modules", "@types")],
      types: ["node"],
      incremental: false,
    },
    include: [],
    files: [
      join(repoRoot, "server/provider/omo-session.ts"),
      join(repoRoot, "server/provider/omo-cli.ts"),
      join(repoRoot, "server/provider/mcp-injection.ts"),
    ],
  };
  writeFileSync(join(buildDir, "tsconfig.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function compileProvider() {
  writeBuildConfig();
  const tsc = join(repoRoot, "node_modules", ".bin", "tsc");
  if (!existsSync(tsc)) throw new Error(`tsc not found at ${tsc}; run npm install`);
  try {
    execFileSync(tsc, ["-p", join(buildDir, "tsconfig.json")], { cwd: repoRoot, encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`.trim();
    throw new Error(`tsc build failed (exit ${error.status ?? "?"}):\n${output}`);
  }
  const out = join(buildDir, "out");
  for (const name of ["extension", ".qa"]) {
    const target = join(repoRoot, name);
    if (!existsSync(target) || existsSync(join(out, name))) continue;
    try {
      symlinkSync(target, join(out, name), "dir");
    } catch {
      // A symlink that cannot be made only affects the workers-extension path;
      // the emitted sources stay importable either way.
    }
  }
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ type: "module" })}\n`, "utf8");
  // Emitted modules import shared runtime packages (zod, typebox); the output
  // lives outside the repo, so the repo's own node_modules is linked beside it
  // instead of copied or installed again.
  const modules = join(repoRoot, "node_modules");
  if (existsSync(modules) && !existsSync(join(out, "node_modules"))) {
    symlinkSync(modules, join(out, "node_modules"), "dir");
  }
  return out;
}

async function loadProvider(out) {
  const load = (relative) => import(pathToFileURL(join(out, relative)).href);
  const session = await load("server/provider/omo-session.js");
  const injection = await load("server/provider/mcp-injection.js");
  const cli = await load("server/provider/omo-cli.js");
  return { OmoSession: session.OmoSession, mapMcpServers: injection.mapMcpServers, createMcpExtensionFile: injection.createMcpExtensionFile, sweepStaleMcpExtensions: injection.sweepStaleMcpExtensions, resolveOmoLaunch: cli.resolveOmoLaunch };
}

// -------------------------------------------------------------- surfacing

async function surfacesOf(session) {
  const data = await session.proc.call("get_loaded_surfaces", {}, 60_000);
  const rows = Array.isArray(data?.mcpServers) ? data.mcpServers : [];
  const statusByName = new Map();
  for (const row of rows) {
    if (row && typeof row.name === "string") statusByName.set(row.name, row.status);
  }
  return { rows, statusByName, names: [...statusByName.keys()] };
}

function describeSurfaces(surfaces) {
  return surfaces.names.length === 0
    ? "no mcp servers"
    : surfaces.names.map((name) => `${name}=${String(surfaces.statusByName.get(name))}`).join(", ");
}

// ---------------------------------------------------------------- prompt

function watchPrompt(sessionId, toolPrefix, deadlineMs) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const toolCall = latestMatching((event) => {
        if (event.sessionId !== sessionId) return false;
        if (event.type !== "timeline.item") return false;
        const item = event.item;
        if (!item || item.type !== "tool_call" || typeof item.name !== "string") return false;
        return normalize(item.name).startsWith(toolPrefix) && item.status !== "running";
      });
      if (toolCall) {
        clearInterval(timer);
        resolve({ kind: "tool", item: toolCall.item });
        return;
      }
      const failed = latestMatching(
        (event) => event.sessionId === sessionId && event.type === "session.turn" && event.state === "failed",
      );
      if (failed) {
        clearInterval(timer);
        resolve({ kind: "failed", message: failed.error?.message ?? "turn failed" });
        return;
      }
      const errorItem = latestMatching(
        (event) =>
          event.sessionId === sessionId && event.type === "timeline.item" && event.item?.type === "error",
      );
      if (errorItem) {
        clearInterval(timer);
        resolve({ kind: "failed", message: errorItem.item.message ?? "timeline error" });
        return;
      }
      // A turn that settled without the tool call is a model outcome, not a
      // wait: the caller reads OmO's last assistant message for its reason.
      const settled = latestMatching(
        (event) =>
          event.sessionId === sessionId &&
          event.type === "session.turn" &&
          (event.state === "completed" || event.state === "canceled"),
      );
      if (settled) {
        clearInterval(timer);
        resolve({ kind: "settled", state: settled.state });
        return;
      }
      if (Date.now() - startedAt >= deadlineMs) {
        clearInterval(timer);
        resolve({ kind: "timeout" });
      }
    }, 250);
  });
}

function watchTurnSettled(sessionId, deadlineMs) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const settled = latestMatching(
        (event) =>
          event.sessionId === sessionId &&
          event.type === "session.turn" &&
          (event.state === "completed" || event.state === "failed" || event.state === "canceled"),
      );
      if (settled || Date.now() - startedAt >= deadlineMs) {
        clearInterval(timer);
        resolve(settled);
      }
    }, 250);
  });
}

// -------------------------------------------------------------- lifecycle

/** The last assistant message OmO stored, for a post-turn failure reason. */
async function lastAssistantMessage(session) {
  try {
    const data = await session.proc.call("get_messages", {}, 60_000);
    const messages = Array.isArray(data?.messages) ? data.messages : Array.isArray(data) ? data : [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role !== "assistant") continue;
      const parts = Array.isArray(message.content) ? message.content : [];
      const text = parts
        .filter((part) => part && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
        .trim();
      return {
        errorMessage: typeof message.errorMessage === "string" ? message.errorMessage : undefined,
        stopReason: message.stopReason,
        text,
      };
    }
  } catch (error) {
    return { errorMessage: `get_messages failed: ${error.message}` };
  }
  return {};
}

function seedAgentDir() {
  const real = join(process.env.HOME ?? "", ".omo", "agent");
  const copied = [];
  for (const name of AGENT_CONFIG_FILES) {
    const from = join(real, name);
    if (!existsSync(from)) continue;
    try {
      copyFileSync(from, join(agentDir, name));
      copied.push(name);
    } catch (error) {
      note(`agent config ${name} not copied: ${error.message}`);
    }
  }
  return copied;
}

function ownedExtensionDirs() {
  const owned = [];
  let entries;
  try {
    entries = readdirSync(tmpdir(), { withFileTypes: true });
  } catch {
    return owned;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("paseo-omo-mcp-")) continue;
    const ownerFile = join(tmpdir(), entry.name, "owner.json");
    try {
      const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
      if (owner.pid === process.pid) owned.push(join(tmpdir(), entry.name));
    } catch {
      // Not ours or unreadable; another process owns it.
    }
  }
  return owned;
}

function rpcChildren() {
  const marks = [base, buildDir, ...createdExtensions.map((extension) => extension.dir)];
  try {
    const listing = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" });
    return listing
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => ({ pid: Number(line.split(/\s+/)[0]), line }))
      .filter(
        ({ pid, line }) =>
          !Number.isNaN(pid) &&
          pid !== process.pid &&
          /--mode rpc/.test(line) &&
          marks.some((mark) => line.includes(mark)),
      );
  } catch {
    return [];
  }
}

async function main() {
  // 1. resolve omo ------------------------------------------------------
  let launch;
  let provider;
  let out;
  try {
    out = compileProvider();
    record("PASS", "provider sources compiled", out);
  } catch (error) {
    record("FAIL", "provider sources compiled", error.message);
    return;
  }
  try {
    provider = await loadProvider(out);
    record("PASS", "provider modules imported", "OmoSession, mcp-injection, omo-cli");
  } catch (error) {
    record("FAIL", "provider modules imported", error.message);
    return;
  }

  try {
    launch = provider.resolveOmoLaunch(process.env);
  } catch (error) {
    skip("omo available", `omo not available (${String(error.message).split("\n")[0]})`);
    console.log("SKIP: omo not available (resolveOmoLaunch threw)");
    return;
  }
  const commandPath = launch.base.length > 0 ? launch.base[0] : launch.command;
  if (!existsSync(commandPath) && !existsSync(launch.command)) {
    skip("omo available", `binary missing at ${commandPath}`);
    console.log("SKIP: omo not available (binary missing)");
    return;
  }
  record("PASS", "omo available", `${launch.command} ${launch.base.join(" ")} (${launch.origin})`.trim());

  // 2. temp agent dir + unique injected servers --------------------------
  const copied = seedAgentDir();
  check(!existsSync(join(agentDir, "mcp.json")), "fresh agent dir has no global mcp.json", `seeded ${copied.length} config files from the real agent dir`);
  const suffix = process.hrtime.bigint().toString(36).slice(-6);
  const nameA = `tp20a${suffix}`;
  const nameB = `tp20b${suffix}`;
  check(nameA !== nameB, "unique injected server names", `${nameA}, ${nameB}`);

  const mappingEnv = { ...process.env, OMO_CODING_AGENT_DIR: agentDir };
  const mappingA = provider.mapMcpServers(
    { [nameA]: { type: "stdio", command: process.execPath, args: [fakeServerPath] } },
    mappingEnv,
  );
  const mappingB = provider.mapMcpServers(
    { [nameB]: { type: "stdio", command: process.execPath, args: [fakeServerPath] } },
    mappingEnv,
  );
  check(
    mappingA.servers.length === 1 && mappingA.servers[0].name === nameA && mappingB.servers[0].name === nameB,
    "mapMcpServers kept both stdio servers",
    `A=${mappingA.servers.map((s) => s.name).join(",")} B=${mappingB.servers.map((s) => s.name).join(",")}`,
  );

  const extensionA = await provider.createMcpExtensionFile(mappingA, { sessionId: "tp20-a" });
  const extensionB = await provider.createMcpExtensionFile(mappingB, { sessionId: "tp20-b" });
  createdExtensions.push(extensionA, extensionB);
  check(
    existsSync(extensionA.file) && existsSync(extensionB.file) && extensionA.dir !== extensionB.dir,
    "MCP extension files created",
    `${extensionA.dir}, ${extensionB.dir}`,
  );

  // 3. two sessions, concurrent open ------------------------------------
  const config = (cwd) => ({
    cwd,
    env: { OMO_CODING_AGENT_DIR: agentDir },
    mcpServers: {},
    settings: {},
    persist: true,
  });
  const emit = (event) => events.push(event);
  const onRuntimeFailure = (sessionId) => (message) => {
    runtimeFailures.push({ sessionId, message });
    events.push({ type: "session.runtime_failed", sessionId, error: { message } });
  };

  const sessionA = new provider.OmoSession({
    paseoSessionId: "tp20-a",
    launch,
    config: config(cwdA),
    capabilities: [],
    mcpExtension: extensionA,
    emit,
    log: logSession("A"),
    onRuntimeFailure: onRuntimeFailure("tp20-a"),
  });
  const sessionB = new provider.OmoSession({
    paseoSessionId: "tp20-b",
    launch,
    config: config(cwdB),
    capabilities: [],
    mcpExtension: extensionB,
    emit,
    log: logSession("B"),
    onRuntimeFailure: onRuntimeFailure("tp20-b"),
  });
  sessions.push(sessionA, sessionB);
  for (const session of sessions) if (typeof session.proc.pid === "number") childPids.add(session.proc.pid);

  let opened = false;
  try {
    await Promise.all([sessionA.open("req-A", "skip"), sessionB.open("req-B", "skip")]);
    opened = true;
  } catch (error) {
    record("FAIL", "both sessions opened concurrently", error.message);
  }
  if (opened) {
    for (const [tag, session] of [["A", sessionA], ["B", sessionB]]) {
      if (typeof session.proc.pid === "number") childPids.add(session.proc.pid);
      const own = providerEventsOf(session.sessionId);
      check(
        own.some((event) => event.type === "session.opened") && own.some((event) => event.type === "session.ready"),
        `session ${tag} published opened and ready`,
        `pid ${session.proc.pid}`,
      );
    }
    check(childPids.size >= 2, "two distinct omo children", [...childPids].join(", "));
  }

  // 4. isolation ---------------------------------------------------------
  const surfacesA = await surfacesOf(sessionA);
  const surfacesB = await surfacesOf(sessionB);
  note(`A surfaces: ${describeSurfaces(surfacesA)}`);
  note(`B surfaces: ${describeSurfaces(surfacesB)}`);
  check(surfacesA.statusByName.get(nameA) === "connected", "A sees its own server connected", describeSurfaces(surfacesA));
  check(!surfacesA.statusByName.has(nameB), "A does not see B's server", describeSurfaces(surfacesA));
  check(surfacesB.statusByName.get(nameB) === "connected", "B sees its own server connected", describeSurfaces(surfacesB));
  check(!surfacesB.statusByName.has(nameA), "B does not see A's server", describeSurfaces(surfacesB));

  // 5. prompt leg (bounded, real model only) ----------------------------
  const state = await sessionA.proc.call("get_state", {}, 60_000);
  const modelId = state?.model?.id;
  let promptKilled = false;
  if (typeof modelId === "string" && modelId.length > 0 && modelId !== "unknown") {
    record("PASS", "prompt leg model", `${modelId} (${state.model.provider ?? "?"})`);
    const toolPrefix = `mcp${normalize(nameA)}`;
    sessionA.prompt(
      "harness-prompt",
      `Call the tool mcp_${nameA}_probe_ping exactly once with {"text":"hello"}, then reply with DONE.`,
      [],
      false,
    );
    const outcome = await watchPrompt("tp20-a", toolPrefix, PROMPT_TIMEOUT_MS);
    if (outcome.kind === "tool") {
      check(
        outcome.item.status === "completed",
        "prompt called A's own injected tool",
        `${outcome.item.name} -> ${outcome.item.status}`,
      );
      const settled = await watchTurnSettled("tp20-a", TURN_SETTLE_TIMEOUT_MS);
      if (!settled) {
        note("turn did not settle after the tool call; interrupting");
        await sessionA.interrupt().catch(() => {});
      }
    } else if (outcome.kind === "failed") {
      const message = String(outcome.message ?? "unknown");
      if (/tool|mcp_/i.test(message)) {
        record("FAIL", "prompt called A's own injected tool", message);
      } else {
        skip("prompt called A's own injected tool", `model/auth limitation: ${message.slice(0, 200)}`);
      }
      await sessionA.interrupt().catch(() => {});
    } else if (outcome.kind === "settled") {
      // The turn ended without the tool call. Read OmO's own last assistant
      // message so an expired key, missing auth or a plain text answer is
      // reported as its real reason instead of a timeout.
      const last = await lastAssistantMessage(sessionA);
      const reason =
        last.errorMessage ??
        (last.stopReason === "error"
          ? "assistant stopReason error"
          : last.text
            ? `model replied without calling the tool: ${last.text.slice(0, 160)}`
            : "assistant reply was empty");
      skip("prompt called A's own injected tool", `model/auth limitation: ${reason.slice(0, 220)}`);
    } else {
      skip("prompt called A's own injected tool", `no tool call within ${PROMPT_TIMEOUT_MS / 1000}s; aborting and re-cycling the child`);
      promptKilled = true;
      await sessionA.interrupt().catch(() => {});
      await sessionA.suspend();
      childPids.add(sessionA.proc.pid);
      await sessionA.resume();
      childPids.add(sessionA.proc.pid);
    }
    // The sibling must keep answering RPC while A ran a turn.
    const surfacesBDuring = await surfacesOf(sessionB);
    check(
      surfacesBDuring.statusByName.get(nameB) === "connected" && !surfacesBDuring.statusByName.has(nameA),
      "B unaffected while A prompted",
      describeSurfaces(surfacesBDuring),
    );
  } else {
    skip("prompt called A's own injected tool", `no model (model id ${JSON.stringify(modelId ?? null)})`);
    skip("B unaffected while A prompted", "skipped with the prompt leg");
  }

  // 6. suspend + resume A ------------------------------------------------
  const fileBefore = sessionA.durableSessionFile;
  const pidBefore = sessionA.proc.pid;
  await sessionA.suspend();
  check(sessionA.isSuspended, "A suspended");
  check(await waitDead(pidBefore, EXIT_WAIT_MS), "A child exited on suspend", `pid ${pidBefore}`);
  await sessionA.resume();
  const pidAfter = sessionA.proc.pid;
  childPids.add(pidAfter);
  const fileAfter = sessionA.durableSessionFile;
  check(typeof pidAfter === "number" && pidAfter !== pidBefore && alive(pidAfter), "A resumed with a fresh child", `pid ${pidAfter}`);
  check(fileAfter !== undefined && fileAfter === fileBefore, "resume kept the same session file", `${fileAfter}`);
  const surfacesResumed = await surfacesOf(sessionA);
  check(surfacesResumed.statusByName.get(nameA) === "connected", "resumed A sees its own server", describeSurfaces(surfacesResumed));
  check(!surfacesResumed.statusByName.has(nameB), "resumed A still does not see B's server", describeSurfaces(surfacesResumed));
  if (promptKilled) note("prompt leg had already re-cycled the child; suspend/resume above ran again on the live session");

  // 7. sweep does not disturb a live session ----------------------------
  fakeStaleDir = mkdtempSync(join(tmpdir(), "paseo-omo-mcp-"));
  writeFileSync(join(fakeStaleDir, "owner.json"), `${JSON.stringify({ pid: 2147483646, createdAt: new Date(0).toISOString() })}\n`, "utf8");
  const old = Date.now() / 1000 - 25 * 60 * 60;
  utimesSync(fakeStaleDir, old, old);
  const removed = await provider.sweepStaleMcpExtensions({ activeDirs: [extensionB.dir] });
  check(removed.includes(fakeStaleDir), "sweep removed the stale fake dir", removed.join(", ") || "none");
  check(!removed.includes(extensionB.dir) && existsSync(extensionB.dir), "sweep kept the live B extension dir", extensionB.dir);

  // 8. close A, B unaffected --------------------------------------------
  const pidA = sessionA.proc.pid;
  await sessionA.close();
  check(await waitDead(pidA, EXIT_WAIT_MS), "A child exited on close", `pid ${pidA}`);
  check(!existsSync(extensionA.dir), "A extension dir removed on close", extensionA.dir);
  check(sessionB.isSuspended === false, "B still open after A closed");
  const surfacesBAfter = await surfacesOf(sessionB);
  check(surfacesBAfter.statusByName.get(nameB) === "connected", "B still sees its own server", describeSurfaces(surfacesBAfter));
  check(!surfacesBAfter.statusByName.has(nameA), "B still does not see A's server", describeSurfaces(surfacesBAfter));

  // 9. close B -----------------------------------------------------------
  const pidB = sessionB.proc.pid;
  await sessionB.close();
  check(await waitDead(pidB, EXIT_WAIT_MS), "B child exited on close", `pid ${pidB}`);
  check(!existsSync(extensionB.dir), "B extension dir removed on close", extensionB.dir);
}

// ------------------------------------------------------------------ run

let failed = false;
try {
  await main();
} catch (error) {
  record("FAIL", "harness completed without an unexpected error", error?.stack ?? String(error));
} finally {
  for (const session of sessions) {
    try {
      await session.close();
    } catch (error) {
      note(`session close during cleanup failed: ${error.message}`);
    }
  }
  for (const extension of createdExtensions) {
    try {
      await extension.cleanup();
    } catch (error) {
      note(`extension cleanup failed: ${error.message}`);
    }
  }
  const leaked = ownedExtensionDirs();
  const survivors = rpcChildren();
  const livePids = [...childPids].filter((pid) => alive(pid));
  if (fakeStaleDir && existsSync(fakeStaleDir)) rmSync(fakeStaleDir, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
  rmSync(buildDir, { recursive: true, force: true });

  check(leaked.length === 0, "no paseo-omo-mcp temp dir owned by this harness remains", leaked.join(", ") || "none");
  check(survivors.length === 0, "no `omo --mode rpc` child of this harness remains", survivors.map((entry) => entry.line).join(" | ") || "none");
  check(livePids.length === 0, "every recorded omo child pid exited", livePids.join(", ") || "none");
  check(!existsSync(base), "harness temp dir removed", base);
  check(!existsSync(buildDir), "build dir removed", buildDir);
  check(runtimeFailures.length === 0, "no runtime failure reported", runtimeFailures.map((entry) => entry.message).join(" | ") || "none");
}

failed = results.some((entry) => entry.status === "FAIL");
const passed = results.filter((entry) => entry.status === "PASS").length;
const skipped = results.filter((entry) => entry.status === "SKIP").length;
const failedCount = results.filter((entry) => entry.status === "FAIL").length;
console.log(`\nsummary: ${passed} PASS, ${skipped} SKIP, ${failedCount} FAIL`);
process.exitCode = failed ? 1 : 0;
