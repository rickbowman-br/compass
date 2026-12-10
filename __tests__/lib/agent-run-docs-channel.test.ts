// @vitest-environment node
/**
 * settleRunDocs (lib/agent-run-docs-channel.ts): the run channel's docs phase on the app side. The pieces come from the real
 * sandbox encoder; the trust checks and the reconciler are the real ones (the same code the HTTP route runs), over an
 * in-memory event table and a mocked doc layer.
 */
import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"

const docFs = vi.hoisted(() => ({
  writeDocById: vi.fn(),
  moveDocById: vi.fn(),
  deleteDocById: vi.fn(),
  createPath: vi.fn(),
  resolvePath: vi.fn(),
  recordConflictingSnapshot: vi.fn(),
  deriveOperationId: vi.fn((base: string, salt: string) => `${base}::${salt}`),
}))
vi.mock("@/lib/doc-fs", () => docFs)
// Only consulted when a run names an agent: a READ-only agent holds no WRITE grant anywhere.
vi.mock("@/lib/agent-ownership", () => ({ findAgentById: vi.fn(async (_p: unknown, id: string) => ({ id, status: "ACTIVE" })) }))
vi.mock("@/lib/agent-access", () => ({ liveGrantedWorkspaceIds: vi.fn(async () => []) }))

import { settleRunDocs } from "@/lib/agent-run-docs-channel"
import { signDocManifest } from "@/lib/agent-doc-manifest"
import { DOCS_READ_ONLY_NOTICE, DOCS_SAVE_FAILED_NOTICE } from "@/lib/agent-run-docs-protocol"
import { DocumentError } from "@/lib/document-service"
import { encodeDocsForChannel } from "../../scripts/agent/docs-channel"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const RUN_ID = "11111111-1111-4111-8111-111111111111"
const WS = "22222222-2222-4222-8222-222222222222"
const sha = (text: string) => createHash("sha256").update(text).digest("hex")
const baseline = [
  { path: "Product", docId: "doc-1", revision: "rev-1", content: "hello" },
  { path: "Product/Plan", docId: "doc-2", revision: "rev-2", content: "plan" },
]
const unchanged = [
  { path: "Product", frontmatterDocId: "doc-1", contentSha256: sha("hello") },
  { path: "Product/Plan", frontmatterDocId: "doc-2", contentSha256: sha("plan") },
]

type Row = { runId: string; seq: number; type: string; payloadJson: string }
let rows: Row[]
let run: Record<string, unknown> | null
let member: { id: string } | null
let prisma: Any

function store(payloads: unknown[], startSeq = 1) {
  payloads.forEach((payload, i) => rows.push({ runId: RUN_ID, seq: startSeq + i, type: "docs", payloadJson: JSON.stringify(payload) }))
}
const body = (files: unknown[], extra: Record<string, unknown> = {}) => ({ manifest: signDocManifest(RUN_ID, WS, baseline), files, incomplete: false, deletedPaths: [], ...extra })
const upload = (b: unknown) => encodeDocsForChannel(b as { files: unknown[] }, "upload-1")

beforeEach(() => {
  vi.clearAllMocks()
  process.env.AUTH_SECRET = "test-auth-secret"
  docFs.writeDocById.mockResolvedValue({ docId: "d", revision: "r" })
  docFs.moveDocById.mockResolvedValue({ docId: "d", revision: "r" })
  docFs.deleteDocById.mockResolvedValue(undefined)
  docFs.createPath.mockResolvedValue({ docId: "n", created: true, revision: "r", path: "p" })
  docFs.recordConflictingSnapshot.mockResolvedValue(undefined)
  rows = []
  run = { id: RUN_ID, workspaceId: WS, userId: "user-1", claimId: null }
  member = { id: WS }
  prisma = {
    agentRunEvent: {
      findMany: vi.fn(async ({ where }: Any) => rows.filter((r) => r.runId === where.runId && r.type === where.type).sort((a, b) => a.seq - b.seq).map((r) => ({ seq: r.seq, payloadJson: r.payloadJson }))),
      updateMany: vi.fn(async ({ where, data }: Any) => {
        const hit = rows.filter((r) => r.runId === where.runId && r.type === where.type && (where.seq?.lt !== undefined ? r.seq < where.seq.lt : r.seq === where.seq))
        for (const r of hit) r.payloadJson = data.payloadJson
        return { count: hit.length }
      }),
    },
    agentRun: { findUnique: vi.fn(async () => run), findFirst: vi.fn(async () => ({ agentId: null })) },
    workspace: { findFirst: vi.fn<() => Promise<{ id: string } | null>>(async () => member) },
  }
})

describe("settleRunDocs", () => {
  it("returns null when the run uploaded nothing, or only pieces with no commit", async () => {
    expect(await settleRunDocs(prisma, RUN_ID)).toBeNull()
    store(upload(body(unchanged)).slice(0, -1))
    expect(await settleRunDocs(prisma, RUN_ID)).toBeNull()
    expect(docFs.writeDocById).not.toHaveBeenCalled()
  })

  it("reconciles a complete upload, records the outcome on the commit and drops the doc content", async () => {
    const payloads = upload(body([{ path: "Product", frontmatterDocId: "doc-1", content: "edited secret text" }, unchanged[1]]))
    store(payloads)
    const outcome = await settleRunDocs(prisma, RUN_ID)
    expect(outcome).toMatchObject({ notice: null, applied: 1 })
    expect(docFs.writeDocById).toHaveBeenCalledTimes(1)
    const stored = rows.map((r) => r.payloadJson).join("\n")
    expect(stored).not.toContain("edited secret text")
    expect(JSON.parse(rows[rows.length - 1]!.payloadJson)).toMatchObject({ part: "commit", outcome: { applied: 1 } })
  })

  it("refuses a READ-only named agent's upload as a failed save and applies nothing", async () => {
    prisma.agentRun.findFirst.mockResolvedValue({ agentId: "agent-1" })
    store(upload(body([{ path: "Product", frontmatterDocId: "doc-1", content: "edited" }, unchanged[1]])))
    expect(await settleRunDocs(prisma, RUN_ID)).toEqual({ notice: DOCS_READ_ONLY_NOTICE, failed: true })
    expect(docFs.writeDocById).not.toHaveBeenCalled()
    expect(docFs.deleteDocById).not.toHaveBeenCalled()
    expect(docFs.createPath).not.toHaveBeenCalled()
  })

  it("is idempotent: settling again returns the recorded outcome and touches nothing", async () => {
    store(upload(body([{ path: "Product", frontmatterDocId: "doc-1", content: "edited" }, unchanged[1]])))
    const first = await settleRunDocs(prisma, RUN_ID)
    docFs.writeDocById.mockClear()
    const second = await settleRunDocs(prisma, RUN_ID)
    expect(second).toEqual(first)
    expect(docFs.writeDocById).not.toHaveBeenCalled()
  })

  it("carries a conflict notice back for the answer", async () => {
    docFs.writeDocById.mockRejectedValue(new DocumentError("revision-conflict", "stale"))
    store(upload(body([{ path: "Product", frontmatterDocId: "doc-1", content: "edited" }, unchanged[1]])))
    const outcome = await settleRunDocs(prisma, RUN_ID)
    expect(outcome?.notice).toContain("Product")
  })

  it("never deletes on an incomplete tree (the sandbox's flag survives the trip)", async () => {
    store(upload(body([unchanged[0]!], { incomplete: true, deletedPaths: ["Product/Plan"] })))
    const outcome = await settleRunDocs(prisma, RUN_ID)
    expect(docFs.deleteDocById).not.toHaveBeenCalled()
    expect(outcome?.notice).toMatch(/incomplete/)
  })

  it("refuses a forged manifest with the 'may not have saved' notice, applies nothing, and remembers the refusal", async () => {
    const forged = signDocManifest(RUN_ID, WS, [...baseline, { path: "Secret", docId: "foreign", revision: null, content: "x" }])
    forged.entries.pop()
    store(upload({ ...body([]), manifest: forged }))
    expect(await settleRunDocs(prisma, RUN_ID)).toEqual({ notice: DOCS_SAVE_FAILED_NOTICE, failed: true })
    expect(docFs.deleteDocById).not.toHaveBeenCalled()
    expect(JSON.parse(rows[rows.length - 1]!.payloadJson).outcome.failed).toBe(true)
  })

  it("refuses bad paths in the files list with the same notice", async () => {
    store(upload(body([...unchanged, { path: "../Escape", frontmatterDocId: null, content: "x" }])))
    expect(await settleRunDocs(prisma, RUN_ID)).toMatchObject({ failed: true })
    expect(docFs.createPath).not.toHaveBeenCalled()
  })

  it("refuses a torn upload (a piece missing) rather than reconciling part of a tree", async () => {
    const payloads = upload(body(unchanged))
    // Re-cut the same body into two pieces and lose one: build a commit that promises more than was stored.
    const commit = { ...(payloads[payloads.length - 1] as object), chunks: 2 }
    store([...payloads.slice(0, -1), commit])
    expect(await settleRunDocs(prisma, RUN_ID)).toMatchObject({ failed: true })
    expect(docFs.writeDocById).not.toHaveBeenCalled()
  })

  it("does not reconcile for a claim-scoped run, or after the user left the workspace", async () => {
    store(upload(body([{ path: "Product", frontmatterDocId: "doc-1", content: "edited" }, unchanged[1]])))
    run = { ...run!, claimId: "claim-1" }
    expect(await settleRunDocs(prisma, RUN_ID)).toMatchObject({ failed: true })
    expect(docFs.writeDocById).not.toHaveBeenCalled()

    rows[rows.length - 1]!.payloadJson = JSON.stringify({ ...JSON.parse(rows[rows.length - 1]!.payloadJson), outcome: undefined })
    run = { ...run!, claimId: null }
    member = null
    expect(await settleRunDocs(prisma, RUN_ID)).toMatchObject({ failed: true })
    expect(docFs.writeDocById).not.toHaveBeenCalled()
  })

  it("on an unexpected failure (database trouble) throws and records nothing, so the next call retries", async () => {
    store(upload(body([{ path: "Product", frontmatterDocId: "doc-1", content: "edited" }, unchanged[1]])))
    prisma.workspace.findFirst.mockRejectedValueOnce(new Error("connection reset"))
    await expect(settleRunDocs(prisma, RUN_ID)).rejects.toThrow("connection reset")
    expect(JSON.parse(rows[rows.length - 1]!.payloadJson).outcome).toBeUndefined()
    await expect(settleRunDocs(prisma, RUN_ID)).resolves.toMatchObject({ applied: 1 })
  })
})
