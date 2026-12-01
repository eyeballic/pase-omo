/**
 * What each provider id is known to serve in this plugin.
 *
 * This replaces `provider.includes("omo")`, a substring test that admitted
 * `omo-native` by accident and would equally admit any future id that happened
 * to contain "omo". Listing capabilities per provider id makes support a
 * decision: adding a provider here is how it becomes part of a surface.
 */
export type AgentCapability = "dag" | "todoCard" | "approvalsPanel";

const CAPABILITIES: Readonly<Record<string, readonly AgentCapability[]>> = {
  /** The bundled OmO provider: runs and the todo card come from its live session,
   * and its UI requests are what the approvals panel polls for. */
  omo: ["dag", "todoCard", "approvalsPanel"],
  /** Paseo's built-in Pi provider. Its session file is read the same way, but
   * nothing produces a todo card for it yet, and it answers through the host's
   * native permission cards rather than OmO UI requests. */
  "omo-native": ["dag"],
  /** The OmO MCP server: a live session run like the others, plus the todo card
   * and the approvals panel fed by the MCP-side UI requests. */
  "omo-mcp": ["dag", "todoCard", "approvalsPanel"],
};

export function supportsCapability(
  provider: string | null | undefined,
  capability: AgentCapability,
): boolean {
  return CAPABILITIES[provider?.trim().toLowerCase() ?? ""]?.includes(capability) ?? false;
}
