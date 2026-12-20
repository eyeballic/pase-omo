export const AGENT_PROFILE_METADATA_KEY = "omo.agentProfile";

export type AgentProfileTag = {
  id: string;
  name: string;
  icon?: string;
};

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseAgentProfileTag(value: unknown): AgentProfileTag | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const id = nonEmptyString(record.id);
  const name = nonEmptyString(record.name);
  if (id === null || name === null) return null;
  const icon = nonEmptyString(record.icon);
  return icon === null ? { id, name } : { id, name, icon };
}
