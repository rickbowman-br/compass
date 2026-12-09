"use client"

import { useState } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  Building2,
  ChevronDown,
  HelpCircle,
  Layers,
  Lightbulb,
  MessagesSquare,
  Settings,
} from "lucide-react"

import { cn } from "@/lib/utils"
import { useLabels } from "@/components/thinking-model/thinking-model-provider"
import { usePanelContext } from "@/components/panels/panel-context"
import { signOutAction } from "@/lib/actions/auth-actions"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SendCompassFeedbackDialog } from "@/components/feedback/send-compass-feedback-dialog"
import { NotificationBellHeaderLink } from "@/components/notifications/notification-bell"
import { WorkspaceSearchPalette } from "@/components/workspace-search-palette"
import { WorkspaceAvatar } from "@/components/workspace-selector/workspace-cover"
import type { SelectorWorkspace } from "@/components/workspace-selector/model"
import { MobileNavSheet, resolveMobileSectionLabel } from "@/components/mobile-nav-sheet"

function getInitials(name: string): string {
  return name
    .split(" ")
    .map((part) => part[0])
    .slice(0, 2)
    .join("")
    .toUpperCase()
}

interface MobileHeaderProps {
  orgSlug: string
  workspaceSlug: string
  workspaceName: string
  userName: string
  userEmail: string
  userImage?: string
  workspaces?: SelectorWorkspace[]
  /** Org admins/owners see an "Org Settings" link in the account menu. */
  isOrgAdmin?: boolean
  /** Platform admins (PLATFORM_ADMIN_EMAILS) see an "Agent snapshot" link in the account menu. */
  isPlatformAdmin?: boolean
  /** The org has more than one workspace, so the cross-workspace "All roadmaps" page is offered. */
  showOrgRoadmap?: boolean
  /** The research_capture module is enabled in this workspace (Settings > Modules). */
  researchCaptureEnabled?: boolean
  /** The workspace_updates module is enabled in this workspace. */
  updatesEnabled?: boolean
  /** Following is on and available: show the notifications bell. */
  followingEnabled?: boolean
  unreadNotifications?: { count: number; overflow: boolean }
}

export function MobileHeader({
  orgSlug,
  workspaceSlug,
  workspaceName,
  userName,
  userEmail,
  userImage,
  workspaces = [],
  isOrgAdmin = false,
  isPlatformAdmin = false,
  showOrgRoadmap = false,
  researchCaptureEnabled = false,
  updatesEnabled = false,
  followingEnabled = false,
  unreadNotifications = { count: 0, overflow: false },
}: MobileHeaderProps) {
  const labels = useLabels()
  const pathname = usePathname()
  const { openPanel } = usePanelContext()
  const [navOpen, setNavOpen] = useState(false)
  const base = `/${orgSlug}/${workspaceSlug}`

  const discoveryBase = `${base}/discovery`
  const discoveryDetailMatch = pathname.startsWith(discoveryBase)
    ? /^\/([^/]+)\/?$/.exec(pathname.slice(discoveryBase.length))
    : null

  const currentSectionLabel = resolveMobileSectionLabel({
    pathname,
    orgSlug,
    workspaceSlug,
    workspaceName,
    okrsLabel: labels.sections.okrs,
    discoveryLabel: labels.opportunity.plural,
    solutionsLabel: labels.solution.plural,
  })

  const isConversationsActive =
    pathname.startsWith(`${base}/conversations`) || pathname.startsWith(`${base}/agent`)

  return (
    <>
      <header
        className="sticky top-0 z-30 flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-sidebar-border bg-sidebar/95 px-3 backdrop-blur md:hidden"
        style={{ paddingTop: "env(safe-area-inset-top)" }}
      >
        {/* Option C Quiet Breadcrumb Switcher — opens thumb-reachable bottom sheet */}
        <button
          type="button"
          onClick={() => setNavOpen(true)}
          aria-label="Switch workspace view"
          aria-expanded={navOpen}
          aria-haspopup="dialog"
          data-testid="mobile-nav-trigger"
          className="flex h-8 min-w-0 max-w-[60%] items-center gap-1.5 rounded-lg border border-border-default/80 bg-surface-card/75 pl-1.5 pr-2 text-left transition-colors hover:bg-sidebar-accent active:bg-sidebar-accent"
        >
          <WorkspaceAvatar name={workspaceName} size="sm" className="size-5 text-[10px]" />
          <span className="text-xs text-text-subtle/60" aria-hidden="true">
            /
          </span>
          <span className="truncate text-sm font-semibold tracking-tight text-sidebar-foreground">
            {currentSectionLabel}
          </span>
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-text-subtle transition-transform duration-150",
              navOpen && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>

        {/* Compact right actions: Browse (context), Search, Conversations (1-tap), Notifications, Account */}
        <div className="flex shrink-0 items-center gap-1">
          {discoveryDetailMatch && (
            <button
              type="button"
              onClick={() => openPanel("discovery-rail", discoveryDetailMatch[1])}
              className="flex size-8 items-center justify-center rounded-lg text-text-subtle transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
              aria-label={`Browse ${labels.opportunity.lowerPlural}`}
            >
              <Lightbulb className="size-4" aria-hidden="true" />
            </button>
          )}

          <WorkspaceSearchPalette
            orgSlug={orgSlug}
            workspaceSlug={workspaceSlug}
            triggerVariant="icon"
          />

          <Link
            href={`${base}/conversations`}
            aria-label="Conversations"
            aria-current={isConversationsActive ? "page" : undefined}
            data-testid="mobile-header-conversations"
            className={cn(
              "flex size-8 items-center justify-center rounded-lg transition-colors",
              isConversationsActive
                ? "bg-primary/10 text-primary"
                : "text-text-subtle hover:bg-sidebar-accent hover:text-sidebar-foreground",
            )}
          >
            <MessagesSquare className="size-4" aria-hidden="true" />
          </Link>

          {followingEnabled && (
            <NotificationBellHeaderLink
              orgSlug={orgSlug}
              workspaceSlug={workspaceSlug}
              initialCount={unreadNotifications.count}
              initialOverflow={unreadNotifications.overflow}
            />
          )}

          <DropdownMenu>
            <DropdownMenuTrigger
              className="flex size-8 items-center justify-center rounded-lg text-text-subtle transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
              aria-label="Account"
            >
              <Avatar className="size-6 shrink-0">
                {userImage && <AvatarImage src={userImage} alt={userName} />}
                <AvatarFallback className="bg-surface-inset text-[10px] font-semibold text-text-primary">
                  {getInitials(userName || "?")}
                </AvatarFallback>
              </Avatar>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="min-w-[220px]">
              <div className="flex items-center gap-2.5 px-1.5 py-1.5">
                <Avatar className="h-7 w-7 shrink-0">
                  {userImage && <AvatarImage src={userImage} alt={userName} />}
                  <AvatarFallback className="bg-surface-inset text-[10px] font-semibold text-text-primary">
                    {getInitials(userName || "?")}
                  </AvatarFallback>
                </Avatar>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-text-primary">{userName}</p>
                  <p className="truncate text-xs text-text-subtle">{userEmail}</p>
                </div>
              </div>
              <DropdownMenuSeparator />
              {showOrgRoadmap && (
                <DropdownMenuItem className="cursor-pointer p-0">
                  <Link
                    href={`/${orgSlug}/roadmap`}
                    className="flex w-full items-center gap-2 px-1.5 py-1"
                    data-testid="mobile-nav-org-roadmap"
                  >
                    <Layers className="h-3.5 w-3.5 shrink-0 text-text-subtle" aria-hidden="true" />
                    All roadmaps
                  </Link>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem className="cursor-pointer p-0">
                <Link
                  href={`${base}/settings`}
                  className="flex w-full items-center gap-2 px-1.5 py-1"
                >
                  <Settings className="h-3.5 w-3.5 shrink-0 text-text-subtle" aria-hidden="true" />
                  Settings
                </Link>
              </DropdownMenuItem>
              {isOrgAdmin && (
                <DropdownMenuItem className="cursor-pointer p-0">
                  <Link
                    href={`/${orgSlug}/settings`}
                    className="flex w-full items-center gap-2 px-1.5 py-1"
                  >
                    <Building2 className="h-3.5 w-3.5 shrink-0 text-text-subtle" aria-hidden="true" />
                    Org Settings
                  </Link>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem className="cursor-pointer p-0">
                <Link href="/help" className="flex w-full items-center gap-2 px-1.5 py-1">
                  <HelpCircle className="h-3.5 w-3.5 shrink-0 text-text-subtle" aria-hidden="true" />
                  User Guide
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer p-0" closeOnClick={false}>
                <SendCompassFeedbackDialog />
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="cursor-pointer p-0">
                <Link href="/settings/profile" className="flex w-full items-center px-1.5 py-1">
                  Profile
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer p-0">
                <Link href="/settings/agents" className="flex w-full items-center px-1.5 py-1">
                  My agents
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer p-0">
                <Link href="/settings/passkeys" className="flex w-full items-center px-1.5 py-1">
                  Passkeys
                </Link>
              </DropdownMenuItem>
              {isPlatformAdmin && (
                <DropdownMenuItem className="cursor-pointer p-0">
                  <Link
                    href="/settings/admin/agent-snapshot"
                    className="flex w-full items-center px-1.5 py-1"
                  >
                    Agent snapshot
                  </Link>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem className="cursor-pointer p-0">
                <form action={signOutAction} className="w-full">
                  <button type="submit" className="w-full cursor-pointer px-1.5 py-1 text-left">
                    Sign out
                  </button>
                </form>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      <MobileNavSheet
        open={navOpen}
        onOpenChange={setNavOpen}
        orgSlug={orgSlug}
        workspaceSlug={workspaceSlug}
        workspaceName={workspaceName}
        workspaces={workspaces}
        showOrgRoadmap={showOrgRoadmap}
        researchCaptureEnabled={researchCaptureEnabled}
        updatesEnabled={updatesEnabled}
      />
    </>
  )
}
