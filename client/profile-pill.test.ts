import type { PluginClientContext } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGENT_PROFILE_METADATA_KEY } from "../shared/agent-profile.js";
import { contributeProfilePill, listedProfileAgents, profilePillIcon } from "./profile-pill.js";

type AgentStub = { id: string; workspaceId?: string | null; metadata?: unknown };
type PillCall = {
  contribution: {
    id: string;
    workspaceId: string;
    agentId: string;
    button: {
      title: string;
      icon: string;
      label?: string;
      visible?: boolean;
      behavior: { kind: string; Content?: unknown };
    };
  };
  updates: Array<{ label?: string; title?: string; icon?: string; visible?: boolean }>;
  removed: boolean;
};

type ListOptions = { subscribe?: unknown };

let listPayload: unknown;
let listFails: boolean;
let listCalls: Array<ListOptions | undefined>;
let unsubscribed: number;
let pillCalls: PillCall[];
let listener: (() => void) | null;
let subscriptionOpen: boolean;
let subscribeFails: Error | null;
let holdSubscription: boolean;
let resolveHeldSubscription: (() => void) | null;
let subscriptionReleaseCalls: number;
let subscriptionReleaseFails: boolean;
let subscriptionHasRelease: boolean;

function stubClient(): PluginClientContext {
  return {
    addComposerPill(contribution: PillCall["contribution"]) {
      const call: PillCall = { contribution, updates: [], removed: false };
      pillCalls.push(call);
      return {
        update(patch: PillCall["updates"][number]) {
          call.updates.push(patch);
        },
        remove() {
          call.removed = true;
        },
      };
    },
    paseo: {
      agents: {
        list: async (options?: ListOptions) => {
          listCalls.push(options);
          if (options?.subscribe) {
            if (subscribeFails) throw subscribeFails;
            if (holdSubscription) {
              await new Promise<void>((resolve) => {
                resolveHeldSubscription = resolve;
              });
            }
            subscriptionOpen = true;
            return {
              entries: [],
              subscription: subscriptionHasRelease
                ? {
                    release: async () => {
                      subscriptionReleaseCalls += 1;
                      if (subscriptionReleaseFails) throw new Error("release failed");
                    },
                  }
                : {},
            };
          }
          if (listFails) throw new Error("agents list unavailable");
          return listPayload;
        },
        subscribe(next: () => void) {
          listener = () => {
            if (subscriptionOpen) next();
          };
          return () => {
            unsubscribed += 1;
          };
        },
      },
    },
  } as unknown as PluginClientContext;
}

const tag = (overrides: Record<string, unknown> = {}) => ({
  id: "coordinator",
  name: "Paseo 코디네이터",
  icon: "sparkles",
  ...overrides,
});

const agent = (overrides: Partial<AgentStub> = {}): AgentStub => ({
  id: "agent-1",
  workspaceId: "wks-1",
  metadata: { [AGENT_PROFILE_METADATA_KEY]: tag() },
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
  pillCalls = [];
  listCalls = [];
  unsubscribed = 0;
  listFails = false;
  listener = null;
  subscriptionOpen = false;
  subscribeFails = null;
  holdSubscription = false;
  resolveHeldSubscription = null;
  subscriptionReleaseCalls = 0;
  subscriptionReleaseFails = false;
  subscriptionHasRelease = true;
  listPayload = { entries: [{ agent: agent() }] };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("registers the profile pill with exact label, title and mapped icon", async () => {
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  expect(pillCalls).toHaveLength(1);
  const { contribution } = pillCalls[0]!;
  expect(contribution.id).toBe("agent-profile");
  expect(contribution.workspaceId).toBe("wks-1");
  expect(contribution.agentId).toBe("agent-1");
  expect(contribution.button).toMatchObject({
    title: "프로필: Paseo 코디네이터",
    label: "Paseo 코디네이터",
    icon: "Sparkles",
    visible: true,
    behavior: { kind: "popover" },
  });
  expect(contribution.button.behavior.Content).toBeTypeOf("function");
  dispose();
});

it("ignores agents without metadata, with malformed tags, or without a workspaceId", async () => {
  listPayload = {
    entries: [
      { agent: { id: "a-no-meta", workspaceId: "wks-1" } },
      { agent: { id: "a-bad-tag", workspaceId: "wks-1", metadata: { [AGENT_PROFILE_METADATA_KEY]: { id: "only-id" } } } },
      { agent: { id: "a-null-tag", workspaceId: "wks-1", metadata: { [AGENT_PROFILE_METADATA_KEY]: null } } },
      { agent: { id: "a-no-workspace", metadata: { [AGENT_PROFILE_METADATA_KEY]: tag() } } },
      { agent: agent({ id: "a-good" }) },
    ],
  };

  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  expect(pillCalls.map((call) => call.contribution.agentId)).toEqual(["a-good"]);
  dispose();
});

it("updates the pill only when the profile tag changes", async () => {
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  listener?.();
  await vi.advanceTimersByTimeAsync(250);
  expect(pillCalls[0]!.updates).toEqual([]);

  listPayload = {
    entries: [
      {
        agent: agent({
          metadata: { [AGENT_PROFILE_METADATA_KEY]: tag({ id: "other", name: "다른 프로필", icon: "shield" }) },
        }),
      },
    ],
  };
  listener?.();
  await vi.advanceTimersByTimeAsync(250);

  expect(pillCalls).toHaveLength(1);
  expect(pillCalls[0]!.updates).toEqual([
    { label: "다른 프로필", title: "프로필: 다른 프로필", icon: "Shield", visible: true },
  ]);
  dispose();
});

it("removes the pill when metadata clears or the agent leaves the list", async () => {
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  listPayload = { entries: [{ agent: agent({ metadata: {} }) }] };
  listener?.();
  await vi.advanceTimersByTimeAsync(250);
  expect(pillCalls[0]!.removed).toBe(true);

  listPayload = { entries: [{ agent: agent() }] };
  listener?.();
  await vi.advanceTimersByTimeAsync(250);
  expect(pillCalls).toHaveLength(2);

  listPayload = { entries: [] };
  listener?.();
  await vi.advanceTimersByTimeAsync(250);
  expect(pillCalls[1]!.removed).toBe(true);
  dispose();
});

it("keeps the previous pill when a refresh fails, and logs the failure", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  listFails = true;
  listener?.();
  await vi.advanceTimersByTimeAsync(250);

  expect(pillCalls).toHaveLength(1);
  expect(pillCalls[0]!.removed).toBe(false);
  expect(errorSpy).toHaveBeenCalledOnce();

  listFails = false;
  dispose();
});

it("removes all pills, unsubscribes, and clears pending timers on dispose", async () => {
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);
  listener?.();
  expect(vi.getTimerCount()).toBe(1);

  dispose();

  expect(pillCalls.every((call) => call.removed)).toBe(true);
  expect(unsubscribed).toBe(1);
  expect(subscriptionReleaseCalls).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("opens a live agent-list subscription alongside the initial plain list and releases it once on dispose", async () => {
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  expect(listCalls).toHaveLength(2);
  expect(listCalls[0]).toBeUndefined();
  expect(listCalls[1]).toEqual({ subscribe: {} });

  dispose();
  dispose();

  expect(subscriptionReleaseCalls).toBe(1);
});

it("refreshes from the live subscription so an agent created after load gets a pill", async () => {
  listPayload = { entries: [] };
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  expect(pillCalls).toHaveLength(0);
  expect(listCalls).toContainEqual({ subscribe: {} });

  listPayload = { entries: [{ agent: agent({ id: "agent-new" }) }] };
  listener?.();
  await vi.advanceTimersByTimeAsync(250);

  expect(pillCalls.map((call) => call.contribution.agentId)).toEqual(["agent-new"]);
  dispose();
});

it("logs a rejected agent-list subscription and keeps the initial plain list pill behavior", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  subscribeFails = new Error("subscription unavailable");
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  expect(pillCalls).toHaveLength(1);
  expect(pillCalls[0]!.removed).toBe(false);
  expect(errorSpy).toHaveBeenCalledWith("[omo-profile] agent subscription failed", subscribeFails);

  dispose();
  expect(pillCalls[0]!.removed).toBe(true);
});

it("releases the agent-list subscription immediately when disposed before it resolves", async () => {
  holdSubscription = true;
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  expect(pillCalls).toHaveLength(1);
  expect(resolveHeldSubscription).toBeTypeOf("function");

  dispose();
  expect(subscriptionReleaseCalls).toBe(0);
  expect(vi.getTimerCount()).toBe(0);

  resolveHeldSubscription?.();
  await vi.advanceTimersByTimeAsync(0);

  expect(subscriptionReleaseCalls).toBe(1);
  expect(pillCalls).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("swallows a rejected subscription release and tolerates a missing release method", async () => {
  subscriptionReleaseFails = true;
  const dispose = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  expect(() => dispose()).not.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  expect(subscriptionReleaseCalls).toBe(1);

  subscriptionHasRelease = false;
  const disposeWithoutRelease = contributeProfilePill(stubClient());
  await vi.advanceTimersByTimeAsync(0);

  expect(() => disposeWithoutRelease()).not.toThrow();
});

it("normalizes every agents.list payload shape while keeping metadata", () => {
  const entry = agent({ id: "a1" });
  const expected = [{ id: "a1", workspaceId: "wks-1", metadata: entry.metadata }];

  expect(listedProfileAgents([entry])).toEqual(expected);
  expect(listedProfileAgents({ entries: [{ agent: entry }] })).toEqual(expected);
  expect(listedProfileAgents({ agents: [entry] })).toEqual(expected);
});

it("maps profile icon names to Lucide PascalCase with a Sparkles default", () => {
  expect(profilePillIcon("sparkles")).toBe("Sparkles");
  expect(profilePillIcon("Shield")).toBe("Shield");
  expect(profilePillIcon(undefined)).toBe("Sparkles");
  expect(profilePillIcon("   ")).toBe("Sparkles");
});
