import { revalidatePath } from "next/cache"
import { NextResponse } from "next/server"
import { defaultBlobAdapters } from "@/lib/workspace-export/blobs"
import {
  commitOpportunityBundleImport,
  type OpportunityImportResolution,
} from "@/lib/workspace-export/opportunity-import"
import {
  readMultipartScopedBundle,
  requireScopedWorkspaceAdmin,
  scopedTransferErrorResponse,
} from "@/lib/workspace-export/opportunity-route-helpers"

export const maxDuration = 300

function parseResolutions(raw: FormDataEntryValue | null): OpportunityImportResolution[] | null {
  if (raw === null) return []
  if (typeof raw !== "string") return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null
      const obj = item as Record<string, unknown>
      if (typeof obj.conflictKey !== "string" || typeof obj.action !== "string") return null
    }
    return parsed as OpportunityImportResolution[]
  } catch {
    return null
  }
}

/** Fail-closed commit of a scoped Opportunity bundle with explicit conflict resolutions. Workspace/org admins only. */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ orgSlug: string; workspaceSlug: string }> },
) {
  const { orgSlug, workspaceSlug } = await params
  const authResult = await requireScopedWorkspaceAdmin(orgSlug, workspaceSlug)
  if (!authResult.ok) return authResult.response

  const upload = await readMultipartScopedBundle(req)
  if (!upload.ok) return upload.response

  const resolutions = parseResolutions(upload.form.get("resolutions"))
  if (!resolutions) {
    return NextResponse.json({ error: "Invalid resolutions payload; expected JSON array." }, { status: 400 })
  }

  try {
    const report = await commitOpportunityBundleImport(authResult.prisma, authResult.workspaceId, upload.bytes, {
      organizationId: authResult.organizationId,
      importerUserId: authResult.userId,
      blobs: defaultBlobAdapters(),
      resolutions,
    })
    revalidatePath(`/${orgSlug}/${workspaceSlug}/discovery`)
    revalidatePath(`/${orgSlug}/${workspaceSlug}/settings`)
    revalidatePath(`/${orgSlug}/${workspaceSlug}/docs`)
    return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    const handled = scopedTransferErrorResponse(error)
    if (handled) return handled
    throw error
  }
}
