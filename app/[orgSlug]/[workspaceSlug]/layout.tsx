import { isPlatformAdminEmail } from "@/lib/platform-admin";
import { redirect } from "next/navigation"
import type { Metadata } from "next"
import { getUserWorkspaces } from "@/lib/workspace"
import { getWorkspaceContext, requireWorkspaceContext } from "@/lib/workspace-context"
import { getSessionUser } from "@/lib/session"
import { Sidebar } from "@/components/sidebar"
import { MobileHeader } from "@/components/mobile-header"
import { PanelProvider } from "@/components/panels/panel-context"
import { WorkItemLinkScopeProvider } from "@/components/work-item-link-scope"
import { ThinkingModelProvider } from "@/components/thinking-model/thinking-model-provider"
import { resolveThinkingModel } from "@/lib/thinking-model/resolve"
import { PanelShell } from "@/components/panels/panel-shell"
import { chainGraphEnabled } from "@/lib/chain-graph/flag"
import { AgentRailProvider } from "@/components/agent/agent-rail-context"
import { AgentRail } from "@/components/agent/agent-rail"
import { AgentDrive } from "@/components/agent/agent-drive"
import { ConversationPanelProvider } from "@/components/panels/conversation-panel"
import { initialsOf } from "@/lib/user-initials"
import { WorkspaceThemeStyle } from "@/components/branding/workspace-theme-style"
import { resolveWorkspaceBranding } from "@/lib/branding"
import { cookies } from "next/headers"
import { RememberWorkspace } from "@/components/remember-workspace"
import { panelPinCookieName, parsePanelPin } from "@/lib/panel-pin"
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"
import { getWorkspaceModuleStates } from "@/lib/modules/server"
import { ThemeProvider } from "@/components/theme/theme-provider"
import { workspaceThemeInitScript } from "@/lib/theme"
import getPrisma from "@/lib/db"
import { workspaceUpdatesAvailable } from "@/lib/workspace-updates-capture"
import { followingAvailable } from "@/lib/following-flag"
import { unreadCount } from "@/lib/notifications"
import { ReadOnlyBanner } from "@/components/workspace/read-only-banner"
import { LiveNotificationCardHost } from "@/components/notifications/live-notification-card-host"
import { UndoToastHost } from "@/components/ui/undo-toast-host"
import { WorkspaceVisitRecorder } from "@/components/workspace-selector/workspace-visit-recorder"

// Server actions on every page below (assigning a task, a Doc comment that mentions an agent) can start a cloud agent's run,
// whose sandbox start is deferred with after() and shares the page's function budget. A page-level maxDuration is what sets
// that budget for its server actions, and a layout's applies to every page under it.
export const maxDuration = 300

interface WorkspaceLayoutProps {
  children: React.ReactNode
  params: Promise<{ orgSlug: string; workspaceSlug: string }>
}

// Puts the workspace name in the tab title (Roadmap · Acme · Compass) so tabs
// from different workspaces can be told apart. getWorkspaceContext is wrapped in
// React cache(), so this shares the layout lookup rather than issuing another.
export async function generateMetadata({ params }: Pick<WorkspaceLayoutProps, "params">): Promise<Metadata> {
  const { orgSlug, workspaceSlug } = await params
  const ctx = await getWorkspaceContext(orgSlug, workspaceSlug)
  if (ctx.status !== "ok") return {}
  const name = ctx.workspace.name
  return { title: { default: name + " · Compass", template: "%s · " + name + " · Compass" } }
}

export default async function WorkspaceLayout({
  children,
  params,
}: WorkspaceLayoutProps) {
  const { orgSlug, workspaceSlug } = await params

  // Phase 1: the session is the only thing nothing else can start without.
  const user = await getSessionUser()
  if (!user) {
    redirect("/login")
  }

  // Phase 2: three independent reads. requireWorkspaceContext's own
  // getSessionUser() call resolves from the request memo rather than issuing a
  // second session lookup — that memoization is what makes hoisting it into
  // this Promise.all safe.
  const [ctx, workspaces, cookieStore] = await Promise.all([
    requireWorkspaceContext(orgSlug, workspaceSlug),
    getUserWorkspaces(user.id),
    cookies(),
  ])
  const { workspace, isOrgAdmin, isReadOnly } = ctx
  const sidebarDefaultOpen = cookieStore.get("sidebar_state")?.value !== "false"
  // Read beside sidebar_state, for the same reason: the detail panel's layout
  // has to be correct in the first painted frame, not corrected after
  // hydration. An absent or corrupt cookie parses to unpinned.
  const initialPanelPin = parsePanelPin(
    cookieStore.get(panelPinCookieName("detail"))?.value
  )
  // Same contract again for the agent rail, where `pinned` means "docked open".
  // Seeding it here is what lets a returning user's rail be present in the first
  // painted frame — and, more importantly, lets AgentRail measure the real
  // layout before paint instead of after.
  const initialAgentPin = parsePanelPin(
    cookieStore.get(panelPinCookieName("agent"))?.value
  )
  // Resolved once from the already-loaded workspace (no extra query) and handed
  // to client components as plain data.
  const thinkingModel = resolveThinkingModel(workspace)
  // The nav shows what this workspace has switched on (Settings > Modules); updates and following also need their tables.
  const modules = await getWorkspaceModuleStates(workspace.id)
  const researchCaptureEnabled = modules.research_capture.enabled
  const [updatesEnabled, followingEnabled] = await Promise.all([
    modules.workspace_updates.enabled ? workspaceUpdatesAvailable(getPrisma(), workspace.id) : false,
    modules.following.enabled ? followingAvailable(getPrisma(), workspace.id) : false,
  ])
  // Seeds the bell for the first painted frame; the client refetches on
  // navigation and when the tab becomes visible. Zero cost with following off.
  const unreadNotifications = followingEnabled
    ? await unreadCount(user.id, workspace.id)
    : { count: 0, overflow: false }

  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: workspaceThemeInitScript }} />
      <RememberWorkspace orgSlug={orgSlug} workspaceSlug={workspaceSlug} />
      <WorkspaceThemeStyle branding={resolveWorkspaceBranding(workspace)} />
      <ThemeProvider>
        <div className="workspace-theme-scope contents">
        <ThinkingModelProvider value={thinkingModel}>
        <WorkItemLinkScopeProvider orgSlug={orgSlug} workspaceSlug={workspaceSlug}>
        <PanelProvider orgSlug={orgSlug} workspaceSlug={workspaceSlug}>
        {/* Inside PanelProvider, because the rail measures around the detail
            panel and so reads that context; and at layout level rather than
            inside a page, because the layout is the only thing that survives
            navigation between workspace screens — which is the entire point of
            the rail over the full-page agent screen. A streaming turn keeps
            streaming while the user moves to the Roadmap. */}
        <AgentRailProvider initialPin={initialAgentPin} workspaceId={workspace.id}>
        <ConversationPanelProvider
          workspaceId={workspace.id}
          userId={user.id}
          userInitials={initialsOf(user.name ?? user.email)}
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
        >
        {/* Mobile header — shown on small screens only (hidden on md+) */}
        <MobileHeader
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          workspaceName={workspace.name}
          userName={user.name ?? user.email ?? ""}
          userEmail={user.email ?? ""}
          userImage={user.image ?? undefined}
          workspaces={workspaces}
          isOrgAdmin={isOrgAdmin}
          isPlatformAdmin={isPlatformAdminEmail(user.email)}
          showOrgRoadmap={workspaces.filter((w) => w.orgSlug === orgSlug).length > 1}
          researchCaptureEnabled={researchCaptureEnabled}
          updatesEnabled={updatesEnabled}
          followingEnabled={followingEnabled}
          unreadNotifications={unreadNotifications}
        />

        <UndoToastHost />
        {followingEnabled && <LiveNotificationCardHost orgSlug={orgSlug} workspaceSlug={workspaceSlug} />}
        <WorkspaceVisitRecorder orgSlug={orgSlug} workspaceSlug={workspaceSlug} userScope={user.email || undefined} />

        <TooltipProvider>
          <SidebarProvider
            defaultOpen={sidebarDefaultOpen}
            // `relative` is here for the agent rail's overlay mode, which
            // positions itself `absolute` against this wrapper (offset by the
            // live nav width) when there is not enough room to dock it as a
            // column. Without it the rail would resolve against the viewport
            // and sit under the nav. It changes nothing else: every other
            // absolutely positioned descendant already resolves against a
            // closer positioned ancestor (SidebarInset, or the fixed sidebar
            // container), and `relative` does not capture `fixed` children.
            className="relative h-[calc(100dvh-3rem)] min-h-0 overflow-hidden md:h-screen"
            style={{
              "--sidebar-width": "13.75rem",
              "--sidebar-width-icon": "3.5rem",
            } as React.CSSProperties}
          >
            <Sidebar
              orgSlug={orgSlug}
              workspaceSlug={workspaceSlug}
              workspaceName={workspace.name}
              userName={user.name ?? user.email ?? ""}
              userEmail={user.email ?? ""}
              userImage={user.image ?? undefined}
              workspaces={workspaces}
              isOrgAdmin={isOrgAdmin}
              isPlatformAdmin={isPlatformAdminEmail(user.email)}
              researchCaptureEnabled={researchCaptureEnabled}
              updatesEnabled={updatesEnabled}
              followingEnabled={followingEnabled}
              unreadNotifications={unreadNotifications}
            />

            {/* Between the nav and main content, so the docked rail is a real
                second column in the same flex row — main content yields to it
                rather than scrolling under it. The detail panel stays where it
                is, on the far right, which is the constraint that put the agent
                on this side in the first place. */}
            <AgentRail
              workspaceId={workspace.id}
              basePath={`/${orgSlug}/${workspaceSlug}`}
              userInitials={initialsOf(user.name ?? user.email)}
              userId={user.id}
            />

            <AgentDrive workspaceId={workspace.id} basePath={`/${orgSlug}/${workspaceSlug}`} />

            {/* Main content — full vertical height on mobile (no bottom bar) */}
            <SidebarInset className="min-w-0 overflow-y-auto bg-surface-app pb-[env(safe-area-inset-bottom)] md:pb-0">
              {isReadOnly && <ReadOnlyBanner />}
              {children}
            </SidebarInset>

            {/* Sits here, immediately after SidebarInset and inside
                SidebarProvider, because SidebarProvider renders a plain flex
                row — that is what makes a pinned panel a real third column
                beside main content rather than something floating over it. A
                no-op for overlay mode, which portals out of the tree either
                way. */}
            <PanelShell initialPin={initialPanelPin} chainGraphEnabled={chainGraphEnabled()} />
          </SidebarProvider>
        </TooltipProvider>
        </ConversationPanelProvider>
        </AgentRailProvider>
        </PanelProvider>
        </WorkItemLinkScopeProvider>
        </ThinkingModelProvider>
        </div>
      </ThemeProvider>
    </>
  )
}
