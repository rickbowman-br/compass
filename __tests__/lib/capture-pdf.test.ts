import { beforeEach, describe, expect, it, vi } from "vitest"
import { PDFDocument } from "pdf-lib"

const getGoldenSnapshotId = vi.fn()
const bootSandboxFromSnapshot = vi.fn()
const leaseProtectionBypass = vi.fn()
const isAutoBypassConfigured = vi.fn()

vi.mock("@/lib/agent-runtime-config", () => ({ getGoldenSnapshotId: () => getGoldenSnapshotId() }))
vi.mock("@/lib/agent-sandbox", () => ({
  CHROMIUM_LAUNCH_ARGS: ["--no-sandbox"],
  bootSandboxFromSnapshot: (...args: unknown[]) => bootSandboxFromSnapshot(...args),
}))
vi.mock("@/lib/vercel-protection-bypass", () => ({
  isAutoBypassConfigured: () => isAutoBypassConfigured(),
  leaseProtectionBypass: (...args: unknown[]) => leaseProtectionBypass(...args),
}))

import {
  capturePdf,
  loadPdfJsBundle,
  mergePdfBuffers,
  parsePageSelection,
  PdfCaptureError,
} from "@/lib/capture-pdf"
import { ARTIFACT_CSP } from "@/lib/artifact-preview-html"

async function makePdf(pages: Array<{ width: number; height: number }>): Promise<Buffer> {
  const doc = await PDFDocument.create()
  for (const size of pages) doc.addPage([size.width, size.height])
  return Buffer.from(await doc.save())
}

function png(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write("IHDR", 12, "ascii")
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function makeFakeSandbox(opts: {
  renderResult?: Record<string, unknown>
  inspectResult?: Record<string, unknown>
  files: Record<string, Buffer>
}) {
  const renderMeta = opts.renderResult ?? {
    finalUrl: "about:blank",
    httpStatus: 0,
    title: "Doc",
    overflowWarnings: [],
  }
  const inspectMeta = opts.inspectResult ?? {
    pageCount: 1,
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        widthIn: 8.5,
        heightIn: 11,
        charCount: 42,
        wordCount: 8,
        textSample: "Hello world",
        hasText: true,
        likelyBlank: false,
      },
    ],
  }
  const sandbox = {
    writeFiles: vi.fn().mockResolvedValue(undefined),
    runCommand: vi.fn().mockImplementation(async (params: { args?: string[] }) => {
      const script = params.args?.[0] ?? ""
      const marker =
        script === "inspect-pdf.mjs"
          ? `__PDF_INSPECT_RESULT__${JSON.stringify(inspectMeta)}\n`
          : `__PDF_RENDER_RESULT__${JSON.stringify(renderMeta)}\n`
      return {
        async *logs() {
          yield { data: marker }
        },
        wait: vi.fn().mockResolvedValue({ exitCode: 0 }),
      }
    }),
    readFileToBuffer: vi.fn().mockImplementation(async ({ path: p }: { path: string }) => opts.files[p] ?? null),
    stop: vi.fn().mockResolvedValue(undefined),
  }
  bootSandboxFromSnapshot.mockResolvedValue(sandbox)
  return sandbox
}

beforeEach(() => {
  vi.clearAllMocks()
  getGoldenSnapshotId.mockResolvedValue("snap_1")
  isAutoBypassConfigured.mockReturnValue(true)
  leaseProtectionBypass.mockResolvedValue(null)
})

describe("parsePageSelection", () => {
  it("defaults to pages 1-6 and clamps to available pageCount", () => {
    expect(parsePageSelection(undefined, 10)).toEqual([1, 2, 3, 4, 5, 6])
    expect(parsePageSelection(undefined, 3)).toEqual([1, 2, 3])
    expect(parsePageSelection("all", 20)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  })

  it("parses mixed single pages and ranges, sorted and deduplicated", () => {
    expect(parsePageSelection("5, 1-3, 2, 7-8", 10)).toEqual([1, 2, 3, 5, 7, 8])
  })

  it("rejects malformed specs, inverted ranges, zero, out-of-range, and >12 pages", () => {
    expect(() => parsePageSelection("0-2", 5)).toThrow(PdfCaptureError)
    expect(() => parsePageSelection("4-2", 5)).toThrow(PdfCaptureError)
    expect(() => parsePageSelection("abc", 5)).toThrow(PdfCaptureError)
    expect(() => parsePageSelection("9-10", 3)).toThrow(/exceed the PDF's 3 pages/)
    expect(() => parsePageSelection("1-15", 20)).toThrow(/At most 12 preview pages/)
  })
})

describe("mergePdfBuffers", () => {
  it("merges multiple PDF buffers on the host while preserving page dimensions", async () => {
    const p1 = await makePdf([{ width: 960, height: 540 }])
    const p2 = await makePdf([{ width: 720, height: 405 }])
    const merged = await mergePdfBuffers([p1, p2])

    const doc = await PDFDocument.load(merged)
    expect(doc.getPageCount()).toBe(2)
    expect(doc.getPage(0).getSize()).toEqual({ width: 960, height: 540 })
    expect(doc.getPage(1).getSize()).toEqual({ width: 720, height: 405 })
  })

  it("rejects empty arrays and non-PDF buffers", async () => {
    await expect(mergePdfBuffers([])).rejects.toThrow(PdfCaptureError)
    await expect(mergePdfBuffers([Buffer.from("not a pdf")])).rejects.toThrow(/not a valid PDF/)
  })
})

describe("loadPdfJsBundle", () => {
  it("reads pdfjs-dist browser ESM bundle and worker directly from node_modules", () => {
    const { pdfMjs, workerMjs } = loadPdfJsBundle()
    expect(Buffer.isBuffer(pdfMjs)).toBe(true)
    expect(Buffer.isBuffer(workerMjs)).toBe(true)
    expect(pdfMjs.byteLength).toBeGreaterThan(100_000)
    expect(workerMjs.byteLength).toBeGreaterThan(100_000)
    expect(pdfMjs.toString("utf8")).toContain("getDocument")
  })
})

describe("capturePdf validation", () => {
  it("rejects empty HTML and bypass secrets in HTML/slides mode", async () => {
    await expect(capturePdf({ mode: "html", html: "   " })).rejects.toThrow(/empty HTML/)
    // @ts-expect-error — union forbids bypass secret in html mode
    await expect(capturePdf({ mode: "html", html: "<p>hi</p>", protectionBypassSecret: "s" })).rejects.toThrow(PdfCaptureError)
    await expect(capturePdf({ mode: "slides", slides: [] })).rejects.toThrow(/no slides/)
    expect(bootSandboxFromSnapshot).not.toHaveBeenCalled()
  })

  it("rejects non-http URLs and missing golden snapshot", async () => {
    await expect(capturePdf({ mode: "url", url: "file:///etc/passwd" })).rejects.toThrow(/Only http and https/)
    getGoldenSnapshotId.mockResolvedValue(null)
    await expect(capturePdf({ mode: "html", html: "<p>ok</p>" })).rejects.toThrow(/No golden sandbox snapshot/)
  })
})

describe("capturePdf HTML mode (download path)", () => {
  it("writes CSP-wrapped HTML, aborts network, returns PDF bytes without rasterizing when includePreviews is false", async () => {
    const pdfBytes = await makePdf([{ width: 612, height: 792 }])
    const sandbox = makeFakeSandbox({
      renderResult: {
        finalUrl: "about:blank",
        httpStatus: 0,
        title: "Spec",
        overflowWarnings: [{ scope: "document", scrollWidth: 1400, clientWidth: 1280, overflowPx: 120 }],
      },
      files: { "pdf-out-0.pdf": pdfBytes },
    })

    const result = await capturePdf({
      mode: "html",
      html: "<html><body><h1>Spec</h1></body></html>",
      format: "A4",
      landscape: true,
      includePreviews: false,
    })

    expect(bootSandboxFromSnapshot).toHaveBeenCalledTimes(1)
    expect(sandbox.runCommand).toHaveBeenCalledTimes(1)
    const files = sandbox.writeFiles.mock.calls[0][0] as Array<{ path: string; content: string }>
    const htmlFile = files.find((f) => f.path === "capture.html")
    expect(htmlFile?.content).toContain(ARTIFACT_CSP)
    expect(htmlFile?.content).toContain("<h1>Spec</h1>")
    const renderScript = files.find((f) => f.path === "render-pdf.mjs")!.content
    expect(renderScript).toContain('context.route("**/*", route => route.abort())')

    const env = sandbox.runCommand.mock.calls[0][0].env as Record<string, string>
    expect(env.PDF_MODE).toBe("html")
    expect(env.PDF_FORMAT).toBe("A4")
    expect(env.PDF_LANDSCAPE).toBe("1")
    expect(env.PDF_BYPASS_SECRET).toBe("")

    expect(result.pageCount).toBe(1)
    expect(result.previews).toEqual([])
    expect(result.overflowWarnings).toHaveLength(1)
    expect(result.pdf.subarray(0, 5).toString("ascii")).toBe("%PDF-")
    expect(sandbox.stop).toHaveBeenCalledTimes(1)
  })
})

describe("capturePdf SLIDE_DECK mode with visual QA previews", () => {
  it("merges slide PDFs on the host and rasterizes the actual merged PDF in the same sandbox", async () => {
    const slide0Pdf = await makePdf([{ width: 960, height: 540 }])
    const slide1Pdf = await makePdf([{ width: 960, height: 540 }])
    const sandbox = makeFakeSandbox({
      renderResult: { finalUrl: "about:blank", httpStatus: 0, title: "Q4 Deck", overflowWarnings: [] },
      inspectResult: {
        pageCount: 2,
        pages: [
          { pageNumber: 1, widthPt: 960, heightPt: 540, widthIn: 13.33, heightIn: 7.5, charCount: 40, wordCount: 7, textSample: "Slide 1", hasText: true, likelyBlank: false },
          { pageNumber: 2, widthPt: 960, heightPt: 540, widthIn: 13.33, heightIn: 7.5, charCount: 0, wordCount: 0, textSample: "", hasText: false, likelyBlank: true },
        ],
      },
      files: {
        "pdf-out-0.pdf": slide0Pdf,
        "pdf-out-1.pdf": slide1Pdf,
        "preview-page-1.png": png(1400, 788),
        "preview-page-2.png": png(1400, 788),
      },
    })

    const result = await capturePdf({
      mode: "slides",
      slides: [
        { index: 0, title: "Intro", html: "<html><body><div>Slide 1</div></body></html>" },
        { index: 1, title: "Blank", html: "<html><body><div></div></body></html>" },
      ],
      includePreviews: true,
      pages: "1-2",
    })

    // Single sandbox boot for both render and pdfjs-dist inspection!
    expect(bootSandboxFromSnapshot).toHaveBeenCalledTimes(1)
    expect(sandbox.runCommand).toHaveBeenCalledTimes(2)
    expect(sandbox.writeFiles).toHaveBeenCalledTimes(2)

    const inspectWrite = sandbox.writeFiles.mock.calls[1][0] as Array<{ path: string; content: string | Buffer }>
    expect(inspectWrite.map((f) => f.path)).toEqual(["inspect-pdf.mjs", "pdf.min.mjs", "pdf.worker.min.mjs", "final.pdf"])
    const writtenFinalPdf = inspectWrite.find((f) => f.path === "final.pdf")!.content as Buffer
    const parsedWritten = await PDFDocument.load(writtenFinalPdf)
    expect(parsedWritten.getPageCount()).toBe(2)

    expect(result.pageCount).toBe(2)
    expect(result.previews).toHaveLength(2)
    expect(result.previews[0]).toMatchObject({ pageNumber: 1, width: 1400, height: 788 })
    expect(result.blankPageNumbers).toEqual([2])
    expect(result.emptyTextPageNumbers).toEqual([2])
    expect(result.hasMorePages).toBe(false)
    expect(sandbox.stop).toHaveBeenCalledTimes(1)
  })
})

describe("capturePdf URL mode", () => {
  it("passes scoped bypass secret via env, revokes leased key, and redacts query string on error", async () => {
    const revoke = vi.fn().mockResolvedValue(undefined)
    leaseProtectionBypass.mockResolvedValue({ projectId: "prj_1", secret: "leased-sekret", revoke })

    const sandbox = makeFakeSandbox({ files: {} })
    sandbox.runCommand.mockResolvedValue({
      async *logs() {
        yield { data: "Error: Page returned HTTP 500\n" }
      },
      wait: vi.fn().mockResolvedValue({ exitCode: 1 }),
    })

    const err = await capturePdf({
      mode: "url",
      url: "https://proto.example/view?token=topsecret",
      autoProtectionBypass: true,
    }).then(
      () => {
        throw new Error("expected failure")
      },
      (e: unknown) => e as Error,
    )

    expect(err).toBeInstanceOf(PdfCaptureError)
    expect(err.message).toContain("https://proto.example/view")
    expect(err.message).not.toContain("topsecret")
    expect(sandbox.runCommand.mock.calls[0][0].env.PDF_BYPASS_SECRET).toBe("leased-sekret")
    expect(sandbox.runCommand.mock.calls[0][0].args).not.toContain("leased-sekret")
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(sandbox.stop).toHaveBeenCalledTimes(1)
  })
})
