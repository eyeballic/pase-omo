/**
 * What each provider id is known to serve in this plugin.
 *
 * This replaces `provider.includes("omo")`, a substring test that admitted
 * `omo-native` by accident and would equally admit any future id that happened
 * to contain "omo". Listing capabilities per provider id makes support a
 * decision: adding a provider here is how it becomes part of a surface.
 */
export type AgentCapability = "dag" | "todoCard";

const CAPABILITIES: Readonly<Record<string, readonly AgentCapability[]>> = {
  /** The bundled OmO provider: runs and the todo card come from its live session. */
  omo: ["dag", "todoCard"],
  /** Paseo's built-in Pi provider. Its session file is read the same way, but
   * nothing produces a todo card for it yet. */
  "omo-native": ["dag"],
};

export function supportsCapability(
  provider: string | null | undefined,
  capability: AgentCapability,
): boolean {
  return CAPABILITIES[provider?.trim().toLowerCase() ?? ""]?.includes(capability) ?? false;
}
