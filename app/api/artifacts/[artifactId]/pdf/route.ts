import { auth } from "@/auth"
import getPrisma from "@/lib/db"
import { resolveWorkspaceAccess } from "@/lib/workspace-context"
import { ArtifactPdfError, exportArtifactPdf } from "@/lib/artifact-pdf"
import {
  PDF_FORMATS,
  PDF_MARGIN_PRESETS,
  PDF_MEDIA_MODES,
  PdfCaptureError,
  type PdfFormat,
  type PdfMarginPreset,
  type PdfMediaMode,
} from "@/lib/capture-pdf"

export const runtime = "nodejs"
export const maxDuration = 120

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseOptionalEnum<T extends string>(raw: string | null, allowed: readonly T[], name: string): T | undefined {
  if (raw === null || raw === "") return undefined
  const match = allowed.find((item) => item.toLowerCase() === raw.trim().toLowerCase())
  if (!match) {
    throw new ArtifactPdfError(`Invalid ${name} "${raw}". Expected one of: ${allowed.join(", ")}.`, "validation")
  }
  return match
}

function parseLandscapeParam(searchParams: URLSearchParams): boolean | undefined {
  const orientation = searchParams.get("orientation")
  const landscape = searchParams.get("landscape")
  if (orientation !== null && orientation !== "") {
    const normalized = orientation.trim().toLowerCase()
    if (normalized === "landscape") return true
    if (normalized === "portrait") return false
    throw new ArtifactPdfError(`Invalid orientation "${orientation}". Expected "portrait" or "landscape".`, "validation")
  }
  if (landscape !== null && landscape !== "") {
    const normalized = landscape.trim().toLowerCase()
    if (normalized === "true" || normalized === "1") return true
    if (normalized === "false" || normalized === "0") return false
    throw new ArtifactPdfError(`Invalid landscape value "${landscape}". Expected "true" or "false".`, "validation")
  }
  return undefined
}

/**
 * Generates and downloads a PDF for an Artifact revision on demand for a
 * signed-in reader of its workspace.
 *
 * ACCESS — mirrors the Artifact page and thumbnail route via
 * `resolveWorkspaceAccess`. Every auth or access miss returns a plain 404 so
 * probing artifact IDs across workspaces never reveals existence.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ artifactId: string }> },
) {
  const notFound = () => Response.json({ error: "Not found" }, { status: 404 })

  const session = await auth()
  if (!session?.user?.id) return notFound()
  const { artifactId } = await params
  if (!UUID_RE.test(artifactId)) return notFound()

  const artifact = await getPrisma().artifact.findUnique({
    where: { id: artifactId },
    select: {
      id: true,
      workspaceId: true,
      workspace: { select: { slug: true, organization: { select: { slug: true } } } },
    },
  })
  if (!artifact?.workspace?.organization) return notFound()

  const access = await resolveWorkspaceAccess(
    artifact.workspace.organization.slug,
    artifact.workspace.slug,
    session.user.id,
  )
  if (!access || access.workspaceId !== artifact.workspaceId) return notFound()

  let revisionId: string | undefined
  let format: PdfFormat | undefined
  let landscape: boolean | undefined
  let media: PdfMediaMode | undefined
  let margin: PdfMarginPreset | undefined
  try {
    const { searchParams } = new URL(request.url)
    const rawRev = searchParams.get("revisionId")
    if (rawRev !== null && rawRev !== "") {
      if (!UUID_RE.test(rawRev)) {
        throw new ArtifactPdfError("Invalid revisionId. Expected a UUID.", "validation")
      }
      revisionId = rawRev
    }
    format = parseOptionalEnum(searchParams.get("format"), PDF_FORMATS, "format")
    landscape = parseLandscapeParam(searchParams)
    media = parseOptionalEnum(searchParams.get("media"), PDF_MEDIA_MODES, "media")
    margin = parseOptionalEnum(searchParams.get("margin"), PDF_MARGIN_PRESETS, "margin")
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Invalid PDF export parameters." },
      { status: 400 },
    )
  }

  try {
    const exported = await exportArtifactPdf({
      artifactId: artifact.id,
      workspaceId: artifact.workspaceId,
      revisionId,
      format,
      landscape,
      media,
      margin,
      includePreviews: false,
    })

    const pdf = exported.capture.pdf
    return new Response(pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(pdf.byteLength),
        "Content-Disposition": `attachment; filename="${exported.filename}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Compass-Pdf-Pages": String(exported.capture.pageCount),
      },
    })
  } catch (error) {
    if (error instanceof ArtifactPdfError) {
      if (error.kind === "not_found") return notFound()
      if (error.kind === "conflict") return Response.json({ error: error.message }, { status: 409 })
      if (error.kind === "unsupported" || error.kind === "validation") {
        return Response.json({ error: error.message }, { status: 400 })
      }
      return Response.json({ error: error.message }, { status: 502 })
    }
    if (error instanceof PdfCaptureError) {
      return Response.json({ error: error.message }, { status: 502 })
    }
    return Response.json({ error: "Could not export artifact to PDF." }, { status: 502 })
  }
}
