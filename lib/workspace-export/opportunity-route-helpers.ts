import { NextResponse } from "next/server"
import { auth } from "@/auth"
import { isPermissionError, resolveWorkspaceAdmin } from "@/lib/permissions"
import { OpportunityNotFound } from "@/lib/workspace-export/opportunity-export-scope"
import { OpportunityBundleError } from "@/lib/workspace-export/opportunity-export-bundle"
import { OpportunityImportError } from "@/lib/workspace-export/opportunity-import"

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Upper bound for multipart scoped-bundle upload on plan/commit routes (25 MiB). */
export const MAX_SCOPED_UPLOAD_BYTES = 25 * 1024 * 1024

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

export async function requireScopedWorkspaceAdmin(orgSlug: string, workspaceSlug: string) {
  try {
    const scope = await resolveWorkspaceAdmin(orgSlug, workspaceSlug)
    const session = await auth()
    const userId = session?.user?.id
    if (!userId) {
      return { ok: false as const, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
    }
    return { ok: true as const, ...scope, userId }
  } catch (error) {
    if (isPermissionError(error)) {
      const status = error.message === "Unauthorized" ? 401 : error.message.startsWith("Forbidden") ? 403 : 404
      return { ok: false as const, response: NextResponse.json({ error: error.message }, { status }) }
    }
    throw error
  }
}

export function scopedTransferErrorResponse(error: unknown): NextResponse | null {
  if (error instanceof OpportunityNotFound) {
    return NextResponse.json({ error: error.message, code: "OPPORTUNITY_NOT_FOUND" }, { status: 404 })
  }
  if (error instanceof OpportunityBundleError) {
    const status = error.code === "BLOB_STORAGE_FORBIDDEN" ? 502 : 422
    return NextResponse.json(
      { error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) },
      { status },
    )
  }
  if (error instanceof OpportunityImportError) {
    const status = error.code === "DESTINATION_WORKSPACE_NOT_FOUND" ? 404 : 422
    return NextResponse.json(
      { error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) },
      { status },
    )
  }
  return null
}

export async function readMultipartScopedBundle(
  req: Request,
): Promise<{ ok: true; bytes: Uint8Array; form: FormData } | { ok: false; response: NextResponse }> {
  let form: FormData
  try {
    form = await req.formData()
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: "Expected multipart/form-data with a bundle file." }, { status: 400 }),
    }
  }
  const file = form.get("file")
  if (!(file instanceof File)) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Missing bundle file field." }, { status: 400 }),
    }
  }
  if (file.size === 0) {
    return {
      ok: false,
      response: NextResponse.json({ error: "The bundle file is empty." }, { status: 400 }),
    }
  }
  if (file.size > MAX_SCOPED_UPLOAD_BYTES) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `The bundle exceeds the ${Math.round(MAX_SCOPED_UPLOAD_BYTES / (1024 * 1024))} MB upload limit.` },
        { status: 413 },
      ),
    }
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      response: NextResponse.json({ error: "The bundle file is empty." }, { status: 400 }),
    }
  }
  if (bytes.byteLength > MAX_SCOPED_UPLOAD_BYTES) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `The bundle exceeds the ${Math.round(MAX_SCOPED_UPLOAD_BYTES / (1024 * 1024))} MB upload limit.` },
        { status: 413 },
      ),
    }
  }
  return { ok: true, bytes, form }
}
