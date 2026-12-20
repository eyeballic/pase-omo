import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_PROFILE_METADATA_KEY } from "../shared/agent-profile.js";
import { matchAgentProfile, registerAgentProfileHook } from "./agent-profile.js";

const COORDINATOR_PROMPT = "You are the Paseo Workbench coordinator. Delegate every change.";

const profiles = [
  {
    id: "preset-flash",
    name: "DeepSeek V4.1 Flash",
    provider: "omo-mcp",
    model: "eyeball/deepseek-v4.1-flash",
  },
  {
    id: "coordinator",
    name: "Paseo 코디네이터",
    icon: "sparkles",
    provider: "omo-mcp",
    model: "eyeball/deepseek-v4.1-flash",
    systemPrompt: COORDINATOR_PROMPT,
    options: { private: true },
  },
  {
    id: "no-model",
    name: "No Model Profile",
    provider: "opencode",
    systemPrompt: "no model prompt",
  },
];

type AgentCreateRequest = {
  config: {
    provider?: string;
    model?: string;
    modeId?: string;
    thinkingOptionId?: string;
    systemPrompt?: string;
  };
  metadata?: Record<string, unknown>;
  env?: Record<string, string>;
  workspaceId?: string | null;
};

type HookContext = { paseo: { config: { get: () => Promise<unknown> } } };
type HookHandler = (payload: { request: AgentCreateRequest }, context: HookContext) => Promise<unknown>;

function hookStub(options: { config?: unknown; getRejects?: Error } = {}) {
  let handler: HookHandler | null = null;
  let hookName: string | null = null;
  let configGetCalls = 0;
  const server = {
    addHook(name: string, fn: HookHandler) {
      hookName = name;
      handler = fn;
      return () => {};
    },
  };
  const cleanup = registerAgentProfileHook(server as never);
  const context: HookContext = {
    paseo: {
      config: {
        get: async () => {
          configGetCalls += 1;
          if (options.getRejects) throw options.getRejects;
          return { requestId: "req-1", config: options.config ?? { agentProfiles: profiles } };
        },
      },
    },
  };
  return {
    cleanup,
    hookName: () => hookName,
    configGetCalls: () => configGetCalls,
    run: async (request: AgentCreateRequest) => {
      if (!handler) throw new Error("hook not registered");
      return handler({ request }, context);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("matchAgentProfile", () => {
  it("returns only the tag for a matching systemPrompt, provider and model", () => {
    const tag = matchAgentProfile(
      {
        provider: "omo-mcp",
        model: "eyeball/deepseek-v4.1-flash",
        systemPrompt: `  ${COORDINATOR_PROMPT}\n`,
      },
      profiles,
    );

    expect(tag).toEqual({ id: "coordinator", name: "Paseo 코디네이터", icon: "sparkles" });
    expect(JSON.stringify(tag)).not.toContain(COORDINATOR_PROMPT);
    expect(tag).not.toHaveProperty("options");
  });

  it("never matches a profile without a systemPrompt, even when provider and model agree", () => {
    expect(
      matchAgentProfile(
        {
          provider: "omo-mcp",
          model: "eyeball/deepseek-v4.1-flash",
          systemPrompt: "some prompt",
        },
        profiles,
      ),
    ).toBeNull();

    expect(
      matchAgentProfile(
        {
          provider: "omo-mcp",
          model: "eyeball/deepseek-v4.1-flash",
          systemPrompt: "some prompt",
        },
        [
          {
            id: "blank",
            name: "Blank Prompt Preset",
            provider: "omo-mcp",
            model: "eyeball/deepseek-v4.1-flash",
            systemPrompt: "   ",
          },
        ],
      ),
    ).toBeNull();
  });

  it("requires systemPrompt, provider and non-empty profile model to agree", () => {
    expect(
      matchAgentProfile({ provider: "omo-mcp", model: "eyeball/deepseek-v4.1-flash", systemPrompt: "other" }, profiles),
    ).toBeNull();
    expect(
      matchAgentProfile(
        { provider: "opencode", model: "eyeball/deepseek-v4.1-flash", systemPrompt: COORDINATOR_PROMPT },
        profiles,
      ),
    ).toBeNull();
    expect(
      matchAgentProfile(
        { provider: "omo-mcp", model: "eyeball/other-model", systemPrompt: COORDINATOR_PROMPT },
        profiles,
      ),
    ).toBeNull();
    expect(matchAgentProfile({ provider: "omo-mcp", model: "eyeball/deepseek-v4.1-flash" }, profiles)).toBeNull();
    expect(
      matchAgentProfile({ provider: "omo-mcp", systemPrompt: "   " }, profiles),
    ).toBeNull();
  });

  it("accepts a profile with no model when provider and systemPrompt agree", () => {
    expect(
      matchAgentProfile({ provider: "opencode", model: "anything", systemPrompt: "no model prompt" }, profiles),
    ).toEqual({ id: "no-model", name: "No Model Profile" });
    expect(
      matchAgentProfile({ provider: "opencode", systemPrompt: "no model prompt" }, "not-an-array"),
    ).toBeNull();
  });
});

describe("registerAgentProfileHook", () => {
  it("registers the agent.create.before hook", () => {
    const stub = hookStub();
    expect(stub.hookName()).toBe("agent.create.before");
    stub.cleanup();
  });

  it("does not read daemon config when the creation config has no systemPrompt", async () => {
    const stub = hookStub();
    const request: AgentCreateRequest = {
      config: { provider: "omo-mcp", model: "eyeball/deepseek-v4.1-flash", systemPrompt: "  " },
    };

    expect(await stub.run(request)).toBeUndefined();
    expect(stub.configGetCalls()).toBe(0);
    stub.cleanup();
  });

  it("adds the profile tag to metadata while preserving existing keys", async () => {
    const stub = hookStub();
    const request: AgentCreateRequest = {
      config: {
        provider: "omo-mcp",
        model: "eyeball/deepseek-v4.1-flash",
        systemPrompt: COORDINATOR_PROMPT,
      },
      metadata: { existing: "kept", nested: { ok: true } },
      workspaceId: "wks-1",
    };

    expect(await stub.run(request)).toEqual({
      ...request,
      metadata: {
        existing: "kept",
        nested: { ok: true },
        [AGENT_PROFILE_METADATA_KEY]: { id: "coordinator", name: "Paseo 코디네이터", icon: "sparkles" },
      },
    });
    expect(stub.configGetCalls()).toBe(1);
    stub.cleanup();
  });

  it("leaves a non-matching creation request untouched", async () => {
    const stub = hookStub();
    expect(
      await stub.run({
        config: { provider: "omo-mcp", model: "eyeball/other-model", systemPrompt: COORDINATOR_PROMPT },
        metadata: { existing: "kept" },
      }),
    ).toBeUndefined();
    stub.cleanup();
  });

  it("treats a non-array agentProfiles value as no match", async () => {
    const stub = hookStub({ config: { agentProfiles: "broken" } });
    expect(
      await stub.run({
        config: {
          provider: "omo-mcp",
          model: "eyeball/deepseek-v4.1-flash",
          systemPrompt: COORDINATOR_PROMPT,
        },
      }),
    ).toBeUndefined();
    stub.cleanup();
  });

  it("never blocks creation when reading daemon config fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const stub = hookStub({ getRejects: new Error("config rpc unavailable") });

    await expect(
      stub.run({
        config: {
          provider: "omo-mcp",
          model: "eyeball/deepseek-v4.1-flash",
          systemPrompt: COORDINATOR_PROMPT,
        },
      }),
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledOnce();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("[omo-profile]");
    stub.cleanup();
  });
});
