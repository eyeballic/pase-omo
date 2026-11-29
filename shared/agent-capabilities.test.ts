import { describe, expect, it } from "vitest";

import { supportsCapability } from "./agent-capabilities.js";

describe("supportsCapability", () => {
  it("grants the approvals panel to the bundled OmO provider only", () => {
    expect(supportsCapability("omo", "approvalsPanel")).toBe(true);
    expect(supportsCapability("omo-native", "approvalsPanel")).toBe(false);
  });

  it("keeps the earlier entries of the table as they were", () => {
    expect(supportsCapability("omo", "dag")).toBe(true);
    expect(supportsCapability("omo", "todoCard")).toBe(true);
    expect(supportsCapability("omo-native", "dag")).toBe(true);
    expect(supportsCapability("omo-native", "todoCard")).toBe(false);
  });

  it("answers nothing for an id it does not list", () => {
    expect(supportsCapability("opencode", "approvalsPanel")).toBe(false);
    expect(supportsCapability(null, "approvalsPanel")).toBe(false);
    expect(supportsCapability(undefined, "dag")).toBe(false);
  });

  it("normalizes the casing and whitespace of a hand-written id", () => {
    expect(supportsCapability(" OMO ", "approvalsPanel")).toBe(true);
    expect(supportsCapability("OmO-Native", "approvalsPanel")).toBe(false);
  });
});
