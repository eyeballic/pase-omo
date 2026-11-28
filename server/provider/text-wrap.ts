import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";

import { PLUGIN_ID } from "../../shared/ids.js";
import { WRAP_ROW_KIND, WRAP_ROW_VERSION, splitHarnessWraps, toWrapRow } from "../../shared/wrap.js";

type TextRole = "user" | "assistant";

/**
 * Provider identity for a user bubble: the Paseo submission that produced it,
 * the OmO session entry that stored it, and the token Paseo hands back when the
 * user rewinds to it.
 */
export interface UserMessageIdentity {
  clientMessageId?: string;
  messageId?: string;
  revertToken?: string;
}

/**
 * Turns one user/assistant string into the timeline items the chat should show.
 *
 * Harness XML becomes compact wrap rows; leftover prose keeps the native
 * bubble. A prompt that is only harness XML never becomes a user_message, so
 * Paseo cannot title the agent with `<omo-senpi-task>…`.
 */
export function visibleTimelineItems(
  role: TextRole,
  id: string,
  text: string,
  extra?: UserMessageIdentity,
): ProviderTimelineItem[] {
  const { wraps, remaining } = splitHarnessWraps(text);
  const items: ProviderTimelineItem[] = [];
  const pure = remaining.length === 0;

  for (const [index, wrap] of wraps.entries()) {
    const data = toWrapRow(wrap);
    if (data === null) continue;
    const wrapId = pure && wraps.length === 1 ? id : `${id}-wrap-${index}`;
    items.push({
      type: "plugin",
      id: wrapId,
      pluginId: PLUGIN_ID,
      kind: WRAP_ROW_KIND,
      version: WRAP_ROW_VERSION,
      data,
    });
  }

  if (remaining.length === 0) return items;
  if (role === "user") {
    items.push({
      type: "user_message",
      id,
      text: remaining,
      ...(extra?.clientMessageId !== undefined ? { clientMessageId: extra.clientMessageId } : {}),
      ...(extra?.messageId !== undefined ? { messageId: extra.messageId } : {}),
      ...(extra?.revertToken !== undefined ? { revertToken: extra.revertToken } : {}),
    });
    return items;
  }
  items.push({ type: "assistant_message", id, text: remaining });
  return items;
}
