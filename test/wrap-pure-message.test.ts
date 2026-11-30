import { expect, it } from "vitest";

import { contributeWrapClient } from "../client/wrap-card.js";
import { visibleTimelineItems } from "../server/provider/text-wrap.js";
import { WRAP_ROW_KIND } from "../shared/wrap.js";

const PURE = "<memory_notice>tp25 pure wrap summary text</memory_notice>";

type Transform = (input: { item: unknown }) => { items: { kind: string }[] } | undefined;

function registeredTransforms(): Record<string, Transform> {
  const transforms: Record<string, Transform> = {};
  const client = {
    addTimelineRenderer: () => () => {},
    addTimelineTransformer(contribution: { id: string; transform: Transform }) {
      transforms[contribution.id] = contribution.transform;
      return () => {};
    },
  };
  contributeWrapClient(client as never);
  return transforms;
}

it("draws exactly one wrap bar for a prompt that is only harness XML", () => {
  const clientMessageId = "c1";
  const published = visibleTimelineItems("user", "user-1", PURE, { clientMessageId });
  expect(published.filter((item) => item.type === "plugin")).toHaveLength(1);
  expect(published.some((item) => item.type === "user_message")).toBe(false);

  const echo = {
    type: "user_message",
    id: "user-1-entry",
    text: PURE,
    clientMessageId,
    messageId: "entry-1",
    revertToken: "entry-1",
  };
  const transform = registeredTransforms()["omo-wrap-user"];
  expect(transform).toBeDefined();
  const drawn = transform?.({ item: echo });

  const bars = [
    ...published.filter((item) => item.type === "plugin"),
    ...(drawn?.items ?? []),
  ].filter((item) => item.kind === WRAP_ROW_KIND);
  expect(bars).toHaveLength(1);
});
