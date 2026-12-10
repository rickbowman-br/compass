import { NextResponse } from "next/server"
import { computeOpportunityExportScope } from "@/lib/workspace-export/opportunity-export-scope"
import {
  isUuid,
  requireScopedWorkspaceAdmin,
  scopedTransferErrorResponse,
} from "@/lib/workspace-export/opportunity-route-helpers"

/** Preview the Phase 1 export scope (included counts + out-of-scope references) for one Opportunity. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ orgSlug: string; workspaceSlug: string; opportunityId: string }> },
) {
  const { orgSlug, workspaceSlug, opportunityId } = await params
  const authResult = await requireScopedWorkspaceAdmin(orgSlug, workspaceSlug)
  if (!authResult.ok) return authResult.response
  if (!isUuid(opportunityId)) {
    return NextResponse.json({ error: "Opportunity not found", code: "OPPORTUNITY_NOT_FOUND" }, { status: 404 })
  }

  try {
    const scope = await computeOpportunityExportScope(authResult.prisma, authResult.workspaceId, opportunityId)
    return NextResponse.json(scope, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    const handled = scopedTransferErrorResponse(error)
    if (handled) return handled
    throw error
  }
}
