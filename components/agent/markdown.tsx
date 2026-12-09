"use client"

import { createContext, useContext, type ComponentProps, type MouseEvent, type ReactNode } from "react"
import { MessageSquare } from "lucide-react"

import { AgentLink } from "@/components/agent/entity-link-card"
import { AgentImage } from "@/components/agent/agent-image"
import { chipClass } from "@/components/comments/mention-chips"
import { MarkdownContent } from "@/components/markdown-content"
import { useWorkItemLinkScope } from "@/components/work-item-link-scope"
import { mentionsAsMarkdownLinks, parseMentionHref } from "@/lib/comment-mentions"
import { conversationHref, workspaceBasePath } from "@/lib/entity-links"
import {
  clearBoardCardHighlights,
  highlightBoardCard,
  parseThreadLinkHref,
  rewriteThreadWikilinks,
} from "@/lib/orchestrator/thread-links"

type ThreadLinkNavigationContextValue = {
  basePath?: string
  routeSegment?: "agent" | "conversations"
  onOpenThread?: (threadId: string) => void
}

const ThreadLinkNavigationContext = createContext<ThreadLinkNavigationContextValue | null>(null)

export function ThreadLinkNavigationProvider({
  basePath,
  routeSegment,
  onOpenThread,
  children,
}: ThreadLinkNavigationContextValue & { children: ReactNode }) {
  return (
    <ThreadLinkNavigationContext.Provider value={{ basePath, routeSegment, onOpenThread }}>
      {children}
    </ThreadLinkNavigationContext.Provider>
  )
}

function ThreadChipLink({ threadId, children }: { threadId: string; children?: ReactNode }) {
  const nav = useContext(ThreadLinkNavigationContext)
  const scope = useWorkItemLinkScope()
  const basePath = nav?.basePath ?? (scope ? workspaceBasePath(scope) : undefined)
  // Never emit a bare `?c=`: it resolves against whatever page the pill is on (e.g. /roadmap?c=id). Callers
  // that can render a pill mount a ThreadLinkNavigationProvider or a WorkItemLinkScope; without either the
  // pill still renders (and highlights its board card) but is not a link.
  const href = basePath
    ? conversationHref(basePath, threadId, { routeSegment: nav?.routeSegment })
    : undefined

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    clearBoardCardHighlights()
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    if (nav?.onOpenThread) {
      e.preventDefault()
      e.stopPropagation()
      nav.onOpenThread(threadId)
    }
  }

  const chipClassName =
    "inline-flex items-center gap-1 rounded-md border border-border-default bg-surface-inset px-1.5 py-0.5 align-baseline text-xs font-medium text-text-primary no-underline transition-colors hover:border-status-info/60 hover:bg-status-info-surface hover:text-status-info focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"

  if (!href) {
    return (
      <span
        data-testid="thread-link-chip"
        data-thread-link={threadId}
        onMouseEnter={() => highlightBoardCard(threadId, { scroll: true })}
        onMouseLeave={() => clearBoardCardHighlights()}
        className={chipClassName}
      >
        <MessageSquare aria-hidden="true" className="size-3 shrink-0 text-status-info" />
        <span>{children}</span>
      </span>
    )
  }

  return (
    <a
      href={href}
      data-testid="thread-link-chip"
      data-thread-link={threadId}
      onMouseEnter={() => {
        highlightBoardCard(threadId, { scroll: true })
      }}
      onMouseLeave={() => {
        clearBoardCardHighlights()
      }}
      onFocus={() => {
        highlightBoardCard(threadId, { scroll: true })
      }}
      onBlur={() => {
        clearBoardCardHighlights()
      }}
      onClick={handleClick}
      className={chipClassName}
    >
      <MessageSquare aria-hidden="true" className="size-3 shrink-0 text-status-info" />
      <span>{children}</span>
    </a>
  )
}

function AgentMarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const mention = parseMentionHref(href)
  if (mention) {
    return (
      <span
        data-testid="comment-mention"
        data-mention-id={mention.id}
        className={chipClass(mention.kind, mention.outside)}
      >
        {children}
      </span>
    )
  }
  const threadId = parseThreadLinkHref(href)
  if (threadId) {
    return <ThreadChipLink threadId={threadId}>{children}</ThreadChipLink>
  }
  return <AgentLink href={href}>{children}</AgentLink>
}

/**
 * Agent transcript markdown: Compass entity links render as live cards (see
 * entity-link-card.tsx), orchestrator `[[thread:<id>|Title]]` markers render as
 * interactive board-highlighting thread chips, and workspace images render inline.
 */
export function Markdown({
  children,
  ...props
}: Omit<ComponentProps<typeof MarkdownContent>, "linkComponent" | "imageComponent">) {
  const rewritten = mentionsAsMarkdownLinks(rewriteThreadWikilinks(children))
  return (
    <MarkdownContent {...props} linkComponent={AgentMarkdownLink} imageComponent={AgentImage}>
      {rewritten}
    </MarkdownContent>
  )
}
