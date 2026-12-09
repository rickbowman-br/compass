import { describe, expect, it } from "vitest"

import {
  extractThreadHighlights,
  extractTurnArtifacts,
  hasAgentMention,
  resolveComposerParticipationState,
} from "@/lib/chat-composer-state"

describe("hasAgentMention", () => {
  it("matches full agent names, short first words, and @Compass Agent case-insensitively", () => {
    expect(hasAgentMention("hey @Engineer take a look", ["Engineer"])).toBe(true)
    expect(hasAgentMention("@engineer please check", ["Engineer"])).toBe(true)
    expect(hasAgentMention("can @Compass Agent summarize?", ["Compass Agent"])).toBe(true)
    expect(hasAgentMention("email foo@engineer.com should not trigger", ["Engineer"])).toBe(false)
    expect(hasAgentMention("no mention here", ["Engineer"])).toBe(false)
  })
})

describe("resolveComposerParticipationState", () => {
  it("stays in direct agent mode for private 1:1 chats", () => {
    const view = resolveComposerParticipationState({
      shared: false,
      agentMode: "AUTO",
      activeAgentName: "Engineer",
      draft: "",
    })
    expect(view.placeholder).toBe("Message Engineer…")
    expect(view.agentWillReply).toBe(true)
    expect(view.triggerTone).toBe("active")
    expect(view.sendTone).toBe("agent")
    expect(view.showQuickMention).toBe(false)
    expect(view.invokedBadgeText).toBeNull()
  })

  it("shifts into team-chat mode in On @mention until the draft mentions the agent", () => {
    const quiet = resolveComposerParticipationState({
      shared: true,
      agentMode: "MENTION_ONLY",
      activeAgentName: "Engineer",
      otherParticipantNames: ["Maya", "Devon"],
      draft: "Looks good to me",
    })
    expect(quiet.placeholder).toBe("Reply to Maya & Devon… (type @Engineer to invoke agent)")
    expect(quiet.agentWillReply).toBe(false)
    expect(quiet.mentioned).toBe(false)
    expect(quiet.triggerTone).toBe("mention")
    expect(quiet.triggerLabel).toBe("Engineer on @mention")
    expect(quiet.sendTone).toBe("team")
    expect(quiet.sendButtonText).toBe("Send to team")
    expect(quiet.showQuickMention).toBe(true)
    expect(quiet.invokedBadgeText).toBeNull()

    const invoked = resolveComposerParticipationState({
      shared: true,
      agentMode: "MENTION_ONLY",
      activeAgentName: "Engineer",
      otherParticipantNames: ["Maya", "Devon"],
      draft: "@Engineer please draft the ADR",
    })
    expect(invoked.agentWillReply).toBe(true)
    expect(invoked.mentioned).toBe(true)
    expect(invoked.triggerTone).toBe("active")
    expect(invoked.sendTone).toBe("agent")
    expect(invoked.sendButtonText).toBe("Ask Engineer")
    expect(invoked.showQuickMention).toBe(false)
    expect(invoked.invokedBadgeText).toBe("Engineer will reply")
  })

  it("disables agent prompting cleanly when participation is Off (NONE)", () => {
    const off = resolveComposerParticipationState({
      shared: true,
      agentMode: "NONE",
      activeAgentName: "Engineer",
      otherParticipantNames: ["Maya"],
      draft: "@Engineer should stay off",
    })
    expect(off.placeholder).toBe("Reply to Maya… (agents are off in this thread)")
    expect(off.agentWillReply).toBe(false)
    expect(off.triggerTone).toBe("off")
    expect(off.triggerLabel).toBe("Agents off")
    expect(off.sendTone).toBe("team")
    expect(off.showQuickMention).toBe(false)
  })
})

describe("extractTurnArtifacts & extractThreadHighlights", () => {
  const ART1 = "11111111-1111-4111-8111-111111111111"
  const ART2 = "22222222-2222-4222-8222-222222222222"
  const OPP1 = "33333333-3333-4333-8333-333333333333"

  it("extracts only Compass artifact links for inline turn cards", () => {
    const content = `See [Mock A](/acme/product/docs/artifacts/${ART1}), [OPP](/acme/product/discovery/${OPP1}), and [Mock B](/acme/product/docs/artifacts/${ART2}).`
    const artifacts = extractTurnArtifacts(content, "https://app.example.com")
    expect(artifacts.map((a) => a.link.id)).toEqual([ART2, ART1])
  })

  it("maps each thread highlight to the most recent assistant message id that introduced it", () => {
    const { entries, artifactCount } = extractThreadHighlights(
      [
        { id: "m1", role: "assistant", content: `Created [Mock A](/acme/product/docs/artifacts/${ART1})` },
        { id: "m2", role: "assistant", content: `Updated [Mock A](/acme/product/docs/artifacts/${ART1}) and linked [OPP](/acme/product/discovery/${OPP1})` },
      ],
      "https://app.example.com",
    )
    expect(artifactCount).toBe(1)
    expect(entries).toHaveLength(2)
    expect(entries.every((e) => e.messageId === "m2")).toBe(true)
  })
})
