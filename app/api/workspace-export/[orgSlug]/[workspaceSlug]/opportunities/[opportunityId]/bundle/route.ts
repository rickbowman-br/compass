import { NextResponse } from "next/server"
import { defaultBlobAdapters } from "@/lib/workspace-export/blobs"
import { exportOpportunityBundleToBuffer } from "@/lib/workspace-export/opportunity-export-bundle"
import {
  isUuid,
  requireScopedWorkspaceAdmin,
  scopedTransferErrorResponse,
} from "@/lib/workspace-export/opportunity-route-helpers"

export const maxDuration = 300

/** Downloads a portable, content-addressed Phase 2 zip bundle for one Opportunity. Workspace/org admins only. */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ orgSlug: string; workspaceSlug: string; opportunityId: string }> },
) {
  const { orgSlug, workspaceSlug, opportunityId } = await params
  const authResult = await requireScopedWorkspaceAdmin(orgSlug, workspaceSlug)
  if (!authResult.ok) return authResult.response
  if (!isUuid(opportunityId)) {
    return NextResponse.json({ error: "Opportunity not found", code: "OPPORTUNITY_NOT_FOUND" }, { status: 404 })
  }

  const url = new URL(req.url)
  const missingBlobPolicy = url.searchParams.get("missingBlobPolicy") === "allow-missing" ? "allow-missing" : "strict"
  const crossWorkspaceDocImagePolicy =
    url.searchParams.get("crossWorkspaceDocImagePolicy") === "skip" ? "skip" : "strict"

  try {
    const zip = await exportOpportunityBundleToBuffer(
      authResult.prisma,
      authResult.workspaceId,
      opportunityId,
      defaultBlobAdapters(),
      { missingBlobPolicy, crossWorkspaceDocImagePolicy },
    )
    const date = new Date().toISOString().slice(0, 10)
    const safeSlug = workspaceSlug.replace(/[^a-zA-Z0-9._-]/g, "_")
    const shortId = opportunityId.slice(0, 8)
    return new Response(Buffer.from(zip), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${safeSlug}-opp-${shortId}-${date}.compass.zip"`,
        "Cache-Control": "no-store",
      },
    })
  } catch (error) {
    const handled = scopedTransferErrorResponse(error)
    if (handled) return handled
    throw error
  }
}
