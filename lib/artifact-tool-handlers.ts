import getPrisma from "@/lib/db"
import { fail, ok, okWithImages } from "@/lib/mcp-output"
import { getArtifactStorage } from "@/lib/artifact-storage"
import { getMcpActor } from "@/lib/mcp-authz"
import { isAgentIdentityActor } from "@/lib/agent-access"
import { createV0Artifact, refreshV0Artifact } from "@/lib/v0-artifacts"
import { loadStagedArtifactUpload, prepareArtifactUpload } from "@/lib/artifact-upload"
import { S3_UPLOAD_INSTRUCTIONS } from "@/lib/storage/instructions"
import {
  archiveArtifact as archiveArtifactCore,
  createExternalArtifact,
  createHtmlArtifact,
  linkArtifactToSolution,
  linkArtifactToDecision,
  unlinkArtifactFromDecision,
  linkArtifactToExperiment,
  unlinkArtifactFromExperiment,
  getArtifactDecisions,
  getArtifactExperimentIds,
  getExperimentArtifactIds,
  getArtifactSolutionIds,
  replaceExternalArtifactRevision,
  replaceHtmlArtifactRevision,
  unlinkArtifactFromSolution,
  updateArtifactMetadata,
  validateArtifactTitle,
  validateExternalUrl,
  validateHtmlUpload,
} from "@/lib/artifacts"
import { countEntityLinksByArtifact } from "@/lib/links/readers"
import { captureAndStoreArtifactThumbnail, scheduleArtifactThumbnailCapture } from "@/lib/artifact-thumbnail"
import { exportArtifactPdf } from "@/lib/artifact-pdf"
import type { PdfFormat, PdfMarginPreset, PdfMediaMode } from "@/lib/capture-pdf"
import { assertKindAllowedForSource, parseArtifactKind, readArtifactKind } from "@/lib/artifact-kind"
import { listArtifactSlides } from "@/lib/artifact-slides"
import { optionalCompassUrl, safeEntityUrl, trustedCompassBaseUrl, withUrlLine } from "@/lib/compass-url"

/**
 * Resolves the absolute, human-clickable page URL of Artifacts in one workspace
 * — the link an agent relays to a person (`<origin>/{org}/{ws}/docs/artifacts/{id}`).
 *
 * Looks the workspace slugs up once so a list doesn't cost one query per row.
 * Never throws and never fails the tool call: by the time this runs the
 * Artifact write has usually already committed, so an unresolvable workspace or
 * an unconfigured/unsafe origin degrades to `null` (no link) rather than
 * reporting a successful create as an error.
 */
async function artifactUrlResolver(workspaceId: string): Promise<(artifactId: string) => string | null> {
  try {
    const workspace = await getPrisma().workspace.findUnique({ where: { id: workspaceId }, select: { slug: true, organization: { select: { slug: true } } } })
    return (artifactId) => {
      try { return safeEntityUrl({ orgSlug: workspace?.organization?.slug, workspaceSlug: workspace?.slug, type: "artifact", id: artifactId }) }
      catch { return null }
    }
  } catch { return () => null }
}

export async function listArtifacts({ workspaceId, includeArchived = false, experimentId }: { workspaceId: string; includeArchived?: boolean; experimentId?: string }) {
  const prisma = getPrisma()
  // Filtering by Experiment resolves the linked ids first (workspace-scoped, both ends live), then lists only those; an unknown or foreign
  // experiment simply has no artifacts.
  const linkedIds = experimentId ? await getExperimentArtifactIds(prisma, workspaceId, experimentId) : undefined
  const artifacts = linkedIds && linkedIds.length === 0 ? [] : await prisma.artifact.findMany({
    where: { workspaceId, ...(includeArchived ? {} : { status: "ACTIVE" }), ...(linkedIds ? { id: { in: linkedIds } } : {}) },
    include: { currentRevision: { select: { revisionNumber: true, filename: true, externalUrl: true } }, _count: { select: { revisions: true } } },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
  })
  const linkCounts = await countEntityLinksByArtifact(prisma, workspaceId, artifacts.map((artifact) => artifact.id))
  const urlFor = await artifactUrlResolver(workspaceId)
  const items = artifacts.map((artifact) => ({ ...artifact, _count: { ...artifact._count, links: linkCounts.get(artifact.id) ?? 0 }, kind: readArtifactKind(artifact.kind), url: urlFor(artifact.id) }))
  const lines = items.map((item) => `- ${item.title} (${item.id})${item.url ? `\n  URL: ${item.url}` : ""}`)
  return ok(`${artifacts.length} artifact${artifacts.length === 1 ? "" : "s"} found.${lines.length ? `\n${lines.join("\n")}` : ""}`, { items, count: artifacts.length })
}

export async function getArtifact({ artifactId }: { artifactId: string }) {
  const prisma = getPrisma()
  const artifact = await prisma.artifact.findUnique({ where: { id: artifactId }, include: { currentRevision: true, revisions: { orderBy: { revisionNumber: "desc" } } } })
  if (!artifact) return fail(`Artifact "${artifactId}" not found.`)
  const solutionIds = await getArtifactSolutionIds(prisma, artifact.workspaceId, artifact.id)
  const solutions = solutionIds.length ? await prisma.solution.findMany({ where: { id: { in: solutionIds }, workspaceId: artifact.workspaceId }, select: { id: true, title: true } }) : []
  const decisions = await getArtifactDecisions(artifact.workspaceId, artifact.id)
  const experimentIds = await getArtifactExperimentIds(prisma, artifact.workspaceId, artifact.id)
  const experiments = experimentIds.length ? await prisma.experiment.findMany({ where: { id: { in: experimentIds }, workspaceId: artifact.workspaceId }, select: { id: true, title: true, status: true }, orderBy: [{ title: "asc" }, { id: "asc" }] }) : []
  // Blob pathnames are private storage keys, not caller-facing data. thumbnailPathname
  // is stripped for exactly the same reason blobPathname always has been — it was added
  // by migration 077 and would otherwise ride out through this spread unnoticed. The
  // remaining thumbnail_* metadata is safe and useful, so it stays.
  const safeRevisions = artifact.revisions.map(
    ({ blobPathname: _privatePath, thumbnailPathname: _privateThumbnail, ...revision }) => revision
  )
  const kind = readArtifactKind(artifact.kind)
  // A slide deck lists its slides (index + title, never the HTML) so a caller can
  // anchor a comment to one with add_comment's slideIndex. Split from the current
  // revision at request time, exactly as the viewer splits it.
  const slides = kind === "SLIDE_DECK" ? await listArtifactSlides(artifact.currentRevision?.blobPathname ?? null) : undefined
  const slideLine = slides ? `\nSlides: ${slides.length}${slides.map((slide) => `\n  ${slide.index}: ${slide.title ?? "(untitled)"}`).join("")}` : ""
  const url = (await artifactUrlResolver(artifact.workspaceId))(artifact.id)
  const text = [`# ${artifact.title}`, `ID: ${artifact.id}`, ...(url ? [`URL: ${url}`] : []), `Type: ${artifact.sourceType}`, `Kind: ${kind}`, `Status: ${artifact.status}`, `Current revision: ${artifact.currentRevision?.revisionNumber ?? "None"}`, `Linked solutions: ${solutions.map((solution) => `${solution.title} (${solution.id})`).join(", ") || "None"}`].join("\n")
  return ok(`${text}\nLinked decisions: ${decisions.map((decision) => `${decision.title} (${decision.id})`).join(", ") || "None"}\nLinked experiments: ${experiments.map((experiment) => `${experiment.title} (${experiment.id})`).join(", ") || "None"}${slideLine}`, { ...artifact, kind, url, ...(slides ? { slides } : {}), currentRevision: artifact.currentRevision ? { ...artifact.currentRevision, blobPathname: undefined, thumbnailPathname: undefined } : null, revisions: safeRevisions, solutions, decisions, experiments, links: undefined })
}

export async function prepareArtifactUploadTool(input: { workspaceId: string; filename: string; fileSize: number }) {
  const workspace = await getPrisma().workspace.findUnique({ where: { id: input.workspaceId }, select: { id: true } })
  if (!workspace) return fail(`No workspace found with id "${input.workspaceId}".`)
  try {
    const prepared = await prepareArtifactUpload(input)
    return ok(["**Private Artifact HTML upload prepared**", `Upload ID: ${prepared.uploadId}`, `Pathname: ${prepared.pathname}`, `Expires: ${new Date(prepared.expiresAt).toISOString()}`,
      "upload" in prepared
        ? `Upload the file from disk (do NOT paste its contents into a tool call). ${S3_UPLOAD_INSTRUCTIONS}`
        : "Upload the file from disk (do NOT paste its contents into a tool call) with @vercel/blob/client put(pathname, file, { access: \"private\", token: clientToken, contentType: \"text/html\" }),",
      "then call create_artifact or update_artifact with uploadReceipt set to the returned receipt and no html."].join("\n"), prepared)
  } catch (error) { return fail(error instanceof Error ? error.message : "Could not prepare artifact upload.") }
}

/**
 * v0 reads and writes go through the INVOKING PERSON'S connected v0 credential (lib/v0-artifacts.ts). An agent identity
 * (a cloud run of a named agent, or a personal agent key) is not that person acting, so it must never borrow the credential;
 * this mirrors the 403 the connector gateway gives agent keys (app/api/integrations/mcp/[slug]/route.ts).
 */
const V0_REFUSED_FOR_AGENTS = "v0 artifacts use a person's connected v0 account, so an agent cannot create or refresh them. Ask a person to do this from Compass."

export async function createArtifact(input: { workspaceId: string; title: string; description?: string; sourceType: "HTML_UPLOAD" | "EXTERNAL_LINK" | "V0_CHAT"; kind?: string; html?: string; uploadReceipt?: string; filename?: string; url?: string }) {
  try {
    if (input.sourceType === "V0_CHAT") {
      if (isAgentIdentityActor(getMcpActor())) return fail(V0_REFUSED_FOR_AGENTS)
      if (input.html !== undefined || input.uploadReceipt !== undefined || input.filename !== undefined || input.url === undefined) return fail("V0_CHAT requires url (a https://v0.app/chat/<id> link) and does not accept html, uploadReceipt or filename.")
      // The title is optional for a v0 chat (it defaults to the chat name), but a supplied one must be valid.
      if (input.title.trim()) validateArtifactTitle(input.title)
      const artifact = await createV0Artifact({ workspaceId: input.workspaceId, title: input.title, description: input.description, url: input.url, userId: getMcpActor().userId, source: "MCP" })
      return ok(`Artifact created from v0 chat.\nID: ${artifact.id}`, { id: artifact.id, title: artifact.title, sourceType: "V0_CHAT" })
    }
    validateArtifactTitle(input.title)
    const kind = parseArtifactKind(input.kind) ?? "DOCUMENT"
    assertKindAllowedForSource(kind, input.sourceType)
    if (input.sourceType === "HTML_UPLOAD") {
      if (input.url !== undefined) return fail("HTML_UPLOAD does not accept url.")
      if ((input.html === undefined) === (input.uploadReceipt === undefined)) return fail("HTML_UPLOAD requires exactly one of html or uploadReceipt.")
      if (input.uploadReceipt !== undefined && input.filename !== undefined) return fail("filename is fixed by prepare_artifact_upload; omit it when passing uploadReceipt.")
    }
    if (input.sourceType === "EXTERNAL_LINK" && (input.html !== undefined || input.uploadReceipt !== undefined || input.filename !== undefined || input.url === undefined)) {
      return fail("EXTERNAL_LINK requires url and does not accept html, uploadReceipt or filename.")
    }
    const staged = input.sourceType === "HTML_UPLOAD" && input.uploadReceipt !== undefined ? await loadStagedArtifactUpload(input.uploadReceipt, input.workspaceId, getArtifactStorage()) : null
    await staged?.claim()
    const artifact = input.sourceType === "HTML_UPLOAD"
      ? await createHtmlArtifact({ workspaceId: input.workspaceId, title: input.title, description: input.description, filename: staged?.filename ?? input.filename ?? "prototype.html", mimeType: "text/html", bytes: staged?.bytes ?? new TextEncoder().encode(input.html ?? ""), kind, source: "MCP" }, getArtifactStorage())
      : await createExternalArtifact({ workspaceId: input.workspaceId, title: input.title, description: input.description, url: input.url ?? "", source: "MCP" })
    await staged?.discard()
    if (input.sourceType === "EXTERNAL_LINK" && artifact.currentRevisionId) {
      scheduleArtifactThumbnailCapture({ artifactId: artifact.id, workspaceId: input.workspaceId, revisionId: artifact.currentRevisionId })
    }
    const url = (await artifactUrlResolver(input.workspaceId))(artifact.id)
    return ok(withUrlLine(`Artifact created.\nID: ${artifact.id}`, url), { id: artifact.id, title: artifact.title, sourceType: input.sourceType, kind, url })
  } catch (error) { return fail(error instanceof Error ? error.message : "Could not create artifact") }
}

export async function updateArtifact(input: { artifactId: string; workspaceId: string; title?: string; description?: string | null; kind?: string; html?: string; uploadReceipt?: string; filename?: string; url?: string }) {
  try {
    const kind = parseArtifactKind(input.kind)
    if ([input.html, input.uploadReceipt, input.url].filter((value) => value !== undefined).length > 1) return fail("Provide only one of html, uploadReceipt or url.")
    if (input.uploadReceipt !== undefined && input.filename !== undefined) return fail("filename is fixed by prepare_artifact_upload; omit it when passing uploadReceipt.")
    if (input.title !== undefined) validateArtifactTitle(input.title)
    const prisma = getPrisma()
    const existing = await prisma.artifact.findFirst({ where: { id: input.artifactId, workspaceId: input.workspaceId }, select: { id: true, sourceType: true } })
    if (!existing) return fail(`Artifact "${input.artifactId}" not found.`)
    if (existing.sourceType === "HTML_UPLOAD" && input.url !== undefined) return fail("HTML_UPLOAD artifacts accept html revisions, not url.")
    if (existing.sourceType === "V0_CHAT" && (input.html !== undefined || input.uploadReceipt !== undefined || input.url !== undefined || input.filename !== undefined)) return fail("V0_CHAT artifacts get new revisions from v0 only; use refresh_artifact_from_v0.")
    if (existing.sourceType === "EXTERNAL_LINK" && (input.html !== undefined || input.uploadReceipt !== undefined || input.filename !== undefined)) return fail("EXTERNAL_LINK artifacts accept url revisions, not html, uploadReceipt or filename.")
    if (input.filename !== undefined && input.html === undefined) return fail("filename requires html.")
    if (kind !== undefined) assertKindAllowedForSource(kind, existing.sourceType)
    const staged = input.uploadReceipt !== undefined ? await loadStagedArtifactUpload(input.uploadReceipt, input.workspaceId, getArtifactStorage()) : null
    const htmlBytes = staged?.bytes ?? (input.html !== undefined ? new TextEncoder().encode(input.html) : undefined)
    const htmlFilename = staged?.filename ?? input.filename ?? "prototype.html"
    if (htmlBytes !== undefined) {
      const validation = validateHtmlUpload({ filename: htmlFilename, mimeType: "text/html", bytes: htmlBytes })
      if (!validation.ok) return fail(validation.error)
    }
    if (input.url !== undefined) validateExternalUrl(input.url)
    let revisionId: string | undefined
    if (htmlBytes !== undefined) {
      await staged?.claim()
      revisionId = (await replaceHtmlArtifactRevision({ artifactId: input.artifactId, workspaceId: input.workspaceId, filename: htmlFilename, mimeType: "text/html", bytes: htmlBytes, title: input.title, description: input.description, kind, source: "MCP" }, getArtifactStorage())).id
      await staged?.discard()
    }
    else if (input.url !== undefined) {
      revisionId = (await replaceExternalArtifactRevision({ artifactId: input.artifactId, workspaceId: input.workspaceId, url: input.url, title: input.title, description: input.description, source: "MCP" })).id
      scheduleArtifactThumbnailCapture({ artifactId: input.artifactId, workspaceId: input.workspaceId, revisionId })
    }
    else if (input.title !== undefined || input.description !== undefined || kind !== undefined) await updateArtifactMetadata({ artifactId: input.artifactId, workspaceId: input.workspaceId, title: input.title, description: input.description, kind })
    const url = (await artifactUrlResolver(input.workspaceId))(input.artifactId)
    return ok(withUrlLine(`Artifact updated.\nID: ${input.artifactId}`, url), { id: input.artifactId, revisionId, url })
  } catch (error) { return fail(error instanceof Error ? error.message : "Could not update artifact") }
}

export async function refreshArtifactFromV0({ artifactId, workspaceId }: { artifactId: string; workspaceId: string }) {
  try {
    if (isAgentIdentityActor(getMcpActor())) return fail(V0_REFUSED_FOR_AGENTS)
    const result = await refreshV0Artifact({ artifactId, workspaceId, userId: getMcpActor().userId, source: "MCP" })
    return result.changed
      ? ok(`New v0 version captured as revision ${result.revisionNumber}.\nID: ${artifactId}`, { id: artifactId, changed: true, revisionId: result.revisionId, revisionNumber: result.revisionNumber, v0VersionId: result.versionId })
      : ok(`Already up to date with v0 (revision ${result.revisionNumber ?? "none"}).\nID: ${artifactId}`, { id: artifactId, changed: false, revisionNumber: result.revisionNumber, v0VersionId: result.versionId })
  } catch (error) { return fail(error instanceof Error ? error.message : "Could not refresh artifact from v0") }
}

/**
 * Render an EXTERNAL_LINK artifact's target in a sandboxed headless browser and
 * store the PNG as that revision's thumbnail.
 *
 * WHY THERE IS NO `url` PARAMETER — the URL is read from the revision, never taken
 * from the caller. Accepting one would hand every MCP client a
 * render-any-URL-from-our-infrastructure primitive, which is a capability they do
 * not have today and which this change was not authorized to grant. The agent can
 * already screenshot anything it likes via Bash inside its own sandbox; what it
 * could not do is make the result durable. That gap is the whole job here, and it
 * is closed without widening anyone's reach.
 *
 * HTML_UPLOAD artifacts are captured from their stored bytes, not from a URL:
 * the revision's blob is read here and handed to the browser in captureScreenshot's
 * HTML mode, which wraps it in the preview CSP and aborts every network request.
 * No URL serving the uploaded HTML is minted to make this work, and the bypass
 * secret is never involved.
 */
export async function captureArtifactScreenshot(input: {
  artifactId: string
  workspaceId: string
  revisionId?: string
  fullPage?: boolean
  viewport?: { width: number; height: number }
}) {
  try {
    const { artifactId, isHtml, capture, saved } = await captureAndStoreArtifactThumbnail(input)

    return ok(
      `Screenshot captured for revision ${saved.revisionNumber}.\n` +
        (isHtml
          ? "Rendered: the uploaded HTML (network access disabled)"
          : `Rendered: ${capture.finalUrl} (HTTP ${capture.httpStatus})`) +
        `\nID: ${artifactId}`,
      {
        artifactId,
        revisionId: saved.id,
        revisionNumber: saved.revisionNumber,
        byteSize: saved.thumbnailByteSize,
        width: saved.thumbnailWidth,
        height: saved.thumbnailHeight,
        capturedAt: saved.thumbnailCapturedAt,
        sourceUrl: saved.thumbnailSourceUrl,
        httpStatus: isHtml ? null : capture.httpStatus,
        title: capture.title,
        timings: capture.timings,
      }
    )
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Could not capture artifact screenshot")
  }
}

/**
 * Export an Artifact revision to PDF via the shared sandboxed headless-browser
 * pipeline, rasterize the actual rendered PDF pages back to PNGs via pdfjs-dist,
 * and return labelled page images plus QA diagnostics so an agent can verify
 * page breaks, text legibility, blank pages, and overflow.
 */
export async function exportArtifactPdfTool(input: {
  artifactId: string
  workspaceId: string
  revisionId?: string
  format?: PdfFormat
  landscape?: boolean
  media?: PdfMediaMode
  margin?: PdfMarginPreset
  pages?: string
}) {
  try {
    const exported = await exportArtifactPdf({
      artifactId: input.artifactId,
      workspaceId: input.workspaceId,
      revisionId: input.revisionId,
      format: input.format,
      landscape: input.landscape,
      media: input.media,
      margin: input.margin,
      pages: input.pages,
      includePreviews: true,
    })

    const { capture } = exported
    const query = new URLSearchParams()
    if (input.revisionId) query.set("revisionId", input.revisionId)
    if (input.format) query.set("format", input.format)
    if (input.landscape !== undefined) query.set("orientation", input.landscape ? "landscape" : "portrait")
    if (input.media) query.set("media", input.media)
    if (input.margin) query.set("margin", input.margin)
    const qs = query.toString()
    const downloadPath = `/api/artifacts/${encodeURIComponent(exported.artifactId)}/pdf${qs ? `?${qs}` : ""}`
    const downloadUrl = optionalCompassUrl(() => new URL(downloadPath, trustedCompassBaseUrl()).toString())
    const artifactUrl = (await artifactUrlResolver(input.workspaceId))(exported.artifactId)

    const qaNotes: string[] = []
    if (capture.overflowWarnings.length > 0) {
      qaNotes.push(
        `Overflow warnings (${capture.overflowWarnings.length}): ` +
          capture.overflowWarnings
            .map((w) =>
              `${w.scope}: horizontal +${w.overflowPx}px` +
              (w.verticalOverflowPx ? `, vertical +${w.verticalOverflowPx}px` : ""),
            )
            .join("; "),
      )
    }
    if (capture.blankPageNumbers.length > 0) {
      qaNotes.push(`Likely blank page(s): ${capture.blankPageNumbers.join(", ")}`)
    }
    if (capture.emptyTextPageNumbers.length > 0) {
      qaNotes.push(`Page(s) with no extracted text: ${capture.emptyTextPageNumbers.join(", ")}`)
    }
    if (capture.hasMorePages) {
      const nextStart = (capture.renderedPreviewPages[capture.renderedPreviewPages.length - 1] ?? 0) + 1
      qaNotes.push(
        `Showing ${capture.renderedPreviewPages.length} of ${capture.pageCount} pages. Call again with pages="${nextStart}-${Math.min(capture.pageCount, nextStart + 5)}" to inspect remaining pages.`,
      )
    }

    const lines = [
      `Exported "${exported.artifactTitle}" (revision ${exported.revisionNumber}, ${exported.kind}) to PDF: ${capture.pageCount} page${capture.pageCount === 1 ? "" : "s"}, ${capture.pdf.byteLength} bytes.`,
      exported.isHtml
        ? "Rendered: the uploaded HTML (network access disabled)"
        : `Rendered: ${exported.sourceUrl ?? capture.finalUrl} (HTTP ${capture.httpStatus})`,
      ...(downloadUrl ? [`Download URL: ${downloadUrl}`] : [`Download path: ${downloadPath}`]),
      ...(artifactUrl ? [`URL: ${artifactUrl}`] : []),
      ...qaNotes,
      `ID: ${exported.artifactId}`,
    ]

    const pageByNumber = new Map(capture.pages.map((page) => [page.pageNumber, page]))
    const previewImages = capture.previews.map((preview) => {
      const diag = pageByNumber.get(preview.pageNumber)
      const dims = diag ? `${diag.widthPt}×${diag.heightPt}pt` : `${preview.width}×${preview.height}px`
      const words = diag ? `${diag.wordCount} words` : "no text metrics"
      const blankTag = diag?.likelyBlank ? " [LIKELY BLANK]" : ""
      return {
        label: `PDF Page ${preview.pageNumber} of ${capture.pageCount} (${dims}, ${words})${blankTag}`,
        data: preview.png,
        mimeType: "image/png",
      }
    })

    const data = {
      artifactId: exported.artifactId,
      revisionId: exported.revisionId,
      revisionNumber: exported.revisionNumber,
      kind: exported.kind,
      filename: exported.filename,
      pageCount: capture.pageCount,
      byteSize: capture.pdf.byteLength,
      pages: capture.pages,
      renderedPreviewPages: capture.renderedPreviewPages,
      hasMorePages: capture.hasMorePages,
      overflowWarnings: capture.overflowWarnings,
      blankPageNumbers: capture.blankPageNumbers,
      emptyTextPageNumbers: capture.emptyTextPageNumbers,
      downloadUrl,
      downloadPath,
      artifactUrl,
      sourceUrl: exported.sourceUrl,
      httpStatus: exported.isHtml ? null : capture.httpStatus,
      title: capture.title,
      timings: capture.timings,
    }

    return previewImages.length > 0
      ? okWithImages(lines.join("\n"), previewImages, data)
      : ok(lines.join("\n"), data)
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Could not export artifact to PDF")
  }
}

export async function linkArtifact({ artifactId, solutionId, workspaceId }: { artifactId: string; solutionId: string; workspaceId: string }) {
  try { const link = await linkArtifactToSolution({ artifactId, solutionId, workspaceId, source: "MCP" }); return ok(`Artifact linked to Solution.\nID: ${artifactId}`, { id: artifactId, linkId: link.id, created: link.created }) }
  catch (error) { return fail(error instanceof Error ? error.message : "Could not link artifact") }
}

export async function unlinkArtifact({ artifactId, solutionId, workspaceId }: { artifactId: string; solutionId: string; workspaceId: string }) {
  try { const result = await unlinkArtifactFromSolution({ artifactId, solutionId, workspaceId }); return ok(`Artifact unlinked from Solution.\nID: ${artifactId}`, { id: artifactId, ...result }) }
  catch (error) { return fail(error instanceof Error ? error.message : "Could not unlink artifact") }
}

export async function archiveArtifact({ artifactId, workspaceId }: { artifactId: string; workspaceId: string }) {
  try { await archiveArtifactCore({ artifactId, workspaceId }); return ok(`Artifact archived.\nID: ${artifactId}`, { id: artifactId, status: "ARCHIVED" }) }
  catch (error) { return fail(error instanceof Error ? error.message : "Could not archive artifact") }
}

export async function linkArtifactDecision(input: { workspaceId: string; artifactId: string; requestId: string }) {
  try {
    const link = await linkArtifactToDecision({ ...input, createdById: isAgentIdentityActor(getMcpActor()) ? null : getMcpActor().userId, source: "MCP" })
    return ok(`Artifact linked to Decision as live supporting material.\nID: ${input.artifactId}`, { ...input, linkId: link.id, created: link.created })
  } catch (error) { return fail(error instanceof Error ? error.message : "Could not link artifact") }
}

export async function unlinkArtifactDecision(input: { workspaceId: string; artifactId: string; requestId: string }) {
  try {
    const result = await unlinkArtifactFromDecision(input)
    return ok(`Artifact unlinked from Decision.\nID: ${input.artifactId}`, { ...input, ...result })
  } catch (error) { return fail(error instanceof Error ? error.message : "Could not unlink artifact") }
}

export async function linkArtifactExperiment(input: { workspaceId: string; artifactId: string; experimentId: string }) {
  try {
    const link = await linkArtifactToExperiment({ ...input, createdById: isAgentIdentityActor(getMcpActor()) ? null : getMcpActor().userId, source: "MCP" })
    return ok(`Artifact linked to Experiment.\nID: ${input.artifactId}`, { ...input, linkId: link.id, created: link.created })
  } catch (error) { return fail(error instanceof Error ? error.message : "Could not link artifact") }
}

export async function unlinkArtifactExperiment(input: { workspaceId: string; artifactId: string; experimentId: string }) {
  try {
    const result = await unlinkArtifactFromExperiment(input)
    return ok(`Artifact unlinked from Experiment.\nID: ${input.artifactId}`, { ...input, ...result })
  } catch (error) { return fail(error instanceof Error ? error.message : "Could not unlink artifact") }
}
