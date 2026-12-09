import { beforeEach, describe, expect, it, vi } from "vitest"

const auth = vi.fn()
const resolveWorkspaceAccess = vi.fn()
const exportArtifactPdf = vi.fn()
const prisma = { artifact: { findUnique: vi.fn() } }

vi.mock("@/auth", () => ({ auth: () => auth() }))
vi.mock("@/lib/db", () => ({ default: () => prisma }))
vi.mock("@/lib/workspace-context", () => ({
  resolveWorkspaceAccess: (...args: unknown[]) => resolveWorkspaceAccess(...args),
}))
vi.mock("@/lib/artifact-pdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/artifact-pdf")>()
  return {
    ...actual,
    exportArtifactPdf: (...args: unknown[]) => exportArtifactPdf(...args),
  }
})

import { GET } from "@/app/api/artifacts/[artifactId]/pdf/route"
import { ArtifactPdfError } from "@/lib/artifact-pdf"

const ARTIFACT_ID = "11111111-1111-4111-8111-111111111111"
const REVISION_ID = "22222222-2222-4222-8222-222222222222"
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n")

function call(query = "", artifactId = ARTIFACT_ID) {
  return GET(new Request(`http://localhost/api/artifacts/${artifactId}/pdf${query}`), {
    params: Promise.resolve({ artifactId }),
  })
}

function artifactRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ARTIFACT_ID,
    workspaceId: "ws-1",
    workspace: { slug: "preview", organization: { slug: "acme" } },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  auth.mockResolvedValue({ user: { id: "user-1" } })
  prisma.artifact.findUnique.mockResolvedValue(artifactRow())
  resolveWorkspaceAccess.mockResolvedValue({ workspaceId: "ws-1" })
  exportArtifactPdf.mockResolvedValue({
    artifactId: ARTIFACT_ID,
    artifactTitle: "Executive Deck",
    kind: "SLIDE_DECK",
    isHtml: true,
    revisionId: REVISION_ID,
    revisionNumber: 3,
    filename: "executive-deck-rev3.pdf",
    sourceUrl: null,
    capture: {
      pdf: PDF_BYTES,
      pageCount: 4,
      pages: [],
      previews: [],
      renderedPreviewPages: [],
      hasMorePages: false,
      overflowWarnings: [],
      blankPageNumbers: [],
      emptyTextPageNumbers: [],
      finalUrl: "about:blank",
      httpStatus: 0,
      title: "Executive Deck",
      timings: { bootMs: 1, renderMs: 2, mergeMs: 1, inspectMs: 0, totalMs: 4 },
    },
  })
})

describe("GET /api/artifacts/[artifactId]/pdf", () => {
  it("streams an attachment PDF with locked-down headers to an authorized workspace reader", async () => {
    const response = await call(`?revisionId=${REVISION_ID}&format=A4&orientation=landscape&media=print&margin=compact`)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/pdf")
    expect(response.headers.get("content-length")).toBe(String(PDF_BYTES.byteLength))
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="executive-deck-rev3.pdf"')
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
    expect(response.headers.get("x-compass-pdf-pages")).toBe("4")
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PDF_BYTES)

    expect(resolveWorkspaceAccess).toHaveBeenCalledWith("acme", "preview", "user-1")
    expect(exportArtifactPdf).toHaveBeenCalledWith({
      artifactId: ARTIFACT_ID,
      workspaceId: "ws-1",
      revisionId: REVISION_ID,
      format: "A4",
      landscape: true,
      media: "print",
      margin: "compact",
      includePreviews: false,
    })
  })

  const misses: Array<[string, () => void, string?]> = [
    ["there is no session", () => auth.mockResolvedValue(null)],
    ["artifactId is not a UUID", () => {}, "not-a-uuid"],
    ["artifact does not exist", () => prisma.artifact.findUnique.mockResolvedValue(null)],
    ["user has no workspace access", () => resolveWorkspaceAccess.mockResolvedValue(null)],
    ["workspace slugs resolve to a different workspace", () => resolveWorkspaceAccess.mockResolvedValue({ workspaceId: "ws-other" })],
  ]
  it.each(misses)("returns a plain 404 without exporting when %s", async (_label, arrange, id) => {
    arrange()
    const response = await call("", id ?? ARTIFACT_ID)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "Not found" })
    expect(exportArtifactPdf).not.toHaveBeenCalled()
  })

  it("returns 400 for invalid query parameters", async () => {
    const badFormat = await call("?format=B5")
    expect(badFormat.status).toBe(400)
    const badRev = await call("?revisionId=bad")
    expect(badRev.status).toBe(400)
    expect(exportArtifactPdf).not.toHaveBeenCalled()
  })

  it("maps unsupported, conflict, not_found, and render errors cleanly", async () => {
    exportArtifactPdf.mockRejectedValueOnce(new ArtifactPdfError("V0_CHAT unsupported", "unsupported"))
    expect((await call()).status).toBe(400)

    exportArtifactPdf.mockRejectedValueOnce(new ArtifactPdfError("already in progress", "conflict"))
    expect((await call()).status).toBe(409)

    exportArtifactPdf.mockRejectedValueOnce(new ArtifactPdfError("missing rev", "not_found"))
    expect((await call()).status).toBe(404)

    exportArtifactPdf.mockRejectedValueOnce(new ArtifactPdfError("sandbox crashed", "render_failed"))
    expect((await call()).status).toBe(502)
  })
})
