import { NextResponse } from "next/server"
import { planOpportunityBundleImport } from "@/lib/workspace-export/opportunity-import"
import {
  readMultipartScopedBundle,
  requireScopedWorkspaceAdmin,
  scopedTransferErrorResponse,
} from "@/lib/workspace-export/opportunity-route-helpers"

export const maxDuration = 120

/** Pure read-only staged dry-run analysis of a scoped Opportunity bundle against this workspace. */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ orgSlug: string; workspaceSlug: string }> },
) {
  const { orgSlug, workspaceSlug } = await params
  const authResult = await requireScopedWorkspaceAdmin(orgSlug, workspaceSlug)
  if (!authResult.ok) return authResult.response

  const upload = await readMultipartScopedBundle(req)
  if (!upload.ok) return upload.response

  try {
    const plan = await planOpportunityBundleImport(authResult.prisma, authResult.workspaceId, upload.bytes)
    return NextResponse.json(plan, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    const handled = scopedTransferErrorResponse(error)
    if (handled) return handled
    throw error
  }
}
