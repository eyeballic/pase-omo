import { describe, expect, it } from "vitest";

import { usesLegacyApprovals } from "./approval-panel.js";

// No renderer is installed here (no react-dom, react-test-renderer or
// @testing-library) and vitest runs in node, so only the branch decision can be
// exercised; `ApprovalPanel` itself calls useAgent, useState and useQuery. The
// boolean below is also what arms or disarms the approval poll.
describe("usesLegacyApprovals", () => {
  it("keeps the polling panel for the bundled OmO provider", () => {
    expect(usesLegacyApprovals("omo")).toBe(true);
  });

  it("shows the legacy-only notice for Pi, which has no OmO UI requests", () => {
    expect(usesLegacyApprovals("omo-native")).toBe(false);
  });

  it("degrades to the legacy panel when the host holds no snapshot of the agent", () => {
    expect(usesLegacyApprovals(null)).toBe(true);
    expect(usesLegacyApprovals(undefined)).toBe(true);
  });
});
