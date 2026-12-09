/**
 * Whether the full agent page's conversation list is expanded.
 *
 * Stored in a cookie rather than localStorage so the server page can read it and
 * paint the list in the right state on the first frame — the same reason
 * `sidebar_state` is a cookie. Pure: shared by the server page and the client
 * chat, so it must not touch `cookies()` or `document`.
 */
export const AGENT_LIST_COOKIE = "agent_chat_list"

/** Anything other than an explicit "0" is open, so a missing/garbled cookie shows the list. */
export function parseAgentListOpen(value: string | undefined): boolean {
  return value !== "0"
}

/**
 * How the full agent page's conversation list is ordered/grouped.
 *
 * Stored in a cookie alongside `agent_chat_list` so the server page paints the
 * chosen mode on the first frame. Defaults to `"created"` (flat, newest created
 * first) so rows stay spatially anchored when background threads change state.
 */
export const AGENT_LIST_MODE_COOKIE = "agent_chat_list_mode"

export type AgentListMode = "created" | "status" | "squad"

/** Defaults to `"created"` when absent or unrecognized so the list stays spatially stable. */
export function parseAgentListMode(value: string | undefined): AgentListMode {
  if (value === "status" || value === "squad") return value
  return "created"
}
