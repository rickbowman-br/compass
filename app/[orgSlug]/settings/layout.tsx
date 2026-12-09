import { redirect, notFound } from "next/navigation";
import { researchNavEnabled } from "@/lib/modules/server";
import { getUserWorkspaces } from "@/lib/workspace";
import { getSessionUser } from "@/lib/session";
import { isPlatformAdminEmail } from "@/lib/platform-admin";
import { isOrgAdminRole } from "@/lib/roles";
import getPrisma from "@/lib/db";
import { Sidebar } from "@/components/sidebar";
import { MobileHeader } from "@/components/mobile-header";
import { PanelProvider } from "@/components/panels/panel-context";
import { PanelShell } from "@/components/panels/panel-shell";
import { cookies } from "next/headers";
import { panelPinCookieName, parsePanelPin } from "@/lib/panel-pin";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LAST_WORKSPACE_COOKIE, pickAnchorWorkspace } from "@/lib/last-workspace";
import { SettingsShell } from "@/components/settings/settings-shell";

// Organization deletion (a server action under this segment) releases attachment files after the rows are gone, under a 20 s budget.
// A layout's maxDuration applies to every page and server action under it; without it the platform default is not guaranteed to cover that.
export const maxDuration = 300;

interface OrgSettingsLayoutProps {
  children: React.ReactNode;
  params: Promise<{ orgSlug: string }>;
}

/**
 * Layout for the org-level settings route (/{orgSlug}/settings) — the first
 * org-scoped (not workspace-scoped) route in the app. Reuses the same
 * Sidebar/MobileHeader chrome as workspace pages, anchored to the
 * caller's remembered workspace in this org or their first membership here.
 * The workspace anchors nav links (Discovery, OKRs, etc.). This page renders
 * organization-wide data.
 *
 * Access is gated to org admins/owners here (not per-action in the page),
 * matching the getWorkspace() -> notFound() convention used by the
 * workspace layout for unauthorized/non-member access.
 */
export default async function OrgSettingsLayout({
  children,
  params,
}: OrgSettingsLayoutProps) {
  const { orgSlug } = await params;

  const user = await getSessionUser();
  if (!user) {
    redirect("/login");
  }

  const prisma = getPrisma();

  // Independent of each other once the user id is known.
  const [orgMembership, workspaces] = await Promise.all([
    prisma.organizationMember.findFirst({
      where: { organization: { slug: orgSlug }, userId: user.id },
      select: { role: true },
    }),
    getUserWorkspaces(user.id),
  ]);

  // Normalized rather than matched exactly, for the same reason documented in
  // lib/permissions.ts and lib/roles.ts: the column is a bare VarChar with no
  // database enum, and several writers have put lowercase values into it. The
  // previous strict comparison here disagreed with the normalized check that
  // gates the actions inside this page, so an org owner stored as 'owner'
  // could be shown admin nav and then 404 on following it.
  if (!isOrgAdminRole(orgMembership?.role)) {
    notFound();
  }

  const cookieStore = await cookies();
  // Use the globally remembered workspace if it belongs to this organization.
  const anchorWorkspace = pickAnchorWorkspace(workspaces, cookieStore.get(LAST_WORKSPACE_COOKIE)?.value, { orgSlug });
  if (!anchorWorkspace) {
    // Org admin with no workspace membership in this org — no workspace to
    // anchor nav on. Extremely unlikely (org admins are typically also
    // workspace members) but fail safe rather than crash the chrome.
    notFound();
  }
  const researchCaptureEnabled = await researchNavEnabled(anchorWorkspace.id);
  const sidebarDefaultOpen = cookieStore.get("sidebar_state")?.value !== "false";
  // Same server-seeded read as the workspace layout — see the note there.
  const initialPanelPin = parsePanelPin(
    cookieStore.get(panelPinCookieName("detail"))?.value
  );

  return (
    // MobileHeader calls usePanelContext() unconditionally, so it needs a
    // PanelProvider ancestor here just like the workspace layout provides —
    // without it, the org settings route crashes client-side on every visit
    // ("usePanelContext must be used inside PanelProvider"). PanelShell is
    // included for parity with the workspace layout; the discovery-rail
    // panel MobileHeader can open is never reachable from this org-scoped
    // route, so it stays closed here.
    <PanelProvider orgSlug={orgSlug} workspaceSlug={anchorWorkspace.slug}>
      <MobileHeader
        orgSlug={orgSlug}
        workspaceSlug={anchorWorkspace.slug}
        workspaceName={anchorWorkspace.name}
        userName={user.name ?? user.email ?? ""}
        userEmail={user.email ?? ""}
        userImage={user.image ?? undefined}
        workspaces={workspaces}
        isOrgAdmin
        isPlatformAdmin={isPlatformAdminEmail(user.email)}
        showOrgRoadmap={workspaces.filter((w) => w.orgSlug === orgSlug).length > 1}
        researchCaptureEnabled={researchCaptureEnabled}
      />

      <TooltipProvider>
        <SidebarProvider
          defaultOpen={sidebarDefaultOpen}
          className="h-[calc(100dvh-3rem)] min-h-0 overflow-hidden md:h-screen"
          style={{
            "--sidebar-width": "13.75rem",
            "--sidebar-width-icon": "3.5rem",
          } as React.CSSProperties}
        >
          <Sidebar
            researchCaptureEnabled={researchCaptureEnabled}
            orgSlug={orgSlug}
            workspaceSlug={anchorWorkspace.slug}
            workspaceName={anchorWorkspace.name}
            userName={user.name ?? user.email ?? ""}
            userEmail={user.email ?? ""}
            userImage={user.image ?? undefined}
            workspaces={workspaces}
            isOrgAdmin
          />

          <SidebarInset className="min-w-0 overflow-y-auto bg-surface-app pb-[env(safe-area-inset-bottom)] md:pb-0">
            <SettingsShell
              backHref={"/" + orgSlug + "/" + anchorWorkspace.slug}
              context={{
                orgSlug,
                workspaceSlug: anchorWorkspace.slug,
                workspaceName: anchorWorkspace.name,
                isOrgAdmin: true,
                isPlatformAdmin: isPlatformAdminEmail(user.email),
              }}
            >
              {children}
            </SettingsShell>
          </SidebarInset>

          {/* Inside SidebarProvider, after SidebarInset — see the note in the
              workspace layout. */}
          <PanelShell initialPin={initialPanelPin} />
        </SidebarProvider>
      </TooltipProvider>
    </PanelProvider>
  );
}
