import { describe, expect, it } from "vitest";

import {
  APPROVAL_PANEL_TITLE,
  NATIVE_APPROVALS_NOTICE,
  usesLegacyApprovals,
} from "./approval-panel.js";

// No renderer is installed here (no react-dom, react-test-renderer or
// @testing-library) and vitest runs in node, so only the branch decision and
// the exported copy can be exercised; `ApprovalPanel` itself calls useAgent,
// useState and useQuery. The boolean below is also what arms or disarms the
// approval poll.
describe("usesLegacyApprovals", () => {
  it("keeps the polling panel for the bundled OmO provider", () => {
    expect(usesLegacyApprovals("omo")).toBe(true);
  });

  it("polls for the OmO MCP provider, whose UI requests feed this panel", () => {
    expect(usesLegacyApprovals("omo-mcp")).toBe(true);
  });

  it("shows the native notice for Pi, which has no OmO UI requests", () => {
    expect(usesLegacyApprovals("omo-native")).toBe(false);
  });

  it("degrades to the legacy panel when the host holds no snapshot of the agent", () => {
    expect(usesLegacyApprovals(null)).toBe(true);
    expect(usesLegacyApprovals(undefined)).toBe(true);
  });
});

describe("approval panel copy", () => {
  it("titles the panel for OmO without naming a single provider", () => {
    expect(APPROVAL_PANEL_TITLE).toBe("OmO Approvals");
  });

  it("points Pi at the native card instead of calling the panel legacy-only", () => {
    expect(NATIVE_APPROVALS_NOTICE).toContain("Pi");
    expect(NATIVE_APPROVALS_NOTICE).not.toContain("legacy 전용");
  });
});
