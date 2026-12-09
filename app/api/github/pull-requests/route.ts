import { NextResponse } from "next/server"
import { auth } from "@/auth"
import { getWorkspace } from "@/lib/workspace"
import getPrisma from "@/lib/db"
import { getWorkspacePullRequestIndex } from "@/lib/github/workspace-pr-index"

/**
 * Authenticated, workspace-scoped Shared Workspace PR Index endpoint.
 * GET /api/github/pull-requests?orgSlug=&workspaceSlug=&refresh=1
 *
 * Security invariants:
 * - Requires a valid user session (401 otherwise)
 * - Requires membership in the requested workspace (404 otherwise, never probing other workspaces)
 * - Only queries repositories explicitly approved in the workspace's agent repo allowlist
 * - Never returns raw GitHub tokens or upstream error bodies
 */
export async function GET(req: Request) {
  const session = await auth()
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const { searchParams } = new URL(req.url)
  const orgSlug = searchParams.get("orgSlug")
  const workspaceSlug = searchParams.get("workspaceSlug")
  const forceRefresh = searchParams.get("refresh") === "1"

  if (!orgSlug || !workspaceSlug) {
    return NextResponse.json({ error: "orgSlug and workspaceSlug are required" }, { status: 400 })
  }

  const workspace = await getWorkspace(orgSlug, workspaceSlug, session.user.id)
  if (!workspace) {
    return NextResponse.json({ error: "Not found" }, { status: 404 })
  }

  const snapshot = await getWorkspacePullRequestIndex({
    prisma: getPrisma(),
    workspaceId: workspace.id,
    orgSlug,
    workspaceSlug,
    viewerUserId: session.user.id,
    forceRefresh,
  })

  return NextResponse.json(snapshot, {
    headers: { "Cache-Control": "private, no-store" },
  })
}
