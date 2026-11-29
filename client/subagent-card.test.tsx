import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { ReactElement, ReactNode } from "react";
import { describe, expect, it } from "vitest";

import type { SubagentCard } from "../shared/subagent-card";
import { SubagentCardView } from "./subagent-card";
import { subagentCardModel, type SubagentCardTheme } from "./subagent-visual";

const theme: SubagentCardTheme = {
  colors: {
    surface1: "#17171d",
    surface2: "#1f1f27",
    border: "#2c2c36",
    foreground: "#e7e7ef",
    foregroundMuted: "#9a9aa8",
    accent: "#7aa2f7",
    statusSuccess: "#54c98a",
    statusWarning: "#e6b455",
    statusDanger: "#f2637e",
  },
};

function card(overrides: Partial<SubagentCard> = {}): SubagentCard {
  return {
    taskId: "st_abc123",
    title: "Check the release notes",
    status: "completed",
    category: "quick",
    model: "eyeball/deepseek-v4.1-flash",
    fallback: false,
    requestedModel: "eyeball/deepseek-v4.1-flash",
    resolvedModel: "eyeball/deepseek-v4.1-flash",
    turns: 3,
    toolCalls: 12,
    tokens: { input: 1200, output: 3400 },
    costUsd: 0.0421,
    startedAt: "2026-11-28T11:00:00.000Z",
    terminalAt: "2026-11-28T11:10:00.000Z",
    stale: false,
    ...overrides,
  };
}

type ElementProps = { accessibilityLabel?: string; children?: ReactNode };

function descendants(node: ReactNode): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (typeof node !== "object" || node === null || !("props" in node)) return [];
  const element = node as ReactElement<ElementProps>;
  return [element, ...descendants(element.props.children)];
}

function render(data: SubagentCard): ReactNode {
  const props = {
    item: { type: "plugin", kind: "omo-subagent-task", version: 1, data },
    theme: theme as unknown as PluginTheme,
    layout: { compact: false, platform: "web" },
    host: { id: "host", label: "Host" },
    agentId: "agent-1",
    timestamp: new Date("2026-11-28T12:00:00.000Z"),
  } satisfies PluginTimelineItemProps<SubagentCard>;
  return SubagentCardView(props);
}

function texts(node: ReactNode): string[] {
  return descendants(node)
    .map((element) => element.props.children)
    .filter((child): child is string => typeof child === "string");
}

describe("SubagentCardView", () => {
  it("renders title, status, category, model and the run counts of a full card", () => {
    const tree = render(card());

    expect(texts(tree)).toEqual(
      expect.arrayContaining([
        "SUBAGENT",
        "Check the release notes",
        "Completed",
        "quick",
        "eyeball/deepseek-v4.1-flash",
        "3 turns · 12 tool calls · 1.2k in / 3.4k out tokens",
      ]),
    );
    expect(descendants(tree)[0]?.props.accessibilityLabel).toBe(
      "SUBAGENT, Completed, Check the release notes",
    );
  });

  it("qualifies a present cost as the child's own", () => {
    expect(texts(render(card()))).toContain("child cost $0.0421");
  });

  it("draws a card with no cost and no counts at all", () => {
    const tree = render(card({ costUsd: null, tokens: null, turns: null, toolCalls: null, category: null }));

    expect(texts(tree)).not.toContain("child cost $0.0421");
    expect(texts(tree).some((text) => text.startsWith("child cost"))).toBe(false);
    expect(texts(tree).some((text) => text.includes("turns"))).toBe(false);
    expect(texts(tree)).toContain("Check the release notes");
  });

  it("marks a fallback model", () => {
    const tree = render(card({ model: "Qwen 3.8 Flash", fallback: true }));

    expect(texts(tree)).toContain("Qwen 3.8 Flash · fallback");
  });

  it("shows a stale marker and never labels a stale child as running", () => {
    const tree = render(card({ status: "running", stale: true }));

    expect(texts(tree)).toContain("Stale");
    expect(texts(tree)).toContain("Stale · no live host for this task");
    expect(texts(tree)).not.toContain("Running");
  });

  it("uses a plainer count format than a payload could claim", () => {
    const model = subagentCardModel(card({ turns: 1, toolCalls: 1 }), theme);

    expect(model.meta).toBe("1 turn · 1 tool call · 1.2k in / 3.4k out tokens");
  });
});
