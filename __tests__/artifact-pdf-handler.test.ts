import { beforeEach, describe, expect, it, vi } from "vitest"

const storage = { put: vi.fn(), get: vi.fn(), del: vi.fn() }
const prisma = {
  artifact: { findFirst: vi.fn() },
  artifactRevision: { findFirst: vi.fn() },
  workspace: { findUnique: vi.fn() },
}
const capturePdf = vi.fn()
const resolveProtectionBypassSecret = vi.fn()

vi.mock("@/lib/db", () => ({ default: () => prisma }))
vi.mock("@/lib/artifact-storage", () => ({ getArtifactStorage: () => storage }))
vi.mock("@/lib/capture-pdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/capture-pdf")>()
  return {
    ...actual,
    capturePdf: (...args: unknown[]) => capturePdf(...args),
    resolveProtectionBypassSecret: (...args: unknown[]) => resolveProtectionBypassSecret(...args),
  }
})

import { exportArtifactPdfTool } from "@/lib/artifact-tool-handlers"

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)])
const PDF = Buffer.from("%PDF-1.4\n%%EOF\n")

function pdfResult(overrides: Record<string, unknown> = {}) {
  return {
    pdf: PDF,
    pageCount: 2,
    pages: [
      { pageNumber: 1, widthPt: 612, heightPt: 792, widthIn: 8.5, heightIn: 11, charCount: 120, wordCount: 22, textSample: "Summary", hasText: true, likelyBlank: false },
      { pageNumber: 2, widthPt: 612, heightPt: 792, widthIn: 8.5, heightIn: 11, charCount: 80, wordCount: 15, textSample: "Details", hasText: true, likelyBlank: false },
    ],
    previews: [
      { pageNumber: 1, png: PNG, width: 1080, height: 1400 },
      { pageNumber: 2, png: PNG, width: 1080, height: 1400 },
    ],
    renderedPreviewPages: [1, 2],
    hasMorePages: false,
    overflowWarnings: [],
    blankPageNumbers: [],
    emptyTextPageNumbers: [],
    finalUrl: "about:blank",
    httpStatus: 0,
    title: "Prototype",
    timings: { bootMs: 10, renderMs: 20, mergeMs: 1, inspectMs: 15, totalMs: 46 },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  prisma.workspace.findUnique.mockResolvedValue({ slug: "compass", organization: { slug: "rbcodelabs" } })
  prisma.artifact.findFirst.mockResolvedValue({
    id: "art-1",
    title: "Launch Spec",
    sourceType: "HTML_UPLOAD",
    kind: null,
    currentRevisionId: "rev-1",
  })
  prisma.artifactRevision.findFirst.mockResolvedValue({
    id: "rev-1",
    revisionNumber: 2,
    externalUrl: null,
    blobPathname: "artifacts/ws-1/art-1/rev-1.html",
  })
  storage.get.mockResolvedValue(new TextEncoder().encode("<html><body><h1>Launch Spec</h1></body></html>"))
  capturePdf.mockResolvedValue(pdfResult())
})

describe("exportArtifactPdfTool — HTML_UPLOAD", () => {
  it("exports DOCUMENT HTML offline, returns labelled inline PNGs + QA diagnostics, and strips private keys", async () => {
    const result = await exportArtifactPdfTool({
      artifactId: "art-1",
      workspaceId: "ws-1",
      format: "A4",
      pages: "1-2",
    })

    expect(capturePdf).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "html",
        html: "<html><body><h1>Launch Spec</h1></body></html>",
        format: "A4",
        includePreviews: true,
        pages: "1-2",
      }),
    )
    expect(resolveProtectionBypassSecret).not.toHaveBeenCalled()
    expect(result.structuredContent.ok).toBe(true)

    // Multimodal image blocks present alongside summary text
    const imageBlocks = result.content.filter((block) => block.type === "image")
    expect(imageBlocks).toHaveLength(2)
    expect(result.content[0]).toMatchObject({ type: "text" })
    expect((result.content[0] as { text: string }).text).toContain("Exported \"Launch Spec\"")
    expect((result.content[0] as { text: string }).text).toContain("/api/artifacts/art-1/pdf")
    expect((result.content[0] as { text: string }).text).toContain("ID: art-1")

    expect(result.structuredContent.data).toMatchObject({
      artifactId: "art-1",
      revisionId: "rev-1",
      revisionNumber: 2,
      kind: "DOCUMENT",
      filename: "launch-spec-rev2.pdf",
      pageCount: 2,
      byteSize: PDF.byteLength,
      renderedPreviewPages: [1, 2],
      hasMorePages: false,
      sourceUrl: null,
      httpStatus: null,
    })
    // Private storage path never leaks
    expect(JSON.stringify(result)).not.toContain("artifacts/ws-1")
  })

  it("splits SLIDE_DECK HTML via parseSlideDeck and exports in slides mode", async () => {
    prisma.artifact.findFirst.mockResolvedValue({
      id: "art-1",
      title: "Board Deck",
      sourceType: "HTML_UPLOAD",
      kind: "SLIDE_DECK",
      currentRevisionId: "rev-1",
    })
    storage.get.mockResolvedValue(
      new TextEncoder().encode(
        '<html><body><div class="slide" data-slide-title="Cover"><h1>Cover</h1></div><div class="slide" data-slide-title="Metrics"><h2>Metrics</h2></div></body></html>',
      ),
    )
    capturePdf.mockResolvedValue(
      pdfResult({
        pageCount: 8,
        renderedPreviewPages: [1, 2],
        hasMorePages: true,
        overflowWarnings: [{ scope: "slide 2", scrollWidth: 1320, clientWidth: 1280, overflowPx: 40 }],
        blankPageNumbers: [2],
      }),
    )

    const result = await exportArtifactPdfTool({ artifactId: "art-1", workspaceId: "ws-1" })

    expect(capturePdf).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "slides",
        slides: expect.arrayContaining([
          expect.objectContaining({ index: 0, title: "Cover" }),
          expect.objectContaining({ index: 1, title: "Metrics" }),
        ]),
        includePreviews: true,
      }),
    )
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain("Overflow warnings (1)")
    expect(text).toContain("Likely blank page(s): 2")
    expect(text).toContain('pages="3-8"')
  })
})

describe("exportArtifactPdfTool — EXTERNAL_LINK and unsupported types", () => {
  it("exports EXTERNAL_LINK with allowlisted bypass secret and strips query/fragment from sourceUrl", async () => {
    prisma.artifact.findFirst.mockResolvedValue({
      id: "art-1",
      title: "Live Demo",
      sourceType: "EXTERNAL_LINK",
      kind: null,
      currentRevisionId: "rev-1",
    })
    prisma.artifactRevision.findFirst.mockResolvedValue({
      id: "rev-1",
      revisionNumber: 1,
      externalUrl: "https://demo.example/start",
      blobPathname: null,
    })
    resolveProtectionBypassSecret.mockReturnValue("bypass-secret")
    capturePdf.mockResolvedValue(
      pdfResult({ finalUrl: "https://demo.example/final?token=secret#hash", httpStatus: 200 }),
    )

    const result = await exportArtifactPdfTool({ artifactId: "art-1", workspaceId: "ws-1" })

    expect(capturePdf).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "url",
        url: "https://demo.example/start",
        protectionBypassSecret: "bypass-secret",
        autoProtectionBypass: true,
      }),
    )
    expect(result.structuredContent.data).toMatchObject({
      sourceUrl: "https://demo.example/final",
      httpStatus: 200,
    })
    expect(JSON.stringify(result)).not.toContain("bypass-secret")
  })

  it("refuses Google Drive links and V0_CHAT artifacts before booting a sandbox", async () => {
    prisma.artifact.findFirst.mockResolvedValue({
      id: "art-1",
      title: "Drive Doc",
      sourceType: "EXTERNAL_LINK",
      kind: null,
      currentRevisionId: "rev-1",
    })
    prisma.artifactRevision.findFirst.mockResolvedValue({
      id: "rev-1",
      revisionNumber: 1,
      externalUrl: "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQr/edit",
      blobPathname: null,
    })
    const driveRes = await exportArtifactPdfTool({ artifactId: "art-1", workspaceId: "ws-1" })
    expect(driveRes.structuredContent.ok).toBe(false)
    expect((driveRes.content[0] as { text: string }).text).toMatch(/Google Drive/)

    prisma.artifact.findFirst.mockResolvedValue({
      id: "art-1",
      title: "v0 Prototype",
      sourceType: "V0_CHAT",
      kind: null,
      currentRevisionId: "rev-1",
    })
    const v0Res = await exportArtifactPdfTool({ artifactId: "art-1", workspaceId: "ws-1" })
    expect(v0Res.structuredContent.ok).toBe(false)
    expect((v0Res.content[0] as { text: string }).text).toMatch(/V0_CHAT/)
    expect(capturePdf).not.toHaveBeenCalled()
  })

  it("blocks concurrent exports for the same artifact", async () => {
    let release!: () => void
    capturePdf.mockReturnValueOnce(
      new Promise((resolve) => {
        release = () => resolve(pdfResult())
      }),
    )

    const first = exportArtifactPdfTool({ artifactId: "art-1", workspaceId: "ws-1" })
    await vi.waitFor(() => expect(capturePdf).toHaveBeenCalledTimes(1))
    const second = await exportArtifactPdfTool({ artifactId: "art-1", workspaceId: "ws-1" })
    expect(second.structuredContent.ok).toBe(false)
    expect((second.content[0] as { text: string }).text).toMatch(/already in progress/)

    release()
    const done = await first
    expect(done.structuredContent.ok).toBe(true)
  })
})
