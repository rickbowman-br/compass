import { extractMentions, type Mention } from "@/lib/agent-mentions"
import type { AgentParticipationMode } from "@/lib/agent-participation-mode"
import type { WorkspaceSlugs } from "@/lib/entity-links"

export type ComposerParticipationTone = "active" | "mention" | "off"

export type ComposerParticipationView = {
  placeholder: string
  agentWillReply: boolean
  mentioned: boolean
  triggerTone: ComposerParticipationTone
  triggerLabel: string
  sendTone: "agent" | "team"
  sendButtonText: string | null
  sendAriaLabel: string
  showQuickMention: boolean
  quickMentionText: string
  invokedBadgeText: string | null
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Detects whether a composer draft explicitly @mentions the target agent (by full name,
 * first word when unambiguous, or `@Compass Agent`).
 */
export function hasAgentMention(draft: string, agentNames: ReadonlyArray<string>): boolean {
  if (!draft.includes("@")) return false
  const candidates = new Set<string>()
  for (const raw of agentNames) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    candidates.add(trimmed)
    const firstWord = trimmed.split(/\s+/)[0]
    if (firstWord && firstWord.length >= 3) candidates.add(firstWord)
  }
  for (const candidate of candidates) {
    const pattern = new RegExp(`(?:^|[\\s(])@${escapeRegex(candidate)}(?=$|[\\s.,:;!?\\)])`, "i")
    if (pattern.test(draft)) return true
  }
  return false
}

function formatPeerLabel(names: ReadonlyArray<string>): string {
  const clean = names.map((n) => n.trim()).filter(Boolean)
  if (clean.length === 0) return "thread"
  if (clean.length === 1) return clean[0]!
  if (clean.length === 2) return `${clean[0]} & ${clean[1]}`
  return `${clean[0]}, ${clean[1]} +${clean.length - 2}`
}

/**
 * Pure presentation model for Option C's participation-coupled composer.
 * Ensures the placeholder, agent status cue, quick-mention pill, and Send button
 * always agree on whether pressing Enter posts to teammates or wakes the agent.
 */
export function resolveComposerParticipationState(input: {
  shared: boolean
  agentMode: AgentParticipationMode
  activeAgentName: string
  otherParticipantNames?: ReadonlyArray<string>
  draft: string
}): ComposerParticipationView {
  const { shared, agentMode, activeAgentName, otherParticipantNames = [], draft } = input
  const agentName = activeAgentName.trim() || "Compass Agent"
  const shortName = agentName === "Compass Agent" ? "Compass Agent" : agentName.split(/\s+/)[0] || agentName
  const peers = formatPeerLabel(otherParticipantNames)

  if (!shared && agentMode === "AUTO") {
    return {
      placeholder: `Message ${agentName}…`,
      agentWillReply: true,
      mentioned: false,
      triggerTone: "active",
      triggerLabel: agentName,
      sendTone: "agent",
      sendButtonText: null,
      sendAriaLabel: "Send message",
      showQuickMention: false,
      quickMentionText: `@${agentName}`,
      invokedBadgeText: null,
    }
  }

  if (agentMode === "AUTO") {
    return {
      placeholder: `Message ${peers === "thread" ? "team" : peers} & ${agentName}…`,
      agentWillReply: true,
      mentioned: false,
      triggerTone: "active",
      triggerLabel: agentName,
      sendTone: "agent",
      sendButtonText: null,
      sendAriaLabel: "Send message",
      showQuickMention: false,
      quickMentionText: `@${agentName}`,
      invokedBadgeText: null,
    }
  }

  if (agentMode === "MENTION_ONLY") {
    const mentioned = hasAgentMention(draft, [agentName, "Compass Agent"])
    if (mentioned) {
      return {
        placeholder: `Reply to ${peers}… (type @${shortName} to invoke agent)`,
        agentWillReply: true,
        mentioned: true,
        triggerTone: "active",
        triggerLabel: agentName,
        sendTone: "agent",
        sendButtonText: `Ask ${shortName}`,
        sendAriaLabel: `Send message and ask ${agentName}`,
        showQuickMention: false,
        quickMentionText: `@${agentName}`,
        invokedBadgeText: `${agentName} will reply`,
      }
    }
    return {
      placeholder: `Reply to ${peers}… (type @${shortName} to invoke agent)`,
      agentWillReply: false,
      mentioned: false,
      triggerTone: "mention",
      triggerLabel: `${agentName} on @mention`,
      sendTone: "team",
      sendButtonText: "Send to team",
      sendAriaLabel: "Send message to team",
      showQuickMention: true,
      quickMentionText: `@${agentName}`,
      invokedBadgeText: null,
    }
  }

  return {
    placeholder: `Reply to ${peers}… (agents are off in this thread)`,
    agentWillReply: false,
    mentioned: false,
    triggerTone: "off",
    triggerLabel: "Agents off",
    sendTone: "team",
    sendButtonText: "Send to team",
    sendAriaLabel: "Send message to team",
    showQuickMention: false,
    quickMentionText: `@${agentName}`,
    invokedBadgeText: null,
  }
}

export type ThreadMentionEntry = Mention & {
  messageId: string | null
  isArtifact: boolean
}

/**
 * Extracts Compass artifact links referenced by a single assistant turn so they can be
 * rendered as calm Studio Quiet inline cards anchored directly beneath that turn.
 */
export function extractTurnArtifacts(
  content: string,
  origin: string | null,
  scope: WorkspaceSlugs | null = null,
): Array<Extract<Mention, { kind: "entity" }>> {
  if (!content) return []
  return extractMentions([{ role: "assistant", content }], origin, 20, scope).filter(
    (m): m is Extract<Mention, { kind: "entity" }> => m.kind === "entity" && m.link.type === "artifact",
  )
}

/**
 * Collects deduplicated mentions across the conversation (newest first), annotating each
 * with the most recent message id that introduced it so header jump pills can scroll directly
 * to the anchored turn.
 */
export function extractThreadHighlights(
  messages: ReadonlyArray<{ id: string; role: string; content: string }>,
  origin: string | null,
  scope: WorkspaceSlugs | null = null,
  limit = 40,
): {
  entries: ThreadMentionEntry[]
  artifactCount: number
} {
  const mentions = extractMentions(messages, origin, limit, scope)
  if (mentions.length === 0) return { entries: [], artifactCount: 0 }

  // Map each mention key to the most recent assistant message id that contained it.
  const turnByKey = new Map<string, string>()
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg || msg.role !== "assistant" || !msg.content) continue
    const msgMentions = extractMentions([msg], origin, 40, scope)
    for (const m of msgMentions) {
      if (!turnByKey.has(m.key)) {
        turnByKey.set(m.key, msg.id)
      }
    }
  }

  let artifactCount = 0
  const entries: ThreadMentionEntry[] = mentions.map((m) => {
    const isArtifact = m.kind === "entity" && m.link.type === "artifact"
    if (isArtifact) artifactCount += 1
    return {
      ...m,
      messageId: turnByKey.get(m.key) ?? null,
      isArtifact,
    }
  })

  return { entries, artifactCount }
}
