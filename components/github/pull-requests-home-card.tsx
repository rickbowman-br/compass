"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import {
  AlertTriangle,
  Bot,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Layers,
  List,
  MessageSquare,
  RefreshCw,
  Rows2,
  Settings,
} from "lucide-react"

import { useOptionalPanelContext } from "@/components/panels/panel-context"
import { PullRequestPanel } from "@/components/panels/pull-request-panel"
import { PR_CHECKS_DOT, PR_CHECKS_LABEL, PullRequestStateIcon } from "@/components/github/pull-request-state"
import { StatusBadge } from "@/components/patterns/status-badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import {
  countByScopeTab,
  filterWorkspacePrs,
  formatRelativeTime,
  type WorkspacePrBucket,
  type WorkspacePrCompassLink,
  type WorkspacePrDensity,
  type WorkspacePrItem,
  type WorkspacePrScopeTab,
  type WorkspacePrSnapshot,
} from "@/lib/github/workspace-pr-types"
import { cn } from "@/lib/utils"

const REFRESH_DEBOUNCE_MS = 10_000

const BUCKET_META: Record<
  WorkspacePrBucket,
  { label: string; tone: "warning" | "success" | "danger" | "neutral" | "info"; dotClass: string }
> = {
  NEEDS_REVIEW: { label: "Needs review", tone: "warning", dotClass: "bg-status-warning" },
  READY_TO_MERGE: { label: "Ready to merge", tone: "success", dotClass: "bg-status-success" },
  CI_BLOCKED: { label: "CI blocked", tone: "danger", dotClass: "bg-status-danger" },
  DRAFT: { label: "Draft", tone: "neutral", dotClass: "bg-border-strong" },
  MERGED: { label: "Merged", tone: "info", dotClass: "bg-primary" },
}

const SUMMARY_COUNTERS: ReadonlyArray<{
  bucket: WorkspacePrBucket
  label: string
  countKey: "needsReview" | "readyToMerge" | "ciBlocked" | "merged7d"
  dotClass: string
}> = [
  { bucket: "NEEDS_REVIEW", label: "Needs Review", countKey: "needsReview", dotClass: "bg-status-warning" },
  { bucket: "READY_TO_MERGE", label: "Ready to Merge", countKey: "readyToMerge", dotClass: "bg-status-success" },
  { bucket: "CI_BLOCKED", label: "CI Blocked", countKey: "ciBlocked", dotClass: "bg-status-danger" },
  { bucket: "MERGED", label: "Merged 7d", countKey: "merged7d", dotClass: "bg-primary" },
]

const SCOPE_TABS: ReadonlyArray<{ id: WorkspacePrScopeTab; label: string }> = [
  { id: "all", label: "All" },
  { id: "waiting_on_me", label: "Waiting on Me" },
  { id: "agent_prs", label: "Agent PRs" },
  { id: "merged", label: "Merged" },
]

function primaryWorkLink(links: readonly WorkspacePrCompassLink[]): WorkspacePrCompassLink | null {
  return (
    links.find((l) => l.type === "TASK") ??
    links.find((l) => l.type === "ROADMAP_ITEM") ??
    links.find((l) => l.type === "SOLUTION") ??
    links.find((l) => l.type === "OPPORTUNITY") ??
    null
  )
}

function agentThreadLink(links: readonly WorkspacePrCompassLink[]): WorkspacePrCompassLink | null {
  return links.find((l) => l.type === "AGENT_THREAD") ?? null
}

function visibleLoopChips(links: readonly WorkspacePrCompassLink[]): WorkspacePrCompassLink[] {
  return links.filter((l) => l.type !== "AGENT_THREAD").slice(0, 3)
}

export interface PullRequestsHomeCardProps {
  orgSlug: string
  workspaceSlug: string
  title?: string
  maxItems?: number
  defaultTab?: WorkspacePrScopeTab
  defaultDensity?: WorkspacePrDensity
  configuredRepos?: string[]
  settingsHref?: string
  /** Optional preloaded snapshot (used in tests or SSR hydration). */
  initialSnapshot?: WorkspacePrSnapshot | null
  className?: string
}

/**
 * Actionable Studio Quiet internal Home widget for Pull Requests & Merges (SOL-186 / ART-63 / TASK-250).
 * Team-only: never mounted on the public Customer Portal.
 * Clicking any PR row opens the shipped RM-23 PullRequestPanel as an in-place slide-over Review Tray.
 */
export function PullRequestsHomeCard({
  orgSlug,
  workspaceSlug,
  title = "Pull Requests & Merges",
  maxItems = 12,
  defaultTab = "all",
  defaultDensity = "comfortable",
  configuredRepos = [],
  settingsHref,
  initialSnapshot = null,
  className,
}: PullRequestsHomeCardProps) {
  const panels = useOptionalPanelContext()
  const [fetchedSnapshot, setFetchedSnapshot] = useState<WorkspacePrSnapshot | null>(null)
  const [loading, setLoading] = useState<boolean>(initialSnapshot === null)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [fetchError, setFetchError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<WorkspacePrScopeTab>(defaultTab)
  const [bucketFilter, setBucketFilter] = useState<WorkspacePrBucket | null>(null)
  const [density, setDensity] = useState<WorkspacePrDensity>(defaultDensity)
  const [trayPr, setTrayPr] = useState<WorkspacePrItem | null>(null)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const lastManualRefreshRef = useRef<number>(0)

  const snapshot = fetchedSnapshot ?? initialSnapshot
  const resolvedSettingsHref = settingsHref ?? `/${orgSlug}/${workspaceSlug}/settings`

  const loadSnapshot = useCallback(
    async (opts?: { forceRefresh?: boolean }) => {
      const isForce = Boolean(opts?.forceRefresh)
      if (isForce) {
        const elapsed = Date.now() - lastManualRefreshRef.current
        if (elapsed < REFRESH_DEBOUNCE_MS && lastManualRefreshRef.current > 0) return
        lastManualRefreshRef.current = Date.now()
        setRefreshing(true)
      } else {
        setLoading((prev) => (snapshot === null ? true : prev))
      }
      setFetchError(null)

      try {
        const qs = new URLSearchParams({ orgSlug, workspaceSlug })
        if (isForce) qs.set("refresh", "1")
        const res = await fetch(`/api/github/pull-requests?${qs.toString()}`, { cache: "no-store" })
        if (!res.ok) {
          throw new Error(`Unable to load pull requests (${res.status}).`)
        }
        const data = (await res.json()) as WorkspacePrSnapshot
        setFetchedSnapshot(data)
        setNowMs(Date.now())
      } catch (err) {
        setFetchError(err instanceof Error ? err.message : "Unable to load pull requests.")
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [orgSlug, workspaceSlug, snapshot],
  )

  useEffect(() => {
    if (initialSnapshot !== null) return
    let cancelled = false
    const qs = new URLSearchParams({ orgSlug, workspaceSlug })
    fetch(`/api/github/pull-requests?${qs.toString()}`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Unable to load pull requests (${res.status}).`)
        return (await res.json()) as WorkspacePrSnapshot
      })
      .then((data) => {
        if (cancelled) return
        setFetchedSnapshot(data)
        setFetchError(null)
        setNowMs(Date.now())
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        setFetchError(err instanceof Error ? err.message : "Unable to load pull requests.")
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [orgSlug, workspaceSlug, initialSnapshot])

  const repos = snapshot?.repos ?? configuredRepos
  const items = useMemo(() => snapshot?.items ?? [], [snapshot])
  const counts = snapshot?.counts ?? { needsReview: 0, readyToMerge: 0, ciBlocked: 0, draft: 0, merged7d: 0, totalOpen: 0 }
  const tabCounts = useMemo(
    () => countByScopeTab(items, snapshot?.viewerGithubLogin ?? null),
    [items, snapshot?.viewerGithubLogin],
  )

  const filteredItems = useMemo(() => {
    const filtered = filterWorkspacePrs(items, {
      tab: activeTab,
      bucketFilter,
      viewerGithubLogin: snapshot?.viewerGithubLogin ?? null,
    })
    return filtered.slice(0, maxItems)
  }, [items, activeTab, bucketFilter, snapshot?.viewerGithubLogin, maxItems])

  const handleToggleBucket = (bucket: WorkspacePrBucket) => {
    setBucketFilter((prev) => {
      const next = prev === bucket ? null : bucket
      if (next === "MERGED" && activeTab !== "merged" && activeTab !== "agent_prs") {
        setActiveTab("merged")
      } else if (next !== null && next !== "MERGED" && activeTab === "merged") {
        setActiveTab("all")
      }
      return next
    })
  }

  const handleTabChange = (tab: WorkspacePrScopeTab) => {
    setActiveTab(tab)
    if (tab === "merged" && bucketFilter !== null && bucketFilter !== "MERGED") {
      setBucketFilter(null)
    } else if (tab !== "merged" && bucketFilter === "MERGED") {
      setBucketFilter(null)
    }
  }

  const handleOpenTray = (item: WorkspacePrItem) => {
    if (panels) {
      panels.openPanel("pullRequest", item.panelId)
    } else {
      setTrayPr(item)
    }
  }

  const isUnconnected = snapshot?.status === "unconnected" || snapshot?.status === "not_configured"
  const isStale = Boolean(snapshot?.isStale || snapshot?.status === "rate_limited")
  const syncLabel = snapshot?.lastSyncedAt ? `Synced ${formatRelativeTime(snapshot.lastSyncedAt, nowMs)}` : null

  return (
    <section
      aria-label={title}
      data-testid="pull-requests-home-card"
      className={cn(
        "flex flex-col gap-4 rounded-xl border border-border-default bg-surface-panel p-5 text-text-primary shadow-[var(--shadow-card)]",
        className,
      )}
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <GitPullRequest className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="text-base font-semibold tracking-tight text-text-primary">{title}</h2>
            {repos.slice(0, 2).map((repo) => (
              <span
                key={repo}
                className="inline-flex items-center rounded-md border border-border-default bg-surface-inset px-2 py-0.5 font-mono text-[11px] text-text-secondary"
              >
                {repo}
              </span>
            ))}
            {repos.length > 2 ? (
              <span className="text-xs text-text-subtle">+{repos.length - 2} more</span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-text-subtle">
            {syncLabel ? <span data-testid="pr-sync-timestamp">{syncLabel}</span> : null}
            {isStale ? (
              <StatusBadge status="warning" data-testid="pr-stale-badge">
                <AlertTriangle className="size-3" aria-hidden="true" />
                {snapshot?.status === "rate_limited" ? "Rate limited · Stale cache" : "Stale cache"}
              </StatusBadge>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Density toggle */}
          <div
            role="group"
            aria-label="Row density"
            className="inline-flex items-center rounded-lg border border-border-default bg-surface-inset p-0.5"
          >
            <button
              type="button"
              aria-pressed={density === "comfortable"}
              onClick={() => setDensity("comfortable")}
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                density === "comfortable"
                  ? "bg-surface-panel text-text-primary shadow-xs"
                  : "text-text-subtle hover:text-text-primary",
              )}
            >
              <Rows2 className="size-3.5" aria-hidden="true" />
              Comfortable
            </button>
            <button
              type="button"
              aria-pressed={density === "compact"}
              onClick={() => setDensity("compact")}
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                density === "compact"
                  ? "bg-surface-panel text-text-primary shadow-xs"
                  : "text-text-subtle hover:text-text-primary",
              )}
            >
              <List className="size-3.5" aria-hidden="true" />
              Compact
            </button>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadSnapshot({ forceRefresh: true })}
            disabled={loading || refreshing}
            aria-label="Refresh pull requests"
          >
            <RefreshCw className={cn("size-3.5", (loading || refreshing) && "animate-spin")} aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </div>

      {/* Stale / rate-limit warning banner */}
      {isStale && snapshot ? (
        <div
          role="status"
          data-testid="pr-stale-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-warning/30 bg-status-warning-surface px-3 py-2 text-xs text-status-warning"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            {snapshot.status === "rate_limited"
              ? "GitHub rate limit reached. Showing cached snapshot — mergeability and CI may be outdated."
              : "Showing cached pull request snapshot. Refresh to check live GitHub status."}
          </span>
          {snapshot.rateLimitResetAt ? (
            <span className="font-mono text-[11px]">
              Resets {formatRelativeTime(snapshot.rateLimitResetAt, nowMs) || snapshot.rateLimitResetAt}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Loading skeleton */}
      {loading && !snapshot ? (
        <div className="flex flex-col gap-3" data-testid="pr-loading-state" aria-busy="true">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-14 animate-pulse rounded-lg bg-surface-inset" />
            ))}
          </div>
          <div className="h-12 animate-pulse rounded-lg bg-surface-inset" />
          <div className="h-12 animate-pulse rounded-lg bg-surface-inset" />
        </div>
      ) : isUnconnected ? (
        /* Unconnected GitHub empty state */
        <div
          data-testid="pr-unconnected-state"
          className="flex flex-col items-start justify-between gap-3 rounded-lg border border-dashed border-border-strong bg-surface-inset/70 p-4 sm:flex-row sm:items-center"
        >
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium text-text-primary">
              {snapshot?.status === "not_configured"
                ? "GitHub App is not configured for this deployment"
                : "Connect a GitHub repository to track pull requests"}
            </p>
            <p className="text-xs text-text-subtle">
              {snapshot?.status === "not_configured"
                ? "Configure the Compass GitHub App to surface live review status, CI checks, and Compass Loop links here."
                : "Approve one or more repositories in Workspace Settings to see review queues, CI status, and merged PRs on Home."}
            </p>
          </div>
          <Link href={resolvedSettingsHref} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0")}>
            <Settings className="size-3.5" aria-hidden="true" />
            Workspace Settings
          </Link>
        </div>
      ) : fetchError && !snapshot ? (
        /* Error state without cached data */
        <div
          data-testid="pr-error-state"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-danger/30 bg-status-danger-surface px-4 py-3 text-xs text-status-danger"
        >
          <span>{fetchError}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadSnapshot({ forceRefresh: true })}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          {/* 4 Clickable Summary Counters */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="group" aria-label="Pull request status filters">
            {SUMMARY_COUNTERS.map((counter) => {
              const selected = bucketFilter === counter.bucket
              const value = counts[counter.countKey]
              return (
                <button
                  key={counter.bucket}
                  type="button"
                  aria-pressed={selected}
                  data-testid={`pr-counter-${counter.bucket.toLowerCase()}`}
                  onClick={() => handleToggleBucket(counter.bucket)}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors",
                    selected
                      ? "border-primary bg-primary/5 text-text-primary"
                      : "border-border-default bg-surface-inset/50 text-text-secondary hover:bg-surface-interactive",
                  )}
                >
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-subtle">
                    <span className={cn("size-2 rounded-full", counter.dotClass)} aria-hidden="true" />
                    {counter.label}
                  </span>
                  <span className="text-xl font-semibold tabular-nums text-text-primary">{value}</span>
                </button>
              )
            })}
          </div>

          {/* Quick Scope Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-default pb-2">
            <div role="tablist" aria-label="Pull request scope" className="flex flex-wrap items-center gap-1">
              {SCOPE_TABS.map((tab) => {
                const selected = activeTab === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-testid={`pr-tab-${tab.id}`}
                    onClick={() => handleTabChange(tab.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                      selected
                        ? "bg-surface-navigation-active text-text-primary"
                        : "text-text-subtle hover:bg-surface-interactive hover:text-text-primary",
                    )}
                  >
                    <span>{tab.label}</span>
                    <span className="rounded-full bg-surface-panel px-1.5 py-0.25 text-[11px] tabular-nums text-text-subtle">
                      {tabCounts[tab.id]}
                    </span>
                  </button>
                )
              })}
            </div>

            {bucketFilter ? (
              <button
                type="button"
                onClick={() => setBucketFilter(null)}
                className="text-xs font-medium text-primary hover:underline"
              >
                Clear {BUCKET_META[bucketFilter].label.toLowerCase()} filter
              </button>
            ) : null}
          </div>

          {/* PR Rows or Empty State */}
          {filteredItems.length === 0 ? (
            <div
              data-testid="pr-empty-state"
              className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-default bg-surface-inset/40 px-4 py-8 text-center"
            >
              <p className="text-sm font-medium text-text-primary">
                {items.length === 0 ? "No open or recently merged pull requests" : "No pull requests match this filter"}
              </p>
              <p className="text-xs text-text-subtle">
                {items.length === 0
                  ? "Pull requests opened or merged within the last 7 days in your approved repos will appear here."
                  : "Try switching tabs or clearing the active status filter."}
              </p>
              {bucketFilter || activeTab !== "all" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setBucketFilter(null)
                    setActiveTab("all")
                  }}
                >
                  Reset filters
                </Button>
              ) : null}
            </div>
          ) : (
            <ul
              data-testid="pr-list"
              data-density={density}
              className="flex flex-col divide-y divide-border-default overflow-hidden rounded-lg border border-border-default bg-surface-panel"
            >
              {filteredItems.map((item) => {
                const bucketMeta = BUCKET_META[item.bucket]
                const threadLink = agentThreadLink(item.compassLinks)
                const workLink = primaryWorkLink(item.compassLinks)
                const loopChips = visibleLoopChips(item.compassLinks)
                const isCompact = density === "compact"

                return (
                  <li key={item.id} data-testid={`pr-row-${item.number}`} className="group">
                    <div
                      className={cn(
                        "flex items-start justify-between gap-3 transition-colors hover:bg-surface-interactive/60",
                        isCompact ? "px-3 py-2" : "px-3.5 py-3",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => handleOpenTray(item)}
                        className="flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <PullRequestStateIcon state={item.state} className="size-3.5 shrink-0" />
                          <span className="font-mono text-xs text-text-subtle">#{item.number}</span>
                          <span className="min-w-0 truncate text-sm font-medium text-text-primary group-hover:text-primary">
                            {item.title}
                          </span>
                          <StatusBadge status={bucketMeta.tone}>{bucketMeta.label}</StatusBadge>
                          {item.isAgentPr ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-info-surface px-1.5 py-0.5 text-[11px] font-medium text-status-info">
                              <Bot className="size-3" aria-hidden="true" />
                              Agent
                            </span>
                          ) : null}
                          {item.stack.parentPrNumber !== null ? (
                            <span className="inline-flex items-center gap-1 rounded-md border border-border-default bg-surface-inset px-1.5 py-0.5 font-mono text-[11px] text-text-secondary">
                              <Layers className="size-3" aria-hidden="true" />
                              Stacked on #{item.stack.parentPrNumber}
                            </span>
                          ) : null}
                        </div>

                        {!isCompact ? (
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-subtle">
                            <span className="inline-flex items-center gap-1.5">
                              <span className={cn("size-1.5 rounded-full", PR_CHECKS_DOT[item.checks])} aria-hidden="true" />
                              {PR_CHECKS_LABEL[item.checks]}
                            </span>
                            {item.author ? <span>{item.author}</span> : null}
                            {item.headRef && item.baseRef ? (
                              <span className="inline-flex items-center gap-1 font-mono text-[11px]">
                                <GitBranch className="size-3" aria-hidden="true" />
                                <span className="max-w-36 truncate">{item.headRef}</span>
                                <span aria-hidden="true">→</span>
                                <span>{item.baseRef}</span>
                              </span>
                            ) : null}
                            {item.changedFiles > 0 ? (
                              <span className="tabular-nums">
                                <span className="text-status-success">+{item.additions}</span>{" "}
                                <span className="text-status-danger">-{item.deletions}</span>
                              </span>
                            ) : null}
                            <span>{formatRelativeTime(item.mergedAt ?? item.updatedAt, nowMs)}</span>
                          </div>
                        ) : null}

                        {loopChips.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            {loopChips.map((chip) => (
                              <span
                                key={`${chip.type}:${chip.id}`}
                                className="inline-flex items-center gap-1 rounded-md border border-border-default bg-surface-inset px-1.5 py-0.5 text-[11px] text-text-secondary"
                              >
                                {chip.displayId ? <span className="font-mono font-medium">{chip.displayId}</span> : null}
                                <span className="max-w-44 truncate">{chip.title}</span>
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </button>

                      {/* 1-click quick jump links */}
                      <div className="flex shrink-0 items-center gap-1 pt-0.5">
                        {isCompact ? (
                          <span
                            className={cn("mr-1 size-2 rounded-full", PR_CHECKS_DOT[item.checks])}
                            title={PR_CHECKS_LABEL[item.checks]}
                            aria-label={PR_CHECKS_LABEL[item.checks]}
                            role="img"
                          />
                        ) : null}
                        {threadLink ? (
                          <Link
                            href={threadLink.href}
                            title={`Open thread: ${threadLink.title}`}
                            aria-label={`Open Agent Thread for PR #${item.number}`}
                            className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "size-7 text-text-subtle hover:text-text-primary")}
                          >
                            <MessageSquare className="size-3.5" aria-hidden="true" />
                          </Link>
                        ) : null}
                        {workLink ? (
                          <Link
                            href={workLink.href}
                            title={`Open ${workLink.displayId ?? workLink.title}`}
                            aria-label={`Open ${workLink.displayId ?? "linked work item"} for PR #${item.number}`}
                            className="inline-flex h-7 items-center rounded-md px-1.5 font-mono text-[11px] font-medium text-text-secondary transition-colors hover:bg-surface-interactive hover:text-text-primary"
                          >
                            {workLink.displayId ?? "Open"}
                          </Link>
                        ) : null}
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`Open PR #${item.number} on GitHub`}
                          aria-label={`Open PR #${item.number} on GitHub`}
                          className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "size-7 text-text-subtle hover:text-text-primary")}
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                        </a>
                      </div>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}

      {/* Standalone fallback Slide-Over Review Tray when rendered outside PanelProvider */}
      {!panels ? (
        <Sheet open={trayPr !== null} onOpenChange={(open) => { if (!open) setTrayPr(null) }}>
          <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg" data-testid="pr-review-tray">
            <SheetHeader className="border-b border-border-default">
              <SheetTitle>Pull request</SheetTitle>
              <SheetDescription>
                {trayPr ? `${trayPr.repoFullName} #${trayPr.number}` : ""}
              </SheetDescription>
            </SheetHeader>
            {trayPr ? (
              <div className="p-4">
                <PullRequestPanel
                  id={trayPr.panelId}
                  orgSlug={orgSlug}
                  workspaceSlug={workspaceSlug}
                  initialLinks={trayPr.compassLinks}
                />
              </div>
            ) : null}
          </SheetContent>
        </Sheet>
      ) : null}
    </section>
  )
}
