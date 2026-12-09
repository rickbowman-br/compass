"use client"

import { useMemo, useState, useSyncExternalStore } from "react"
import { ChevronDown, LayoutTemplate } from "lucide-react"

import { AgentLink } from "@/components/agent/entity-link-card"
import { useWorkItemLinkScope } from "@/components/work-item-link-scope"
import { extractTurnArtifacts } from "@/lib/chat-composer-state"

const subscribeNever = () => () => {}

/** Inline cards shown before the rest fold behind "+ N more from this turn" (ADR Seam 5). */
const INLINE_CAP = 2

/**
 * Studio Quiet inline-anchored artifact cards rendered directly beneath the assistant
 * turn that produced or referenced them (Option C / SOL-163). Replaces the permanent
 * horizontal artifact bar above the composer.
 */
export function InlineTurnArtifacts({ content }: { content: string }) {
  const origin = useSyncExternalStore(subscribeNever, () => window.location.origin, () => null)
  const scope = useWorkItemLinkScope()
  const [expanded, setExpanded] = useState(false)

  const artifacts = useMemo(
    () => extractTurnArtifacts(content, origin, scope),
    [content, origin, scope],
  )

  if (artifacts.length === 0) return null

  const hiddenCount = Math.max(artifacts.length - INLINE_CAP, 0)
  const visible = expanded ? artifacts : artifacts.slice(0, INLINE_CAP)

  return (
    <div
      data-testid="inline-turn-artifacts"
      className="mt-2 flex flex-col gap-1.5"
      aria-label="Artifacts in this turn"
    >
      {visible.map((artifact) => (
        <div
          key={artifact.key}
          data-testid="inline-turn-artifact-card"
          className="flex min-w-0 items-center gap-2 rounded-lg border border-default bg-surface-inset/70 px-2.5 py-1.5 text-xs transition-colors hover:border-border-strong hover:bg-surface-card"
        >
          <span
            aria-hidden="true"
            className="grid size-6 shrink-0 place-items-center rounded-md bg-primary/10 text-primary"
          >
            <LayoutTemplate className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1 overflow-hidden">
            <AgentLink href={artifact.href} className="max-w-full">{artifact.link.id}</AgentLink>
          </div>
          <span className="shrink-0 text-[11px] font-medium text-text-subtle">Artifact</span>
        </div>
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          data-testid="inline-turn-artifacts-more"
          className="inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-text-subtle transition-colors hover:bg-surface-interactive hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDown
            className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
          {expanded ? "Show fewer artifacts" : `+ ${hiddenCount} more from this turn`}
        </button>
      )}
    </div>
  )
}
