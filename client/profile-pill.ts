import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";

import { AGENT_PROFILE_METADATA_KEY, parseAgentProfileTag, type AgentProfileTag } from "../shared/agent-profile.js";
import { ProfilePopover } from "./profile-pill-popover.js";

const COALESCE_MS = 250;
const PROFILE_PILL_ID = "agent-profile";
const DEFAULT_ICON = "Sparkles";

type ProfileListedAgent = {
  id: string;
  workspaceId?: string | null;
  metadata?: unknown;
};

type PillEntry = {
  pill: PluginButtonRegistration;
  workspaceId: string;
  tag: AgentProfileTag;
};

type AgentListSubscription = {
  release?: () => unknown;
};

// `agents.list()` is a protocol payload whose entry shape varies by daemon
// version: an array, `{ entries }`, or `{ agents }`, each item being the agent
// or a wrapper around it.
export function listedProfileAgents(payload: unknown): ProfileListedAgent[] {
  const record = (payload ?? {}) as { entries?: readonly unknown[]; agents?: readonly unknown[] };
  const items: readonly unknown[] = Array.isArray(payload) ? payload : (record.entries ?? record.agents ?? []);
  const agents: ProfileListedAgent[] = [];
  for (const item of items) {
    const candidate = (item as { agent?: unknown })?.agent ?? item;
    const agent = candidate as ProfileListedAgent | null;
    if (!agent || typeof agent.id !== "string") continue;
    agents.push({
      id: agent.id,
      ...(agent.workspaceId !== undefined ? { workspaceId: agent.workspaceId } : {}),
      ...(agent.metadata !== undefined ? { metadata: agent.metadata } : {}),
    });
  }
  return agents;
}

export function profilePillIcon(icon: string | undefined): string {
  const trimmed = icon?.trim();
  if (!trimmed) return DEFAULT_ICON;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function contributeProfilePill(client: PluginClientContext): () => void {
  const pills = new Map<string, PillEntry>();
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let subscription: AgentListSubscription | null = null;

  const releaseSubscription = (target: AgentListSubscription | null): void => {
    if (!target || typeof target.release !== "function") return;
    void Promise.resolve(target.release()).catch(() => {});
  };

  const tagOf = (metadata: unknown): AgentProfileTag | null => {
    if (!metadata || typeof metadata !== "object") return null;
    return parseAgentProfileTag((metadata as Record<string, unknown>)[AGENT_PROFILE_METADATA_KEY]);
  };

  const sync = async (): Promise<void> => {
    if (disposed) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      const agents = listedProfileAgents(await client.paseo.agents.list());
      if (disposed) return;
      const seen = new Set<string>();

      for (const agent of agents) {
        const { workspaceId } = agent;
        if (!workspaceId) continue;
        const tag = tagOf(agent.metadata);
        if (tag === null) continue;
        seen.add(agent.id);

        const title = `프로필: ${tag.name}`;
        const icon = profilePillIcon(tag.icon);
        const existing = pills.get(agent.id);
        if (existing && existing.workspaceId === workspaceId) {
          if (existing.tag.id !== tag.id || existing.tag.name !== tag.name || existing.tag.icon !== tag.icon) {
            existing.pill.update({ label: tag.name, title, icon, visible: true });
            existing.tag = tag;
          }
          continue;
        }

        existing?.pill.remove();
        const pill = client.addComposerPill({
          id: PROFILE_PILL_ID,
          workspaceId,
          agentId: agent.id,
          button: {
            title,
            icon,
            label: tag.name,
            visible: true,
            behavior: { kind: "popover", Content: ProfilePopover },
          },
        });
        pills.set(agent.id, { pill, workspaceId, tag });
      }

      for (const [agentId, entry] of pills) {
        if (seen.has(agentId)) continue;
        entry.pill.remove();
        pills.delete(agentId);
      }
    } catch (error) {
      console.error("[omo-profile] pill refresh failed", error);
    } finally {
      running = false;
      if (again && !disposed) {
        again = false;
        schedule();
      }
    }
  };

  function schedule(): void {
    if (disposed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void sync();
    }, COALESCE_MS);
  }

  const unsubscribe = client.paseo.agents.subscribe(() => schedule());

  void sync();

  void client.paseo.agents
    .list({ subscribe: {} })
    .then((result) => {
      const next = result?.subscription ?? null;
      if (disposed) {
        releaseSubscription(next);
        return;
      }
      subscription = next;
      schedule();
    })
    .catch((error) => {
      console.error("[omo-profile] agent subscription failed", error);
    });

  return () => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    unsubscribe();
    releaseSubscription(subscription);
    subscription = null;
    for (const entry of pills.values()) entry.pill.remove();
    pills.clear();
  };
}
