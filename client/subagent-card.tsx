import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";

import {
  SUBAGENT_CARD_KIND,
  SUBAGENT_CARD_VERSION,
  SubagentCardSchema,
  type SubagentCard,
} from "../shared/subagent-card";
import { createSubagentStyles, subagentCardModel } from "./subagent-visual";

/**
 * One OmO `task()` child, drawn read-only above the tools it ran.
 *
 * This is a new timeline kind rather than a DAG row: a child is a single record
 * with its own status, model and spend, not a graph. Every string is derived by
 * `subagentCardModel`, so the component is a shell and the phone layout only
 * bounds the title.
 */
export function SubagentCardView({ item, theme, layout }: PluginTimelineItemProps<SubagentCard>) {
  const model = subagentCardModel(item.data, theme);
  const styles = createSubagentStyles(theme, layout.compact);

  return (
    <View style={styles.card} accessibilityLabel={model.accessibilityLabel}>
      <View style={styles.header}>
        <Text style={styles.badge}>{model.badge}</Text>
        <Text style={styles.title} numberOfLines={model.titleLines ?? undefined}>
          {model.title}
        </Text>
      </View>

      <View style={styles.chips}>
        <Text style={[styles.status, { color: model.statusColor, borderColor: model.statusColor }]}>
          {model.statusLabel}
        </Text>
        {model.category !== null ? <Text style={styles.chip}>{model.category}</Text> : null}
        {model.modelLabel !== null ? <Text style={styles.chip}>{model.modelLabel}</Text> : null}
      </View>

      {model.meta !== null ? <Text style={styles.meta}>{model.meta}</Text> : null}
      {model.cost !== null ? <Text style={styles.cost}>{model.cost}</Text> : null}
      {model.staleNote !== null ? <Text style={styles.stale}>{model.staleNote}</Text> : null}
    </View>
  );
}

export function contributeSubagentCard(client: PluginClientContext): PluginCleanup {
  return client.addTimelineRenderer({
    kind: SUBAGENT_CARD_KIND,
    version: SUBAGENT_CARD_VERSION,
    schema: SubagentCardSchema,
    Component: SubagentCardView,
  });
}
