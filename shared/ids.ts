/** Stable identifiers shared by the client and server bundles. */

/** Plugin id, must match paseo-plugin.json. */
export const PLUGIN_ID = "omo";

/**
 * Provider id contributed by this plugin.
 *
 * `omo-mcp` is the only provider this plugin registers: the `omo --mode rpc`
 * bridge plus a session-scoped MCP extension file that declares the agent's
 * Paseo MCP servers. The legacy `omo` provider id is no longer selectable, but
 * records and worker routes that still carry it stay readable.
 */
export const OMO_MCP_PROVIDER_ID = "omo-mcp";

export const OMO_MCP_PROVIDER_LABEL = "OmO (MCP)";

/** Workspace tab that renders the OmO task/DAG graph. */
export const DAG_PANEL_ID = "dag";

/** Full-screen sidebar surface for the same graph. */
export const DAG_SURFACE_ID = "dag-global";

/**
 * Agent tab that answers an OmO confirm, select or question request.
 *
 * It lives in the agent context because a pending request always belongs to one
 * agent's run, and it takes the slot the removed workers panel used to occupy.
 */
export const APPROVAL_PANEL_ID = "approvals";


/**
 * Workspace tab that browses sessions, runs and their parallel agents as folders.
 */
export const FOLDERS_PANEL_ID = "folders";

/**
 * Workspace tab carrying the OmO update / restart-all controls.
 *
 * The header button opens the same controls in a popover; the panel exists so
 * the command center has somewhere to send a user, and so a phone can show the
 * controls at full height.
 */
export const UPDATE_PANEL_ID = "update";
