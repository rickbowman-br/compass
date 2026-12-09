"use client"

import Link from "next/link"
import { ArrowUpRight, ExternalLink, GitBranch, MessageSquare } from "lucide-react"

import { Section, Field, PanelSkeleton, PanelError, PanelContainer } from "./panel-parts"
import { usePullRequest } from "@/components/github/use-pull-request"
import { PR_CHECKS_DOT, PR_CHECKS_LABEL, PR_STATE_LABEL, PullRequestStateIcon } from "@/components/github/pull-request-state"
import { MarkdownContent } from "@/components/markdown-content"
import { useLabels } from "@/components/thinking-model/thinking-model-provider"
import { buttonVariants } from "@/components/ui/button"
import { parsePullRequestPanelId } from "@/lib/github-pull-request-links"
import type { WorkspacePrCompassLink, WorkspacePrLinkType } from "@/lib/github/workspace-pr-types"
import { cn } from "@/lib/utils"

/**
 * Sidebar for a GitHub pull request, opened from the PR chip in the agent transcript (?detail=pullRequest:owner/repo/123)
 * or the Home Pull Requests & Merges widget (SOL-186 / RM-23).
 * Read-only: it shows state, checks, Compass Loop links and the description, and links out to Compass or GitHub.
 */
export function PullRequestPanel({
  id,
  orgSlug,
  workspaceSlug,
  initialLinks,
}: {
  id: string
  orgSlug: string
  workspaceSlug: string
  initialLinks?: readonly WorkspacePrCompassLink[]
}) {
  const labels = useLabels()
  const ref = parsePullRequestPanelId(id)
  const { summary, settled } = usePullRequest(orgSlug, workspaceSlug, ref)

  if (!ref || (settled && !summary)) return <PanelError label="pull request" />
  if (!summary) return <PanelSkeleton />

  const compassLinks = summary.compassLinks && summary.compassLinks.length > 0 ? summary.compassLinks : (initialLinks ?? [])
  const linkKindLabel = (type: WorkspacePrLinkType): string => {
    switch (type) {
      case "AGENT_THREAD":
        return "Thread"
      case "TASK":
        return "Task"
      case "ROADMAP_ITEM":
        return "Roadmap"
      case "SOLUTION":
        return labels.solution.singular
      case "OPPORTUNITY":
        return labels.opportunity.singular
      case "FEEDBACK_ITEM":
        return "Feedback"
    }
  }

  return (
    <PanelContainer>
      <div className="flex flex-col gap-2">
        <p className="text-xs text-muted-foreground">
          {summary.owner}/{summary.repo} #{summary.number}
        </p>
        <h3 className="text-lg font-semibold leading-snug">{summary.title}</h3>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="inline-flex items-center gap-1.5">
            <PullRequestStateIcon state={summary.state} className="size-4" />
            {PR_STATE_LABEL[summary.state]}
          </span>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span className={cn("size-2 rounded-full", PR_CHECKS_DOT[summary.checks])} aria-hidden="true" />
            {PR_CHECKS_LABEL[summary.checks]}
          </span>
        </div>
        <a href={summary.url} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: "outline", size: "sm" }), "w-fit")}>
          <ExternalLink aria-hidden /> Open on GitHub
        </a>
      </div>

      {compassLinks.length > 0 && (
        <Section label="Linked in Compass" count={compassLinks.length}>
          <ul className="flex flex-col gap-1.5" data-testid="pr-panel-compass-links">
            {compassLinks.map((link) => (
              <li key={`${link.type}:${link.id}`}>
                <Link
                  href={link.href}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border-default bg-surface-inset/60 px-2.5 py-1.5 text-xs transition-colors hover:bg-surface-interactive"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-surface-panel px-1.5 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
                      {link.type === "AGENT_THREAD" ? <MessageSquare className="size-3" aria-hidden="true" /> : null}
                      {link.displayId ?? linkKindLabel(link.type)}
                    </span>
                    <span className="min-w-0 truncate text-text-primary">{link.title}</span>
                  </span>
                  <ArrowUpRight className="size-3.5 shrink-0 text-text-subtle" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <div className="flex flex-col gap-3">
        {summary.author && <Field label="Author">{summary.author}</Field>}
        <Field label="Branches">
          <span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-xs">
            <GitBranch className="size-3.5" aria-hidden="true" />
            {summary.headRef} <span aria-hidden="true">→</span> {summary.baseRef}
          </span>
        </Field>
        <Field label="Changes">
          <span className="text-sm">
            {summary.changedFiles} {summary.changedFiles === 1 ? "file" : "files"},{" "}
            <span className="text-status-success">+{summary.additions}</span> <span className="text-status-danger">-{summary.deletions}</span> across {summary.commits}{" "}
            {summary.commits === 1 ? "commit" : "commits"}
          </span>
        </Field>
        <Field label="Conversation">{summary.comments + summary.reviewComments} comments</Field>
        {summary.state === "open" && summary.mergeable === false && <Field label="Merge status">Has conflicts with {summary.baseRef}</Field>}
      </div>

      {summary.failingChecks.length > 0 && (
        <Section label="Failing checks" count={summary.failingChecks.length}>
          <ul className="flex flex-col gap-1 text-sm">
            {summary.failingChecks.map((name) => (
              <li key={name} className="flex items-center gap-2">
                <span className="size-1.5 shrink-0 rounded-full bg-status-danger" aria-hidden="true" />
                {name}
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section label="Description">
        {summary.body?.trim() ? <MarkdownContent>{summary.body}</MarkdownContent> : <p className="text-sm text-muted-foreground">No description.</p>}
      </Section>
    </PanelContainer>
  )
}
