/**
 * Sandboxed PDF export and visual-QA rasterization, sibling to lib/capture-screenshot.ts.
 *
 * Uses the existing golden sandbox snapshot (Playwright + headless Chromium) with
 * zero golden-snapshot changes and zero DB migrations:
 *
 *  - HTML_UPLOAD (DOCUMENT): renders stored HTML offline under ARTIFACT_CSP with
 *    all network requests aborted, then calls Chromium's `page.pdf()`.
 *  - HTML_UPLOAD (SLIDE_DECK): renders each parsed slide in isolation at its
 *    detected canvas size (16:9 fallback) so every slide becomes one landscape
 *    PDF page, then merges the per-slide PDFs on the host with `pdf-lib`.
 *  - EXTERNAL_LINK: renders the stored URL with the exact same same-origin
 *    Vercel protection-bypass rules as lib/capture-screenshot.ts.
 *  - Agent visual QA (`includePreviews: true`): pushes `pdfjs-dist`'s browser
 *    bundle (`pdf.min.mjs` + `pdf.worker.min.mjs`) and the *actual* final PDF
 *    bytes into the same still-open sandbox, extracts per-page metrics for all
 *    pages, and rasterizes the requested page slice back to PNGs via Chromium's
 *    `<canvas>` so multimodal agents verify the true downloadable PDF.
 */

import { readFileSync } from "node:fs"
import path from "node:path"
import { PDFDocument } from "pdf-lib"
import { bootSandboxFromSnapshot, CHROMIUM_LAUNCH_ARGS } from "@/lib/agent-sandbox"
import { getGoldenSnapshotId } from "@/lib/agent-runtime-config"
import { buildSandboxedHtml } from "@/lib/artifact-preview-html"
import { resolveProtectionBypassSecret } from "@/lib/capture-screenshot"
import { MAX_SLIDES } from "@/lib/deck-contract"
import { MAX_CANVAS_ASPECT, MIN_CANVAS_HEIGHT, MIN_CANVAS_WIDTH } from "@/lib/slide-fit"
import { isAutoBypassConfigured, leaseProtectionBypass, type BypassLease } from "@/lib/vercel-protection-bypass"

export const PDF_FORMATS = ["Letter", "A4", "Legal", "Tabloid"] as const
export type PdfFormat = (typeof PDF_FORMATS)[number]

export const PDF_MEDIA_MODES = ["screen", "print"] as const
export type PdfMediaMode = (typeof PDF_MEDIA_MODES)[number]

export const PDF_MARGIN_PRESETS = ["default", "compact", "none"] as const
export type PdfMarginPreset = (typeof PDF_MARGIN_PRESETS)[number]

export const DEFAULT_PDF_FORMAT: PdfFormat = "Letter"
export const DEFAULT_PDF_MEDIA: PdfMediaMode = "screen"
export const DEFAULT_PDF_PREVIEW_PAGES = "1-6"
export const MAX_PDF_PREVIEW_PAGES = 12

const CAPTURE_SANDBOX_TIMEOUT_MS = 2 * 60_000
const DEFAULT_PAGE_TIMEOUT_MS = 30_000
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const
const DEFAULT_SLIDE_CANVAS = { width: 1280, height: 720 } as const
const LEASED_KEY_RETRY_DELAYS_MS = [2_000, 5_000]

const RENDER_SCRIPT_PATH = "render-pdf.mjs"
const INSPECT_SCRIPT_PATH = "inspect-pdf.mjs"
const CAPTURE_HTML_PATH = "capture.html"
const RENDER_OUTPUT_PREFIX = "pdf-out-"
const FINAL_PDF_PATH = "final.pdf"
const PREVIEW_OUTPUT_PREFIX = "preview-page-"
const PDFJS_LIB_PATH = "pdf.min.mjs"
const PDFJS_WORKER_PATH = "pdf.worker.min.mjs"

const RENDER_RESULT_MARKER = "__PDF_RENDER_RESULT__"
const INSPECT_RESULT_MARKER = "__PDF_INSPECT_RESULT__"

export type PdfOverflowWarning = {
  scope: string
  scrollWidth: number
  clientWidth: number
  overflowPx: number
  scrollHeight?: number
  clientHeight?: number
  verticalOverflowPx?: number
}

export type PdfPageDiagnostics = {
  pageNumber: number
  widthPt: number
  heightPt: number
  widthIn: number
  heightIn: number
  charCount: number
  wordCount: number
  textSample: string
  hasText: boolean
  /** Pixel-verified blank check for rasterized preview pages; null for pages not rasterized in this call. */
  likelyBlank: boolean | null
}

export type PdfPagePreview = {
  pageNumber: number
  png: Buffer
  width: number
  height: number
}

export type CapturePdfTarget =
  | {
      mode: "html"
      html: string
      slides?: never
      url?: never
      protectionBypassSecret?: never
      autoProtectionBypass?: never
    }
  | {
      mode: "slides"
      slides: ReadonlyArray<{ index: number; title: string | null; html: string }>
      html?: never
      url?: never
      protectionBypassSecret?: never
      autoProtectionBypass?: never
    }
  | {
      mode: "url"
      url: string
      html?: never
      slides?: never
      protectionBypassSecret?: string
      autoProtectionBypass?: boolean
    }

export type CapturePdfOptions = CapturePdfTarget & {
  format?: PdfFormat
  landscape?: boolean
  media?: PdfMediaMode
  margin?: PdfMarginPreset
  /** When true, rasterize requested PDF pages via pdfjs-dist inside the sandbox and collect full QA diagnostics. */
  includePreviews?: boolean
  /** 1-based page selection for preview PNGs (e.g. "1-6", "2,4-5"). Ignored unless includePreviews is true. */
  pages?: string
  timeoutMs?: number
}

export type CapturePdfResult = {
  pdf: Buffer
  pageCount: number
  pages: PdfPageDiagnostics[]
  previews: PdfPagePreview[]
  renderedPreviewPages: number[]
  hasMorePages: boolean
  overflowWarnings: PdfOverflowWarning[]
  blankPageNumbers: number[]
  emptyTextPageNumbers: number[]
  finalUrl: string
  httpStatus: number
  title: string
  timings: { bootMs: number; renderMs: number; mergeMs: number; inspectMs: number; totalMs: number }
}

export class PdfCaptureError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = "PdfCaptureError"
  }
}

export { resolveProtectionBypassSecret }

/**
 * Parse a 1-based page specification like "1-6", "3", "1,3,5-7", or "all" into
 * sorted, deduplicated 1-based page numbers within [1, pageCount].
 */
export function parsePageSelection(
  spec: string | undefined,
  pageCount: number,
  maxPages = MAX_PDF_PREVIEW_PAGES,
): number[] {
  if (!Number.isInteger(pageCount) || pageCount < 0) {
    throw new PdfCaptureError("Invalid PDF page count.")
  }
  if (pageCount === 0) return []
  const raw = (spec ?? DEFAULT_PDF_PREVIEW_PAGES).trim()
  if (!raw) {
    return parsePageSelection(DEFAULT_PDF_PREVIEW_PAGES, pageCount, maxPages)
  }
  if (raw.toLowerCase() === "all") {
    const count = Math.min(pageCount, maxPages)
    return Array.from({ length: count }, (_, i) => i + 1)
  }

  const chosen = new Set<number>()
  let requestedAnyBeyond = false
  for (const part of raw.split(",")) {
    const token = part.trim()
    if (!token) throw new PdfCaptureError(`Invalid pages specification "${raw}". Use e.g. "1-6" or "1,3,5".`)
    const range = /^(\d+)(?:-(\d+))?$/.exec(token)
    if (!range) {
      throw new PdfCaptureError(`Invalid page token "${token}". Expected a page number or range like "1-6".`)
    }
    const start = Number(range[1])
    const end = range[2] ? Number(range[2]) : start
    if (start < 1 || end < 1) {
      throw new PdfCaptureError("Page numbers must be 1 or greater.")
    }
    if (end < start) {
      throw new PdfCaptureError(`Invalid page range "${token}": start page is after end page.`)
    }
    if (start > pageCount) {
      requestedAnyBeyond = true
      continue
    }
    const clampedEnd = Math.min(end, pageCount)
    for (let p = start; p <= clampedEnd; p++) {
      chosen.add(p)
      if (chosen.size > maxPages) {
        throw new PdfCaptureError(`At most ${maxPages} preview pages can be requested per call. Narrow the \`pages\` range (e.g. "1-6").`)
      }
    }
  }

  if (chosen.size === 0 && requestedAnyBeyond) {
    throw new PdfCaptureError(`Requested pages "${raw}" exceed the PDF's ${pageCount} page${pageCount === 1 ? "" : "s"}.`)
  }
  return [...chosen].sort((a, b) => a - b)
}

function assertValidPdfBuffer(buf: Buffer, label: string): void {
  if (buf.length < 5 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new PdfCaptureError(`Browser output is not a valid PDF (${label}).`)
  }
}

/** Merge one or more PDF buffers on the host using pdf-lib, preserving exact page order and dimensions. */
export async function mergePdfBuffers(buffers: readonly Buffer[]): Promise<Buffer> {
  if (buffers.length === 0) {
    throw new PdfCaptureError("Cannot merge an empty list of PDF pages.")
  }
  for (let i = 0; i < buffers.length; i++) {
    assertValidPdfBuffer(buffers[i], `part ${i + 1}`)
  }
  if (buffers.length === 1) {
    return buffers[0]
  }
  const merged = await PDFDocument.create()
  for (const buf of buffers) {
    const src = await PDFDocument.load(buf)
    const copied = await merged.copyPages(src, src.getPageIndices())
    for (const page of copied) merged.addPage(page)
  }
  return Buffer.from(await merged.save())
}

/** Extract structural page count & dimensions on the host via pdf-lib (used when preview rasterization is skipped). */
export async function inspectPdfStructureOnHost(pdf: Buffer): Promise<{
  pageCount: number
  pages: PdfPageDiagnostics[]
}> {
  assertValidPdfBuffer(pdf, "final PDF")
  const doc = await PDFDocument.load(pdf)
  const rawPages = doc.getPages()
  const pages: PdfPageDiagnostics[] = rawPages.map((page, index) => {
    const { width, height } = page.getSize()
    const widthPt = Math.round(width * 100) / 100
    const heightPt = Math.round(height * 100) / 100
    return {
      pageNumber: index + 1,
      widthPt,
      heightPt,
      widthIn: Math.round((width / 72) * 100) / 100,
      heightIn: Math.round((height / 72) * 100) / 100,
      charCount: 0,
      wordCount: 0,
      textSample: "",
      hasText: false,
      likelyBlank: null,
    }
  })
  return { pageCount: rawPages.length, pages }
}

let cachedPdfJsBundle: { pdfMjs: Buffer; workerMjs: Buffer } | null = null

/**
 * Load pdfjs-dist's browser ESM bundle and worker from node_modules so they can
 * be pushed into the sandbox at runtime (zero golden-snapshot rebuild).
 *
 * Resolved directly from `process.cwd()` (matching `lib/agent-run-sandbox.ts`
 * and `next.config.ts` `outputFileTracingIncludes`) rather than
 * `createRequire(import.meta.url).resolve(...)`: Next.js 16 Turbopack rewrites
 * `resolve()` to a numeric module ID, which `readFileSync()` interprets as a
 * Unix file descriptor and rejects with `EBADF: bad file descriptor, fstat`.
 */
export function loadPdfJsBundle(): { pdfMjs: Buffer; workerMjs: Buffer } {
  if (cachedPdfJsBundle) return cachedPdfJsBundle
  const assetPath = (subpath: string): string =>
    path.join(/*turbopackIgnore: true*/ process.cwd(), "node_modules", "pdfjs-dist", "build", subpath)
  try {
    const pdfMjs = readFileSync(assetPath("pdf.min.mjs"))
    const workerMjs = readFileSync(assetPath("pdf.worker.min.mjs"))
    cachedPdfJsBundle = { pdfMjs, workerMjs }
    return cachedPdfJsBundle
  } catch (error) {
    throw new PdfCaptureError(
      `Could not load pdfjs-dist browser assets for PDF inspection: ${describe(error)}`,
      error,
    )
  }
}

function resolveMargin(preset: PdfMarginPreset | undefined): { top: string; right: string; bottom: string; left: string } {
  switch (preset) {
    case "none":
      return { top: "0in", right: "0in", bottom: "0in", left: "0in" }
    case "compact":
      return { top: "0.25in", right: "0.25in", bottom: "0.25in", left: "0.25in" }
    case "default":
    case undefined:
      return { top: "0.5in", right: "0.5in", bottom: "0.5in", left: "0.5in" }
  }
}

type ResolvedPdfTarget =
  | { mode: "html"; html: string; label: string }
  | { mode: "slides"; slides: Array<{ index: number; title: string | null; html: string }>; label: string }
  | { mode: "url"; url: URL; label: string }

function resolveTarget(options: CapturePdfOptions): ResolvedPdfTarget {
  if (options.mode === "html") {
    if (options.protectionBypassSecret) {
      throw new PdfCaptureError("A protection-bypass secret cannot be used when exporting HTML.")
    }
    if (typeof options.html !== "string" || !options.html.trim()) {
      throw new PdfCaptureError("Cannot export an empty HTML document to PDF.")
    }
    return { mode: "html", html: buildSandboxedHtml(options.html), label: "the uploaded HTML" }
  }

  if (options.mode === "slides") {
    if (options.protectionBypassSecret) {
      throw new PdfCaptureError("A protection-bypass secret cannot be used when exporting a slide deck.")
    }
    if (!Array.isArray(options.slides) || options.slides.length === 0) {
      throw new PdfCaptureError("Slide deck has no slides to export.")
    }
    if (options.slides.length > MAX_SLIDES) {
      throw new PdfCaptureError(`Slide deck exceeds the ${MAX_SLIDES}-slide export limit.`)
    }
    const slides = options.slides.map((slide, idx) => {
      if (typeof slide.html !== "string" || !slide.html.trim()) {
        throw new PdfCaptureError(`Slide ${idx + 1} has empty HTML and cannot be exported.`)
      }
      return { index: slide.index, title: slide.title, html: buildSandboxedHtml(slide.html) }
    })
    return { mode: "slides", slides, label: `slide deck (${slides.length} slides)` }
  }

  if (options.mode === "url") {
    const url = parseCaptureUrl(options.url)
    return { mode: "url", url, label: redactUrl(url) }
  }

  throw new PdfCaptureError("Invalid PDF capture mode.")
}

function parseCaptureUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new PdfCaptureError(`Not a valid absolute URL: ${raw}`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PdfCaptureError(`Only http and https URLs can be exported to PDF, got ${url.protocol}`)
  }
  return url
}

async function maybeLeaseBypass(
  target: ResolvedPdfTarget,
  options: CapturePdfOptions,
): Promise<BypassLease | null> {
  if (target.mode !== "url" || !options.autoProtectionBypass) return null
  if (options.protectionBypassSecret || !isAutoBypassConfigured()) return null
  try {
    return await leaseProtectionBypass(target.url.href)
  } catch (error) {
    console.warn(`[capture-pdf] could not mint a protection-bypass key for ${target.label}: ${describe(error)}`)
    return null
  }
}

export async function capturePdf(options: CapturePdfOptions): Promise<CapturePdfResult> {
  const startedAt = Date.now()
  const target = resolveTarget(options)
  const format = options.format ?? DEFAULT_PDF_FORMAT
  const media = options.media ?? DEFAULT_PDF_MEDIA
  const landscape = options.landscape ?? false
  const margin = resolveMargin(options.margin)

  // Validate `pages` syntax upfront before booting a sandbox.
  if (options.includePreviews && options.pages !== undefined) {
    parsePageSelection(options.pages, Number.MAX_SAFE_INTEGER, MAX_PDF_PREVIEW_PAGES)
  }

  const snapshotId = await getGoldenSnapshotId()
  if (!snapshotId) {
    throw new PdfCaptureError(
      "No golden sandbox snapshot is available, so there is no browser to export PDFs with. " +
        "Build one with POST /api/admin/rebuild-agent-snapshot.",
    )
  }

  const lease = await maybeLeaseBypass(target, options)
  try {
    return await capturePdfInSandbox({
      target,
      options,
      format,
      media,
      landscape,
      margin,
      snapshotId,
      startedAt,
      bypassSecret: lease?.secret ?? options.protectionBypassSecret,
      retryAuthFailures: Boolean(lease),
    })
  } finally {
    await lease?.revoke()
  }
}

async function capturePdfInSandbox(input: {
  target: ResolvedPdfTarget
  options: CapturePdfOptions
  format: PdfFormat
  media: PdfMediaMode
  landscape: boolean
  margin: { top: string; right: string; bottom: string; left: string }
  snapshotId: string
  startedAt: number
  bypassSecret: string | undefined
  retryAuthFailures: boolean
}): Promise<CapturePdfResult> {
  const { target, options, format, media, landscape, margin, snapshotId, startedAt, bypassSecret, retryAuthFailures } = input

  const bootStart = Date.now()
  let sandbox: Awaited<ReturnType<typeof bootSandboxFromSnapshot>>
  try {
    sandbox = await bootSandboxFromSnapshot(snapshotId, {
      timeoutMs: CAPTURE_SANDBOX_TIMEOUT_MS,
      tags: { purpose: "pdf-export" },
    })
  } catch (error) {
    throw new PdfCaptureError(`Could not boot a sandbox from snapshot ${snapshotId}: ${describe(error)}`, error)
  }
  const bootMs = Date.now() - bootStart

  try {
    const renderStart = Date.now()
    const filesToWrite: Array<{ path: string; content: string | Uint8Array }> = [
      { path: RENDER_SCRIPT_PATH, content: RENDER_PDF_SCRIPT },
    ]
    if (target.mode === "html") {
      filesToWrite.push({ path: CAPTURE_HTML_PATH, content: target.html })
    } else if (target.mode === "slides") {
      for (let i = 0; i < target.slides.length; i++) {
        filesToWrite.push({ path: `slide-${i}.html`, content: target.slides[i].html })
      }
    }
    await sandbox.writeFiles(filesToWrite)

    const commandOptions = {
      cmd: "node",
      args: [RENDER_SCRIPT_PATH],
      env: {
        PDF_MODE: target.mode,
        PDF_URL: target.mode === "url" ? target.url.href : "",
        PDF_ORIGIN: target.mode === "url" ? target.url.origin : "",
        PDF_HTML_PATH: target.mode === "html" ? CAPTURE_HTML_PATH : "",
        PDF_SLIDE_COUNT: target.mode === "slides" ? String(target.slides.length) : "0",
        PDF_OUTPUT_PREFIX: RENDER_OUTPUT_PREFIX,
        PDF_FORMAT: format,
        PDF_LANDSCAPE: landscape ? "1" : "",
        PDF_MEDIA: media,
        PDF_MARGIN_JSON: JSON.stringify(margin),
        PDF_VIEWPORT_WIDTH: String(DEFAULT_VIEWPORT.width),
        PDF_VIEWPORT_HEIGHT: String(DEFAULT_VIEWPORT.height),
        PDF_SLIDE_FALLBACK_WIDTH: String(DEFAULT_SLIDE_CANVAS.width),
        PDF_SLIDE_FALLBACK_HEIGHT: String(DEFAULT_SLIDE_CANVAS.height),
        PDF_TIMEOUT_MS: String(options.timeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS),
        PDF_BYPASS_SECRET: target.mode === "url" ? (bypassSecret ?? "") : "",
      },
      detached: true as const,
    }

    let renderOutput = ""
    for (let attempt = 0; ; attempt++) {
      const command = await sandbox.runCommand(commandOptions)
      renderOutput = ""
      for await (const log of command.logs()) renderOutput += log.data
      const result = await command.wait()
      if (result.exitCode === 0) break
      if (retryAuthFailures && attempt < LEASED_KEY_RETRY_DELAYS_MS.length && isAuthRejection(renderOutput)) {
        await new Promise((resolve) => setTimeout(resolve, LEASED_KEY_RETRY_DELAYS_MS[attempt]))
        continue
      }
      throw new PdfCaptureError(`Browser failed to export PDF for ${target.label}: ${summarizeFailure(renderOutput)}`)
    }

    const renderMeta = parseRenderMarker(renderOutput)
    const renderMs = Date.now() - renderStart

    // Read generated PDF(s) from sandbox and merge slide PDFs on the host via pdf-lib.
    const mergeStart = Date.now()
    const partCount = target.mode === "slides" ? target.slides.length : 1
    const partBuffers: Buffer[] = []
    for (let i = 0; i < partCount; i++) {
      const partPath = `${RENDER_OUTPUT_PREFIX}${i}.pdf`
      const buf = await sandbox.readFileToBuffer({ path: partPath })
      if (!buf || buf.length === 0) {
        throw new PdfCaptureError(`Browser reported success but produced no PDF bytes for ${target.label} (part ${i + 1}).`)
      }
      partBuffers.push(buf)
    }
    const finalPdf = await mergePdfBuffers(partBuffers)
    assertValidPdfBuffer(finalPdf, target.label)
    const mergeMs = Date.now() - mergeStart

    const inspectStart = Date.now()
    if (!options.includePreviews) {
      const structure = await inspectPdfStructureOnHost(finalPdf)
      return {
        pdf: finalPdf,
        pageCount: structure.pageCount,
        pages: structure.pages,
        previews: [],
        renderedPreviewPages: [],
        hasMorePages: false,
        overflowWarnings: renderMeta.overflowWarnings,
        blankPageNumbers: [],
        emptyTextPageNumbers: [],
        finalUrl: renderMeta.finalUrl,
        httpStatus: renderMeta.httpStatus,
        title: renderMeta.title,
        timings: { bootMs, renderMs, mergeMs, inspectMs: Date.now() - inspectStart, totalMs: Date.now() - startedAt },
      }
    }

    // Visual QA pass: inspect & rasterize the *actual* final PDF bytes inside the still-open sandbox using pdfjs-dist.
    const structure = await inspectPdfStructureOnHost(finalPdf)
    const selectedPages = parsePageSelection(options.pages, structure.pageCount, MAX_PDF_PREVIEW_PAGES)
    const pdfjs = loadPdfJsBundle()
    const inspectFiles: Array<{ path: string; content: string | Uint8Array }> = [
      { path: INSPECT_SCRIPT_PATH, content: INSPECT_PDF_SCRIPT },
      { path: PDFJS_LIB_PATH, content: pdfjs.pdfMjs },
      { path: PDFJS_WORKER_PATH, content: pdfjs.workerMjs },
    ]
    // Always write the exact host-verified final PDF bytes so slide-merged PDFs and single PDFs take one identical path.
    inspectFiles.push({ path: FINAL_PDF_PATH, content: finalPdf })
    await sandbox.writeFiles(inspectFiles)

    const inspectCmd = await sandbox.runCommand({
      cmd: "node",
      args: [INSPECT_SCRIPT_PATH],
      env: {
        PDF_INSPECT_INPUT: FINAL_PDF_PATH,
        PDF_INSPECT_LIB: PDFJS_LIB_PATH,
        PDF_INSPECT_WORKER: PDFJS_WORKER_PATH,
        PDF_INSPECT_OUTPUT_PREFIX: PREVIEW_OUTPUT_PREFIX,
        PDF_INSPECT_PAGES: selectedPages.join(","),
        PDF_INSPECT_TIMEOUT_MS: String(options.timeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS),
      },
      detached: true as const,
    })
    let inspectOutput = ""
    for await (const log of inspectCmd.logs()) inspectOutput += log.data
    const inspectExit = await inspectCmd.wait()
    if (inspectExit.exitCode !== 0) {
      throw new PdfCaptureError(`PDF visual QA rasterization failed for ${target.label}: ${summarizeFailure(inspectOutput)}`)
    }

    const inspectMeta = parseInspectMarker(inspectOutput)
    const previews: PdfPagePreview[] = []
    for (const pageNum of selectedPages) {
      const png = await sandbox.readFileToBuffer({ path: `${PREVIEW_OUTPUT_PREFIX}${pageNum}.png` })
      if (!png || png.length === 0) {
        throw new PdfCaptureError(`PDF rasterization produced no PNG for page ${pageNum}.`)
      }
      const dims = readPngDimensions(png)
      previews.push({ pageNumber: pageNum, png, width: dims.width, height: dims.height })
    }

    const blankPageNumbers = inspectMeta.pages
      .filter((page) => page.likelyBlank === true)
      .map((page) => page.pageNumber)
    const emptyTextPageNumbers = inspectMeta.pages
      .filter((page) => !page.hasText)
      .map((page) => page.pageNumber)
    const highestRendered = selectedPages.length ? selectedPages[selectedPages.length - 1] : 0

    return {
      pdf: finalPdf,
      pageCount: inspectMeta.pageCount,
      pages: inspectMeta.pages,
      previews,
      renderedPreviewPages: selectedPages,
      hasMorePages: highestRendered < inspectMeta.pageCount,
      overflowWarnings: renderMeta.overflowWarnings,
      blankPageNumbers,
      emptyTextPageNumbers,
      finalUrl: renderMeta.finalUrl,
      httpStatus: renderMeta.httpStatus,
      title: renderMeta.title,
      timings: { bootMs, renderMs, mergeMs, inspectMs: Date.now() - inspectStart, totalMs: Date.now() - startedAt },
    }
  } finally {
    try {
      await sandbox.stop()
    } catch {
      // Best-effort cleanup; the sandbox timeout is the backstop.
    }
  }
}

function readPngDimensions(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || png.toString("ascii", 12, 16) !== "IHDR") {
    throw new PdfCaptureError("Rasterized preview is not a valid PNG (no IHDR header).")
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

function parseRenderMarker(output: string): {
  finalUrl: string
  httpStatus: number
  title: string
  overflowWarnings: PdfOverflowWarning[]
} {
  const line = output
    .split("\n")
    .reverse()
    .find((entry) => entry.includes(RENDER_RESULT_MARKER))
  if (!line) {
    throw new PdfCaptureError(`Browser did not report a PDF render result: ${summarizeFailure(output)}`)
  }
  try {
    const parsed = JSON.parse(line.slice(line.indexOf(RENDER_RESULT_MARKER) + RENDER_RESULT_MARKER.length)) as {
      finalUrl?: unknown
      httpStatus?: unknown
      title?: unknown
      overflowWarnings?: unknown
    }
    const overflowWarnings = Array.isArray(parsed.overflowWarnings)
      ? (parsed.overflowWarnings as PdfOverflowWarning[])
      : []
    return {
      finalUrl: String(parsed.finalUrl ?? ""),
      httpStatus: Number(parsed.httpStatus ?? 0),
      title: String(parsed.title ?? ""),
      overflowWarnings,
    }
  } catch (error) {
    throw new PdfCaptureError(`Could not parse PDF render result: ${describe(error)}`, error)
  }
}

function parseInspectMarker(output: string): {
  pageCount: number
  pages: PdfPageDiagnostics[]
} {
  const line = output
    .split("\n")
    .reverse()
    .find((entry) => entry.includes(INSPECT_RESULT_MARKER))
  if (!line) {
    throw new PdfCaptureError(`PDF inspector did not report a result: ${summarizeFailure(output)}`)
  }
  try {
    const parsed = JSON.parse(line.slice(line.indexOf(INSPECT_RESULT_MARKER) + INSPECT_RESULT_MARKER.length)) as {
      pageCount?: unknown
      pages?: unknown
    }
    const pages = Array.isArray(parsed.pages) ? (parsed.pages as PdfPageDiagnostics[]) : []
    return {
      pageCount: Number(parsed.pageCount ?? pages.length),
      pages,
    }
  } catch (error) {
    throw new PdfCaptureError(`Could not parse PDF inspection result: ${describe(error)}`, error)
  }
}

function isAuthRejection(output: string): boolean {
  return /Page returned HTTP (401|403)/.test(output)
}

function summarizeFailure(output: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.slice(-4).join(" | ") || "no output"
}

function redactUrl(url: URL): string {
  return `${url.origin}${url.pathname}`
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * In-sandbox Chromium PDF renderer. All dynamic inputs arrive via env or files;
 * no caller-controlled value is interpolated into this script.
 */
const RENDER_PDF_SCRIPT = `import { chromium } from "playwright-core"
import { readFileSync } from "node:fs"

const mode = process.env.PDF_MODE
const url = process.env.PDF_URL
const origin = process.env.PDF_ORIGIN
const htmlPath = process.env.PDF_HTML_PATH
const slideCount = Number(process.env.PDF_SLIDE_COUNT || "0")
const outPrefix = process.env.PDF_OUTPUT_PREFIX
const format = process.env.PDF_FORMAT || "Letter"
const landscape = process.env.PDF_LANDSCAPE === "1"
const media = process.env.PDF_MEDIA === "print" ? "print" : "screen"
const margin = JSON.parse(process.env.PDF_MARGIN_JSON || "{}")
const timeout = Number(process.env.PDF_TIMEOUT_MS || "30000")
const bypassSecret = process.env.PDF_BYPASS_SECRET || ""
const viewport = {
  width: Number(process.env.PDF_VIEWPORT_WIDTH || "1280"),
  height: Number(process.env.PDF_VIEWPORT_HEIGHT || "800"),
}
const fallbackSlide = {
  width: Number(process.env.PDF_SLIDE_FALLBACK_WIDTH || "1280"),
  height: Number(process.env.PDF_SLIDE_FALLBACK_HEIGHT || "720"),
}

async function waitForFonts(page) {
  await Promise.race([
    page.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true)).catch(() => true),
    new Promise(resolve => setTimeout(resolve, 2000)),
  ])
}

async function measureOverflow(page, scope, expectedHeight) {
  const metrics = await page.evaluate(() => {
    const docEl = document.documentElement
    const body = document.body
    const clientWidth = docEl ? docEl.clientWidth : window.innerWidth
    const scrollWidth = Math.max(docEl ? docEl.scrollWidth : 0, body ? body.scrollWidth : 0)
    const clientHeight = docEl ? docEl.clientHeight : window.innerHeight
    const scrollHeight = Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0)
    return { clientWidth, scrollWidth, clientHeight, scrollHeight }
  })
  const overflowPx = Math.round(metrics.scrollWidth - metrics.clientWidth)
  const verticalOverflowPx = expectedHeight ? Math.round(metrics.scrollHeight - expectedHeight) : 0
  if (overflowPx > 2 || (expectedHeight && verticalOverflowPx > 2)) {
    return {
      scope,
      scrollWidth: Math.round(metrics.scrollWidth),
      clientWidth: Math.round(metrics.clientWidth),
      overflowPx: Math.max(0, overflowPx),
      ...(expectedHeight ? {
        scrollHeight: Math.round(metrics.scrollHeight),
        clientHeight: Math.round(expectedHeight),
        verticalOverflowPx: Math.max(0, verticalOverflowPx),
      } : {}),
    }
  }
  return null
}

async function detectSlideCanvas(page) {
  return page.evaluate(({ minW, minH, maxAspect, fallbackW, fallbackH }) => {
    const docEl = document.documentElement
    const body = document.body
    if (!docEl || !body) return { width: fallbackW, height: fallbackH }
    const vpW = docEl.clientWidth || fallbackW
    let best = null
    let bestArea = 0
    for (const el of Array.from(body.children)) {
      const tag = el.tagName
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || tag === "TEMPLATE" || tag === "NOSCRIPT") continue
      const area = el.offsetWidth * el.offsetHeight
      if (area > bestArea) { bestArea = area; best = el }
    }
    if (!best) return { width: fallbackW, height: fallbackH }
    const w = best.offsetWidth
    const h = best.offsetHeight
    if (!w || !h || w < minW || h < minH || h > w * maxAspect) {
      return { width: fallbackW, height: fallbackH }
    }
    if (Math.abs(w - vpW) <= 1) {
      const targets = [docEl, body]
      const saved = targets.map(t => [t.style.getPropertyValue("width"), t.style.getPropertyPriority("width")])
      for (const t of targets) t.style.setProperty("width", (vpW + 137) + "px", "important")
      const probed = best.offsetWidth
      targets.forEach((t, idx) => {
        t.style.setProperty("width", saved[idx][0], saved[idx][1])
        if (!saved[idx][0]) t.style.removeProperty("width")
      })
      if (Math.abs(probed - w) > 1) return { width: fallbackW, height: fallbackH }
    }
    return { width: Math.round(w), height: Math.round(h) }
  }, {
    minW: ${MIN_CANVAS_WIDTH},
    minH: ${MIN_CANVAS_HEIGHT},
    maxAspect: ${MAX_CANVAS_ASPECT},
    fallbackW: fallbackSlide.width,
    fallbackH: fallbackSlide.height,
  })
}

const browser = await chromium.launch({ args: ${JSON.stringify(CHROMIUM_LAUNCH_ARGS)} })
try {
  const overflowWarnings = []

  if (mode === "html") {
    const context = await browser.newContext({ viewport })
    await context.route("**/*", route => route.abort())
    const page = await context.newPage()
    const html = readFileSync(htmlPath, "utf8")
    await page.setContent(html, { waitUntil: "load", timeout })
    await page.emulateMedia({ media })
    await waitForFonts(page)
    await page.waitForTimeout(250)
    const warn = await measureOverflow(page, "document", null)
    if (warn) overflowWarnings.push(warn)
    await page.pdf({
      path: outPrefix + "0.pdf",
      format,
      landscape,
      printBackground: true,
      preferCSSPageSize: true,
      margin,
    })
    console.log("${RENDER_RESULT_MARKER}" + JSON.stringify({
      finalUrl: page.url(),
      httpStatus: 0,
      title: await page.title(),
      overflowWarnings,
    }))
  } else if (mode === "slides") {
    const context = await browser.newContext({ viewport: fallbackSlide })
    await context.route("**/*", route => route.abort())
    let deckTitle = ""
    for (let i = 0; i < slideCount; i++) {
      const page = await context.newPage()
      try {
        await page.setViewportSize(fallbackSlide)
        const slideHtml = readFileSync("slide-" + i + ".html", "utf8")
        await page.setContent(slideHtml, { waitUntil: "load", timeout })
        await page.emulateMedia({ media })
        await waitForFonts(page)
        await page.waitForTimeout(150)
        if (i === 0) deckTitle = await page.title()
        const canvas = await detectSlideCanvas(page)
        await page.setViewportSize({ width: canvas.width, height: canvas.height })
        await page.waitForTimeout(80)
        const warn = await measureOverflow(page, "slide " + (i + 1), canvas.height)
        if (warn) overflowWarnings.push(warn)
        await page.addStyleTag({
          content: "@page { size: " + canvas.width + "px " + canvas.height + "px; margin: 0; } html, body { margin: 0 !important; }",
        })
        await page.pdf({
          path: outPrefix + i + ".pdf",
          width: canvas.width + "px",
          height: canvas.height + "px",
          printBackground: true,
          margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" },
        })
      } finally {
        await page.close()
      }
    }
    console.log("${RENDER_RESULT_MARKER}" + JSON.stringify({
      finalUrl: "about:blank",
      httpStatus: 0,
      title: deckTitle,
      overflowWarnings,
    }))
  } else {
    const context = await browser.newContext({ viewport })
    const page = await context.newPage()
    if (bypassSecret) {
      await page.route("**/*", async route => {
        const request = route.request()
        if (new URL(request.url()).origin === origin) {
          await route.continue({
            headers: { ...request.headers(), "x-vercel-protection-bypass": bypassSecret },
          })
        } else {
          await route.continue()
        }
      })
    }
    const response = await page.goto(url, { waitUntil: "load", timeout })
    const httpStatus = response ? response.status() : 0
    if (httpStatus === 401 || httpStatus === 403) {
      throw new Error(
        "Page returned HTTP " + httpStatus + " (not authorized). If this is a protected Vercel " +
        "deployment, the protection-bypass secret is missing, stale, or wrong."
      )
    }
    if (httpStatus >= 400) {
      throw new Error("Page returned HTTP " + httpStatus)
    }
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {})
    await page.emulateMedia({ media })
    await waitForFonts(page)
    const warn = await measureOverflow(page, "document", null)
    if (warn) overflowWarnings.push(warn)
    await page.pdf({
      path: outPrefix + "0.pdf",
      format,
      landscape,
      printBackground: true,
      preferCSSPageSize: true,
      margin,
    })
    console.log("${RENDER_RESULT_MARKER}" + JSON.stringify({
      finalUrl: page.url(),
      httpStatus,
      title: await page.title(),
      overflowWarnings,
    }))
  }
} finally {
  await browser.close()
}
`

/**
 * In-sandbox PDF inspector & rasterizer using pdfjs-dist inside Chromium.
 * Serves only the 4 local inspection files on an ephemeral 127.0.0.1 port,
 * aborts every non-localhost request, extracts per-page metadata/text for all
 * pages, and renders the selected pages onto a canvas to emit real PNGs.
 */
const INSPECT_PDF_SCRIPT = `import { chromium } from "playwright-core"
import { createServer } from "node:http"
import { readFileSync, writeFileSync } from "node:fs"

const pdfBytes = readFileSync(process.env.PDF_INSPECT_INPUT)
const pdfjsLib = readFileSync(process.env.PDF_INSPECT_LIB)
const pdfjsWorker = readFileSync(process.env.PDF_INSPECT_WORKER)
const outPrefix = process.env.PDF_INSPECT_OUTPUT_PREFIX
const timeout = Number(process.env.PDF_INSPECT_TIMEOUT_MS || "30000")
const selectedPages = (process.env.PDF_INSPECT_PAGES || "")
  .split(",")
  .map(v => Number(v.trim()))
  .filter(n => Number.isInteger(n) && n >= 1)

const inspectHtml = \`<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;}</style></head>
<body>
<canvas id="pdf-canvas"></canvas>
<script type="module">
import * as pdfjsLib from "/pdf.min.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";

window.__inspectPdf = async function(selectedPages) {
  const selectedSet = new Set(selectedPages);
  const loadingTask = pdfjsLib.getDocument({
    url: "/target.pdf",
    isEvalSupported: false,
    useSystemFonts: true,
  });
  const pdf = await loadingTask.promise;
  const pages = [];
  const images = {};
  const canvas = document.getElementById("pdf-canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const vp1 = page.getViewport({ scale: 1 });
    const widthPt = Math.round(vp1.width * 100) / 100;
    const heightPt = Math.round(vp1.height * 100) / 100;
    const widthIn = Math.round((vp1.width / 72) * 100) / 100;
    const heightIn = Math.round((vp1.height / 72) * 100) / 100;

    const textContent = await page.getTextContent();
    const text = textContent.items
      .map(item => (item && typeof item.str === "string" ? item.str : ""))
      .join(" ")
      .replace(/\\\\s+/g, " ")
      .trim();
    const charCount = text.length;
    const wordCount = text ? text.split(" ").length : 0;
    const textSample = text.slice(0, 160);

    let likelyBlank = null;
    if (selectedSet.has(pageNumber)) {
      const maxDim = Math.max(vp1.width, vp1.height, 1);
      const scale = Math.max(0.5, Math.min(2, 1400 / maxDim));
      const vp = page.getViewport({ scale });
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const bgR = data[0], bgG = data[1], bgB = data[2];
      let sampled = 0;
      let nonBg = 0;
      const step = Math.max(1, Math.floor((canvas.width * canvas.height) / 25000));
      for (let px = 0; px < canvas.width * canvas.height; px += step) {
        const idx = px * 4;
        sampled++;
        if (Math.abs(data[idx] - bgR) > 8 || Math.abs(data[idx + 1] - bgG) > 8 || Math.abs(data[idx + 2] - bgB) > 8) {
          nonBg++;
        }
      }
      const nonBgRatio = sampled > 0 ? nonBg / sampled : 0;
      likelyBlank = nonBgRatio < 0.002 && charCount === 0;
      const dataUrl = canvas.toDataURL("image/png");
      images[pageNumber] = dataUrl.slice("data:image/png;base64,".length);
    }

    pages.push({
      pageNumber,
      widthPt,
      heightPt,
      widthIn,
      heightIn,
      charCount,
      wordCount,
      textSample,
      hasText: charCount > 0,
      likelyBlank,
    });
    page.cleanup();
  }

  return { pageCount: pdf.numPages, pages, images };
};
</script>
</body>
</html>\`

const server = createServer((req, res) => {
  if (req.url === "/inspect.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end(inspectHtml)
  } else if (req.url === "/pdf.min.mjs") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" })
    res.end(pdfjsLib)
  } else if (req.url === "/pdf.worker.min.mjs") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" })
    res.end(pdfjsWorker)
  } else if (req.url === "/target.pdf") {
    res.writeHead(200, { "Content-Type": "application/pdf" })
    res.end(pdfBytes)
  } else {
    res.writeHead(404)
    res.end("Not found")
  }
})

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
const localOrigin = "http://127.0.0.1:" + address.port

const browser = await chromium.launch({ args: ${JSON.stringify(CHROMIUM_LAUNCH_ARGS)} })
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
  await context.route("**/*", route => {
    const reqUrl = route.request().url()
    if (reqUrl.startsWith(localOrigin + "/")) return route.continue()
    return route.abort()
  })
  const page = await context.newPage()
  await page.goto(localOrigin + "/inspect.html", { waitUntil: "load", timeout })
  const result = await page.evaluate(pages => window.__inspectPdf(pages), selectedPages)
  for (const [pageNum, b64] of Object.entries(result.images || {})) {
    writeFileSync(outPrefix + pageNum + ".png", Buffer.from(b64, "base64"))
  }
  console.log("${INSPECT_RESULT_MARKER}" + JSON.stringify({
    pageCount: result.pageCount,
    pages: result.pages,
  }))
} finally {
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
`
