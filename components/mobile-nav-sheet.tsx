"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  BarChart3,
  BookOpen,
  Check,
  Clock3,
  FlaskConical,
  House,
  Layers,
  LayoutGrid,
  Lightbulb,
  ListChecks,
  Map,
  MessageSquare,
  MessageSquareCheck,
  MessagesSquare,
  Microscope,
  Moon,
  Puzzle,
  Search,
  Sun,
  Target,
  X,
  type LucideIcon,
} from "lucide-react"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { useLabels } from "@/components/thinking-model/thinking-model-provider"
import { useThemeOptional } from "@/components/theme/theme-provider"
import { getWorkspaceSwitchPath, orderPrimaryNav } from "@/lib/workspace-nav"
import { WorkspaceAvatar } from "@/components/workspace-selector/workspace-cover"
import type { SelectorWorkspace } from "@/components/workspace-selector/model"

export interface MobileNavItem {
  label: string
  path: string
  Icon: LucideIcon
}

interface MobileNavGroup {
  id: string
  heading: string
  items: MobileNavItem[]
}

export interface MobileNavSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  orgSlug: string
  workspaceSlug: string
  workspaceName: string
  workspaces?: SelectorWorkspace[]
  showOrgRoadmap?: boolean
  researchCaptureEnabled?: boolean
  updatesEnabled?: boolean
}

const buildDiscoverPlanItems = (
  okrsLabel: string,
  discoveryLabel: string,
  solutionsLabel: string,
  discoveryFirst: boolean,
  researchCaptureEnabled: boolean,
): MobileNavItem[] => [
  ...orderPrimaryNav(
    [
      { label: okrsLabel, path: "okrs", Icon: Target },
      { label: discoveryLabel, path: "discovery", Icon: Lightbulb },
      { label: solutionsLabel, path: "solutions", Icon: Puzzle },
      { label: "Experiments", path: "experiments", Icon: FlaskConical },
      { label: "Roadmap", path: "roadmap", Icon: Map },
      { label: "Metrics", path: "metrics", Icon: BarChart3 },
    ],
    discoveryFirst,
  ),
  { label: "Feedback", path: "feedback", Icon: MessageSquare },
  ...(researchCaptureEnabled ? [{ label: "Research", path: "capture", Icon: Microscope }] : []),
]

/**
 * Resolves the human-readable current view label for the Option C top switcher
 * (`[Mark] / <Section> ▾`) from the live pathname and workspace vocabulary.
 */
export function resolveMobileSectionLabel({
  pathname,
  orgSlug,
  workspaceSlug,
  workspaceName,
  okrsLabel,
  discoveryLabel,
  solutionsLabel,
}: {
  pathname: string
  orgSlug: string
  workspaceSlug: string
  workspaceName: string
  okrsLabel: string
  discoveryLabel: string
  solutionsLabel: string
}): string {
  if (pathname === `/${orgSlug}/roadmap`) return "All roadmaps"
  if (pathname.startsWith(`/${orgSlug}/settings`)) return "Org Settings"
  if (pathname.startsWith("/settings")) return "Settings"

  const base = `/${orgSlug}/${workspaceSlug}`
  if (!pathname.startsWith(base)) return workspaceName

  const segment = pathname.slice(base.length).split("/")[1]
  switch (segment) {
    case "home":
      return "Home"
    case "conversations":
    case "agent":
      return "Conversations"
    case "updates":
      return "Updates"
    case "okrs":
      return okrsLabel
    case "discovery":
      return discoveryLabel
    case "solutions":
      return solutionsLabel
    case "experiments":
      return "Experiments"
    case "roadmap":
      return "Roadmap"
    case "metrics":
      return "Metrics"
    case "tasks":
      return "Tasks"
    case "decisions":
    case "reviews":
    case "approvals":
      return "Decisions"
    case "docs":
    case "canvas":
      return "Docs"
    case "feedback":
      return "Feedback"
    case "capture":
      return "Research"
    case "notifications":
      return "Notifications"
    case "settings":
      return "Settings"
    case "graph":
      return "Graph"
    case "card-sort":
      return "Card sort"
    default:
      return workspaceName
  }
}

export function MobileNavSheet({
  open,
  onOpenChange,
  orgSlug,
  workspaceSlug,
  workspaceName,
  workspaces = [],
  showOrgRoadmap = false,
  researchCaptureEnabled = false,
  updatesEnabled = false,
}: MobileNavSheetProps) {
  const pathname = usePathname()
  const labels = useLabels()
  const theme = useThemeOptional()
  const [filterQuery, setFilterQuery] = useState("")
  const base = `/${orgSlug}/${workspaceSlug}`

  const groups: MobileNavGroup[] = useMemo(
    () => [
      {
        id: "workspace",
        heading: "Workspace",
        items: [
          { label: "Home", path: "home", Icon: House },
          { label: "Conversations", path: "conversations", Icon: MessagesSquare },
          { label: "Decisions", path: "decisions", Icon: MessageSquareCheck },
          ...(updatesEnabled ? [{ label: "Updates", path: "updates", Icon: Clock3 }] : []),
        ],
      },
      {
        id: "discover-plan",
        heading: "Discover & Plan",
        items: buildDiscoverPlanItems(
          labels.sections.okrs,
          labels.opportunity.plural,
          labels.solution.plural,
          labels.sections.discoveryFirst,
          researchCaptureEnabled,
        ),
      },
      {
        id: "deliver-knowledge",
        heading: "Deliver & Knowledge",
        items: [
          { label: "Tasks", path: "tasks", Icon: ListChecks },
          { label: "Docs", path: "docs", Icon: BookOpen },
        ],
      },
    ],
    [
      labels.sections.okrs,
      labels.opportunity.plural,
      labels.solution.plural,
      labels.sections.discoveryFirst,
      researchCaptureEnabled,
      updatesEnabled,
    ],
  )

  const trimmedQuery = filterQuery.trim().toLowerCase()
  const filteredGroups = useMemo(() => {
    if (!trimmedQuery) return groups
    return groups
      .map((group) => ({
        ...group,
        items: group.items.filter(
          (item) =>
            item.label.toLowerCase().includes(trimmedQuery) ||
            item.path.toLowerCase().includes(trimmedQuery),
        ),
      }))
      .filter((group) => group.items.length > 0)
  }, [groups, trimmedQuery])

  const otherWorkspaces = useMemo(
    () =>
      workspaces.filter((w) => {
        if (!trimmedQuery) return true
        return (
          w.name.toLowerCase().includes(trimmedQuery) ||
          w.orgName.toLowerCase().includes(trimmedQuery) ||
          w.slug.toLowerCase().includes(trimmedQuery)
        )
      }),
    [workspaces, trimmedQuery],
  )

  const isDark =
    theme?.preference === "dark" ||
    (theme?.preference === "system" &&
      typeof document !== "undefined" &&
      document.documentElement.classList.contains("dark"))

  const handleOpenChange = (next: boolean) => {
    if (!next) setFilterQuery("")
    onOpenChange(next)
  }

  const closeSheet = () => {
    setFilterQuery("")
    onOpenChange(false)
  }

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        className="max-h-[84dvh] gap-0 rounded-t-2xl border-t border-border-default bg-surface-panel p-0 text-text-primary shadow-xl md:hidden"
        aria-label="Workspace navigation"
      >
        {/* Drag handle */}
        <div className="flex justify-center pb-1 pt-2.5" aria-hidden="true">
          <span className="h-1 w-9 rounded-full bg-border-strong/70" />
        </div>

        {/* Sheet header */}
        <SheetHeader className="flex-row items-center justify-between gap-2 border-b border-border-default px-4 pb-3 pt-1">
          <div className="flex min-w-0 items-center gap-2.5">
            <WorkspaceAvatar name={workspaceName} size="sm" />
            <div className="min-w-0">
              <SheetTitle className="truncate text-sm font-semibold text-text-primary">
                {workspaceName}
              </SheetTitle>
              <SheetDescription className="truncate text-[11px] text-text-subtle">
                {orgSlug} / {workspaceSlug}
              </SheetDescription>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {theme && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 gap-1.5 rounded-lg border-border-default bg-surface-inset px-2.5 text-xs text-text-secondary hover:bg-surface-interactive-hover hover:text-text-primary"
                aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
                onClick={() => theme.setPreference(isDark ? "light" : "dark")}
              >
                {isDark ? (
                  <>
                    <Sun className="size-3.5" aria-hidden="true" />
                    Light
                  </>
                ) : (
                  <>
                    <Moon className="size-3.5" aria-hidden="true" />
                    Dark
                  </>
                )}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-8 rounded-lg text-text-subtle hover:bg-surface-interactive-hover hover:text-text-primary"
              aria-label="Close navigation"
              onClick={closeSheet}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </SheetHeader>

        {/* Scrollable destination grid */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <nav aria-label="Primary navigation" className="flex flex-col gap-3.5">
            {filteredGroups.map((group) => (
              <section key={group.id} className="flex flex-col gap-1.5">
                <p className="px-1 text-[11px] font-semibold uppercase tracking-wider text-text-subtle">
                  {group.heading}
                </p>
                <div className="grid grid-cols-2 gap-1.5">
                  {group.items.map(({ label, path, Icon }) => {
                    const href = `${base}/${path}`
                    const isActive =
                      pathname.startsWith(href) ||
                      (path === "conversations" && pathname.startsWith(`${base}/agent`))

                    return (
                      <Link
                        key={path}
                        href={href}
                        onClick={closeSheet}
                        aria-current={isActive ? "page" : undefined}
                        className={cn(
                          "flex min-h-11 items-center gap-2.5 rounded-xl border px-3 py-2 text-sm font-medium transition-colors",
                          isActive
                            ? "border-primary/35 bg-primary/10 text-primary"
                            : "border-transparent bg-surface-inset text-text-primary hover:bg-surface-interactive-hover",
                        )}
                      >
                        <Icon
                          className={cn(
                            "size-4 shrink-0",
                            isActive ? "text-primary" : "text-text-subtle",
                          )}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate">{label}</span>
                      </Link>
                    )
                  })}
                </div>
              </section>
            ))}

            {filteredGroups.length === 0 && (
              <p className="py-6 text-center text-sm text-text-subtle">
                No matching views
              </p>
            )}

            {(workspaces.length > 1 || showOrgRoadmap) && (
              <section className="flex flex-col gap-1.5 border-t border-border-default pt-3">
                <p className="px-1 text-[11px] font-semibold uppercase tracking-wider text-text-subtle">
                  Workspaces
                </p>
                <div className="flex flex-col gap-1">
                  {otherWorkspaces.map((w) => {
                    const current = w.orgSlug === orgSlug && w.slug === workspaceSlug
                    const href = getWorkspaceSwitchPath(
                      pathname,
                      orgSlug,
                      workspaceSlug,
                      w.orgSlug,
                      w.slug,
                    )
                    return (
                      <Link
                        key={`${w.orgSlug}/${w.slug}`}
                        href={href}
                        onClick={closeSheet}
                        aria-current={current ? "true" : undefined}
                        className={cn(
                          "flex min-h-10 items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm transition-colors",
                          current
                            ? "bg-primary/10 font-medium text-primary"
                            : "text-text-secondary hover:bg-surface-interactive-hover hover:text-text-primary",
                        )}
                      >
                        <WorkspaceAvatar name={w.name} size="sm" className="size-5 text-[10px]" />
                        <span className="min-w-0 flex-1 truncate">{w.name}</span>
                        {current && <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}
                      </Link>
                    )
                  })}
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {showOrgRoadmap && (
                      <Link
                        href={`/${orgSlug}/roadmap`}
                        onClick={closeSheet}
                        className={cn(
                          "inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors",
                          pathname === `/${orgSlug}/roadmap`
                            ? "border-primary/35 bg-primary/10 text-primary"
                            : "border-border-default bg-surface-inset text-text-secondary hover:bg-surface-interactive-hover hover:text-text-primary",
                        )}
                      >
                        <Layers className="size-3.5" aria-hidden="true" />
                        All roadmaps
                      </Link>
                    )}
                    {workspaces.length > 1 && (
                      <Link
                        href="/dashboard"
                        onClick={closeSheet}
                        className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-border-default bg-surface-inset px-2.5 text-xs font-medium text-text-secondary transition-colors hover:bg-surface-interactive-hover hover:text-text-primary"
                      >
                        <LayoutGrid className="size-3.5" aria-hidden="true" />
                        All workspaces
                      </Link>
                    )}
                  </div>
                </div>
              </section>
            )}
          </nav>
        </div>

        {/* Thumb-zone bottom filter input (no autoFocus so mobile keyboard stays dismissed until tapped) */}
        <div className="shrink-0 border-t border-border-default bg-surface-panel px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-2.5">
          <div className="relative flex items-center">
            <Search
              className="pointer-events-none absolute left-3 size-4 text-text-subtle"
              aria-hidden="true"
            />
            <input
              type="search"
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              placeholder="Filter views…"
              aria-label="Filter views"
              autoComplete="off"
              className="h-10 w-full rounded-xl border border-border-default bg-surface-inset pl-9 pr-8 text-sm text-text-primary placeholder:text-text-subtle focus-visible:border-border-focus focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            {filterQuery && (
              <button
                type="button"
                onClick={() => setFilterQuery("")}
                aria-label="Clear view filter"
                className="absolute right-2.5 rounded p-0.5 text-text-subtle hover:text-text-primary"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  )
}
