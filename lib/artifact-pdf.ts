/**
 * Artifact-level PDF export orchestrator shared by two callers:
 *
 *  - `GET /api/artifacts/[artifactId]/pdf` (authenticated UI download)
 *  - `export_artifact_pdf` MCP tool (agent export + rasterized visual QA)
 *
 * Zero schema migration and zero golden-snapshot rebuild: PDFs are rendered on
 * demand in a sandboxed headless browser via lib/capture-pdf.ts, with per-slide
 * PDFs merged on the host via pdf-lib.
 */

import getPrisma from "@/lib/db"
import { getArtifactStorage } from "@/lib/artifact-storage"
import { readArtifactKind, type ArtifactKind } from "@/lib/artifact-kind"
import { isGoogleDriveUrl } from "@/lib/google-drive-links"
import { parseSlideDeck } from "@/lib/slide-parser"
import {
  capturePdf,
  resolveProtectionBypassSecret,
  type CapturePdfResult,
  type PdfFormat,
  type PdfMarginPreset,
  type PdfMediaMode,
} from "@/lib/capture-pdf"

export type ArtifactPdfErrorKind = "not_found" | "unsupported" | "conflict" | "validation" | "render_failed"

export class ArtifactPdfError extends Error {
  constructor(
    message: string,
    readonly kind: ArtifactPdfErrorKind = "render_failed",
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = "ArtifactPdfError"
  }
}

export type ArtifactPdfExport = {
  artifactId: string
  artifactTitle: string
  kind: ArtifactKind
  isHtml: boolean
  revisionId: string
  revisionNumber: number
  filename: string
  sourceUrl: string | null
  capture: CapturePdfResult
}

/**
 * Per-process guard against stacking sandbox boots for one artifact (mirrors
 * lib/artifact-thumbnail.ts).
 */
const exportsInFlight = new Set<string>()

function stripQueryAndFragment(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.search = ""
    parsed.hash = ""
    return parsed.toString()
  } catch {
    return url.split(/[?#]/)[0]
  }
}

/** Safe ASCII filename for Content-Disposition: attachment; filename="...". */
export function buildArtifactPdfFilename(title: string, revisionNumber: number): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
  const base = slug || "artifact"
  return `${base}-rev${revisionNumber}.pdf`
}

export async function exportArtifactPdf(input: {
  artifactId: string
  workspaceId: string
  revisionId?: string
  format?: PdfFormat
  landscape?: boolean
  media?: PdfMediaMode
  margin?: PdfMarginPreset
  includePreviews?: boolean
  pages?: string
}): Promise<ArtifactPdfExport> {
  if (exportsInFlight.has(input.artifactId)) {
    throw new ArtifactPdfError("A PDF export for this artifact is already in progress.", "conflict")
  }
  exportsInFlight.add(input.artifactId)
  try {
    return await exportArtifactPdfUnguarded(input)
  } finally {
    exportsInFlight.delete(input.artifactId)
  }
}

async function exportArtifactPdfUnguarded(input: {
  artifactId: string
  workspaceId: string
  revisionId?: string
  format?: PdfFormat
  landscape?: boolean
  media?: PdfMediaMode
  margin?: PdfMarginPreset
  includePreviews?: boolean
  pages?: string
}): Promise<ArtifactPdfExport> {
  const prisma = getPrisma()
  const artifact = await prisma.artifact.findFirst({
    where: { id: input.artifactId, workspaceId: input.workspaceId },
    select: { id: true, title: true, sourceType: true, kind: true, currentRevisionId: true },
  })
  if (!artifact) {
    throw new ArtifactPdfError(`Artifact "${input.artifactId}" not found.`, "not_found")
  }
  if (artifact.sourceType === "V0_CHAT") {
    throw new ArtifactPdfError("PDF export is not supported for V0_CHAT artifacts in v1.", "unsupported")
  }
  if (artifact.sourceType !== "HTML_UPLOAD" && artifact.sourceType !== "EXTERNAL_LINK") {
    throw new ArtifactPdfError(`PDF export is not supported for ${artifact.sourceType} artifacts.`, "unsupported")
  }

  const targetRevisionId = input.revisionId ?? artifact.currentRevisionId
  if (!targetRevisionId) {
    throw new ArtifactPdfError("Artifact has no revision to export.", "not_found")
  }

  const revision = await prisma.artifactRevision.findFirst({
    where: { id: targetRevisionId, artifactId: artifact.id },
    select: { id: true, revisionNumber: true, externalUrl: true, blobPathname: true },
  })
  if (!revision) {
    throw new ArtifactPdfError(`Artifact revision "${targetRevisionId}" not found.`, "not_found")
  }

  const kind = readArtifactKind(artifact.kind)
  const isHtml = artifact.sourceType === "HTML_UPLOAD"
  let capture: CapturePdfResult

  if (isHtml) {
    if (!revision.blobPathname) {
      throw new ArtifactPdfError("Artifact revision has no uploaded HTML to export.", "not_found")
    }
    const bytes = await getArtifactStorage().get(revision.blobPathname)
    if (!bytes) {
      throw new ArtifactPdfError("Artifact revision's uploaded HTML could not be read from storage.", "not_found")
    }
    const rawHtml = new TextDecoder().decode(bytes)
    if (kind === "SLIDE_DECK") {
      const deck = parseSlideDeck(rawHtml)
      capture = await capturePdf({
        mode: "slides",
        slides: deck.slides.map((slide) => ({ index: slide.index, title: slide.title, html: slide.html })),
        media: input.media,
        includePreviews: input.includePreviews,
        pages: input.pages,
      })
    } else {
      capture = await capturePdf({
        mode: "html",
        html: rawHtml,
        format: input.format,
        landscape: input.landscape,
        media: input.media,
        margin: input.margin,
        includePreviews: input.includePreviews,
        pages: input.pages,
      })
    }
  } else {
    if (!revision.externalUrl) {
      throw new ArtifactPdfError("Artifact revision has no URL to export.", "not_found")
    }
    if (isGoogleDriveUrl(revision.externalUrl)) {
      throw new ArtifactPdfError(
        "Google Drive links cannot be exported to PDF: the capture browser cannot sign in to Google.",
        "unsupported",
      )
    }
    capture = await capturePdf({
      mode: "url",
      url: revision.externalUrl,
      format: input.format,
      landscape: input.landscape,
      media: input.media,
      margin: input.margin,
      includePreviews: input.includePreviews,
      pages: input.pages,
      protectionBypassSecret: resolveProtectionBypassSecret(revision.externalUrl),
      autoProtectionBypass: true,
    })
  }

  return {
    artifactId: artifact.id,
    artifactTitle: artifact.title,
    kind,
    isHtml,
    revisionId: revision.id,
    revisionNumber: revision.revisionNumber,
    filename: buildArtifactPdfFilename(artifact.title, revision.revisionNumber),
    sourceUrl: isHtml ? null : stripQueryAndFragment(capture.finalUrl),
    capture,
  }
}
