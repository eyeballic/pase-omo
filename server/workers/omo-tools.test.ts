import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import extension, { registerWorkersTool, WorkersToolParams } from "../../extension/omo-tools.js";
import { PLUGIN_ID } from "../../shared/ids.js";
import type { RpcPeer } from "./chat-bridge.js";

let home: string;
beforeEach(async () => {
  // Keep ambient Paseo env out of the fallback test; env-identity cases stub it.
  vi.stubEnv("PASEO_AGENT_ID", "");
  vi.stubEnv("PASEO_WORKSPACE_ID", "");
  home = await mkdtemp(join(tmpdir(), "workers-tool-"));
  await mkdir(join(home, "agents", "project"), { recursive: true });
  await writeFile(join(home, "agents", "project", "parent.json"), JSON.stringify({
    id: "agent", workspaceId: "workspace", provider: "omo", persistence: { sessionId: "exact-session" },
  }));
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });

function capture(options?: Parameters<typeof registerWorkersTool>[1]) {
  const api = { registerTool: vi.fn() };
  const tool = options ? registerWorkersTool(api, options) : extension(api);
  expect(api.registerTool).toHaveBeenCalledOnce();
  expect(api.registerTool).toHaveBeenCalledWith(tool);
  expect(tool.name).toBe("paseo_workers");
  return tool;
}
it("default extension registers typed parameters", () => {
  expect(capture().parameters).toBe(WorkersToolParams);
});
it("prefers the injected Paseo agent identity over the session id", async () => {
  vi.stubEnv("PASEO_AGENT_ID", "env-agent");
  vi.stubEnv("PASEO_WORKSPACE_ID", "env-workspace");
  await writeFile(join(home, "agents", "project", "env-agent.json"), JSON.stringify({
    id: "env-agent", workspaceId: "env-workspace", provider: "omo-mcp", runtimeInfo: { sessionId: "env-session" }, config: { model: "env-model" },
  }));
  const peer: RpcPeer = { connect: vi.fn(async () => {}), close: vi.fn(async () => {}), invokePluginRpc: vi.fn(async () => ({ workers: [] })) };
  const tool = capture({ home, url: "ws://127.0.0.1:6779/ws", createPeer: () => peer });
  const getSessionId = vi.fn(() => "exact-session");
  const list = await tool.execute("call", { action: "list" }, undefined, undefined, { sessionManager: { getSessionId } });
  expect(list.isError).toBeUndefined();
  expect(peer.invokePluginRpc).toHaveBeenCalledWith(PLUGIN_ID, "workers.list", { agentId: "env-agent", workspaceId: "env-workspace" });
  expect(getSessionId).not.toHaveBeenCalled();
});
it("falls back to the session id when only one env identity key is present", async () => {
  vi.stubEnv("PASEO_AGENT_ID", "env-agent");
  const peer: RpcPeer = { connect: vi.fn(async () => {}), close: vi.fn(async () => {}), invokePluginRpc: vi.fn(async () => ({ workers: [] })) };
  const tool = capture({ home, url: "ws://127.0.0.1:6779/ws", createPeer: () => peer });
  const getSessionId = vi.fn(() => "exact-session");
  await tool.execute("call", { action: "list" }, undefined, undefined, { sessionManager: { getSessionId } });
  expect(getSessionId).toHaveBeenCalledOnce();
  expect(peer.invokePluginRpc).toHaveBeenCalledWith(PLUGIN_ID, "workers.list", { agentId: "agent", workspaceId: "workspace" });
});
it("invokes the actual registered launch/list/cancel/get tool using current session metadata", async () => {
  const record = {
    id: "worker", agentId: "agent", workspaceId: "workspace", sessionId: "00000000-0000-4000-8000-000000000001",
    title: "task", prompt: "task", cwd: "repo", repoRoot: "repo", branch: "branch", dependsOn: [],
    status: "cancelled", createdAt: "2026-09-09T00:00:00.000Z",
  };
  const peer: RpcPeer = { connect: vi.fn(async () => {}), close: vi.fn(async () => {}),
    invokePluginRpc: vi.fn(async (_plugin, method) => method === "workers.cancel" || method === "workers.get" ? { worker: record } : { workers: [] }),
  };
  const tool = capture({ home, url: "ws://127.0.0.1:6779/ws", createPeer: () => peer });
  const getSessionId = vi.fn(() => "exact-session");
  const ctx = { sessionManager: { getSessionId } };
  const list = await tool.execute("call", { action: "list" }, undefined, undefined, ctx);
  expect(list.content).toEqual([{ type: "text", text: JSON.stringify({ workers: [] }) }]);
  await tool.execute("call", { action: "launch", repoRoot: "repo", workers: [{ id: "worker", title: "task", prompt: "task" }] }, undefined, undefined, ctx);
  await tool.execute("call", { action: "cancel", workerId: "worker" }, undefined, undefined, ctx);
  await tool.execute("call", { action: "get", workerId: "worker" }, undefined, undefined, ctx);
  expect(peer.invokePluginRpc).toHaveBeenNthCalledWith(1, PLUGIN_ID, "workers.list", { agentId: "agent", workspaceId: "workspace" });
  expect(peer.invokePluginRpc).toHaveBeenNthCalledWith(2, PLUGIN_ID, "workers.launch", { agentId: "agent", workspaceId: "workspace", repoRoot: "repo", workers: [{ id: "worker", title: "task", prompt: "task", dependsOn: [] }] });
  expect(peer.invokePluginRpc).toHaveBeenNthCalledWith(3, PLUGIN_ID, "workers.cancel", { agentId: "agent", workspaceId: "workspace", workerId: "worker" });
  expect(peer.invokePluginRpc).toHaveBeenNthCalledWith(4, PLUGIN_ID, "workers.get", { agentId: "agent", workspaceId: "workspace", workerId: "worker" });
  expect(getSessionId).toHaveBeenCalledTimes(4);
  expect(peer.close).toHaveBeenCalledTimes(4);
  getSessionId.mockReturnValue("unmapped-session");
  const error = await tool.execute("call", { action: "list" }, undefined, undefined, ctx);
  expect(error.details).toMatchObject({ error: { code: "SESSION_MAPPING" } });
  expect(peer.invokePluginRpc).toHaveBeenCalledTimes(4);
});
