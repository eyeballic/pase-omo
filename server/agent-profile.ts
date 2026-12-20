import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AGENT_PROFILE_METADATA_KEY, type AgentProfileTag } from "../shared/agent-profile.js";

export type AgentProfileCreationConfig = {
  provider?: string | null;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  systemPrompt?: string | null;
};

type AgentProfileCandidate = {
  id?: unknown;
  name?: unknown;
  icon?: unknown;
  provider?: unknown;
  model?: unknown;
  systemPrompt?: unknown;
};

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Paseo stores no profile id on an agent, so the only durable creation signal is
// the profile's materialized config: a matching systemPrompt plus provider/model.
export function matchAgentProfile(
  config: AgentProfileCreationConfig,
  profiles: unknown,
): AgentProfileTag | null {
  const prompt = nonEmptyString(config.systemPrompt);
  if (prompt === null || !Array.isArray(profiles)) return null;

  const provider = config.provider ?? null;
  const model = config.model ?? null;

  for (const raw of profiles as readonly unknown[]) {
    if (typeof raw !== "object" || raw === null) continue;
    const candidate = raw as AgentProfileCandidate;
    const profilePrompt = nonEmptyString(candidate.systemPrompt);
    if (profilePrompt === null || profilePrompt !== prompt) continue;
    if (typeof candidate.provider !== "string" || candidate.provider !== provider) continue;
    const profileModel = nonEmptyString(candidate.model);
    if (profileModel !== null && profileModel !== model) continue;
    const id = nonEmptyString(candidate.id);
    const name = nonEmptyString(candidate.name);
    if (id === null || name === null) continue;
    const icon = nonEmptyString(candidate.icon);
    return icon === null ? { id, name } : { id, name, icon };
  }

  return null;
}

export function registerAgentProfileHook(server: PluginServerContext): PluginCleanup {
  return server.addHook("agent.create.before", async ({ request }, context) => {
    if (nonEmptyString(request.config.systemPrompt) === null) return undefined;
    try {
      const { config } = await context.paseo.config.get();
      const tag = matchAgentProfile(
        request.config,
        (config as { agentProfiles?: unknown }).agentProfiles,
      );
      if (tag === null) return undefined;
      return {
        ...request,
        metadata: { ...(request.metadata ?? {}), [AGENT_PROFILE_METADATA_KEY]: tag },
      };
    } catch (error) {
      console.error("[omo-profile] failed to match agent profile", error);
      return undefined;
    }
  });
}
