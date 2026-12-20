import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useAgent } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";

import { AGENT_PROFILE_METADATA_KEY, parseAgentProfileTag } from "../shared/agent-profile.js";

export type ProfilePopoverModel = {
  heading: string;
  details: string[];
  status: string | null;
};

type ProfileSnapshotLike = {
  provider?: string | null;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  metadata?: unknown;
};

function present(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function profilePopoverModel(snapshot: ProfileSnapshotLike | null | undefined): ProfilePopoverModel {
  const metadata = snapshot?.metadata;
  const tag =
    metadata && typeof metadata === "object"
      ? parseAgentProfileTag((metadata as Record<string, unknown>)[AGENT_PROFILE_METADATA_KEY])
      : null;
  if (!snapshot || tag === null) {
    return { heading: "프로필 정보를 찾을 수 없습니다.", details: [], status: null };
  }

  const details: string[] = [];
  const providerModel = [present(snapshot.provider), present(snapshot.model)]
    .filter((value): value is string => value !== null)
    .join(" · ");
  if (providerModel.length > 0) details.push(providerModel);

  const mode = present(snapshot.currentModeId);
  const thinking = present(snapshot.thinkingOptionId);
  const modeThinking = [
    mode === null ? null : `모드: ${mode}`,
    thinking === null ? null : `추론 강도: ${thinking}`,
  ]
    .filter((value): value is string => value !== null)
    .join(" · ");
  if (modeThinking.length > 0) details.push(modeThinking);

  return {
    heading: `프로필: ${tag.name}`,
    details,
    status: "이 세션에 프로필의 systemPrompt가 적용돼 있습니다.",
  };
}

export function ProfilePopover(props: PluginButtonContentProps) {
  const { theme, layout } = props;
  const agentId = props.context === "agent" ? props.agentId : null;
  const snapshot = useAgent(agentId ?? "");
  const model = profilePopoverModel(snapshot);

  const styles = useMemo(
    () => ({
      card: {
        padding: layout.compact ? 12 : 16,
        gap: 6,
      },
      heading: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      detail: {
        color: theme.colors.foreground,
        fontSize: 13,
      },
      status: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
    }),
    [theme, layout.compact],
  );

  return (
    <View style={styles.card}>
      <Text style={styles.heading}>{model.heading}</Text>
      {model.details.map((line) => (
        <Text key={line} style={styles.detail}>
          {line}
        </Text>
      ))}
      {model.status === null ? null : <Text style={styles.status}>{model.status}</Text>}
    </View>
  );
}
