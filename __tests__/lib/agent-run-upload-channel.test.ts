// @vitest-environment node
/**
 * createRunUploadHandler (lib/agent-run-upload-channel.ts): the app's half of show_image over the run channel. The sandbox is untrusted,
 * so most of this is about what a frame CANNOT do: name another run, skip the run-is-live check, change the persistence path, or make
 * the app buffer more than the HTTP route would. The persistence is the real `storeAgentRunImage` (magic bytes, workspace from the run
 * row) over a fake object store.
 */
import { describe, expect, it, vi } from "vitest"
import { AGENT_IMAGE_MAX_BYTES } from "@/lib/agent-image-callback"
import { DOC_IMAGE_MAX_BYTES } from "@/lib/doc-images"
vi.mock("@/lib/agent-ownership", () => ({ findAgentById: vi.fn(async (_p: unknown, id: string) => ({ id, status: "ACTIVE" })) }))
vi.mock("@/lib/agent-access", () => ({ liveGrantedWorkspaceIds: vi.fn(async () => []) }))
import { MAX_CONCURRENT_UPLOADS, MAX_UPLOAD_FRAMES, MAX_UPLOAD_FRAME_CHARS, UPLOAD_TTL_MS, createRunUploadHandler } from "@/lib/agent-run-upload-channel"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const RUN = "11111111-1111-4111-8111-111111111111"
const OTHER_RUN = "99999999-9999-4999-8999-999999999999"
const WS = "22222222-2222-4222-8222-222222222222"
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")

function setup(opts: { agentId?: string | null; row?: Record<string, unknown> | null; maxImageBytes?: number; maxConcurrent?: number; ttlMs?: number; now?: () => Date } = {}) {
  const row = opts.row === undefined ? { status: "RUNNING", kind: "CHAT", workspaceId: WS, deadlineAt: new Date(Date.now() + 600_000) } : opts.row
  const findUnique = vi.fn(async () => row)
  const puts: { key: string; bytes: Uint8Array; contentType?: string }[] = []
  const storage = () => ({ put: vi.fn(async (key: string, bytes: Uint8Array, contentType?: string) => (puts.push({ key, bytes, contentType }), { pathname: key })) })
  const sent: Record<string, unknown>[] = []
  const send = (frame: Record<string, unknown>) => (sent.push(frame), true)
  const handler = createRunUploadHandler({ runId: RUN, prisma: { agentRun: { findUnique, findFirst: async () => ({ agentId: opts.agentId ?? null }) } } as Any, storage: storage as Any, maxImageBytes: opts.maxImageBytes, maxConcurrent: opts.maxConcurrent, ttlMs: opts.ttlMs, now: opts.now })
  const upload = async (id: string, bytes: Uint8Array, name: string | null = "shot.png", pieces = 1) => {
    handler.onFrame({ t: "mupreq", id, kind: "image", name }, send)
    const size = Math.ceil(bytes.length / pieces) || 1
    for (let offset = 0; offset < Math.max(bytes.length, 1); offset += size) {
      handler.onFrame({ t: "mupbody", id, data: b64(bytes.subarray(offset, offset + size)), end: offset + size >= bytes.length }, send)
    }
  }
  const answer = async (id: string) => {
    await vi.waitFor(() => expect(sent.some((f) => f.id === id && f.t === "mupres")).toBe(true))
    return sent.find((f) => f.id === id && f.t === "mupres") as { status: number; body: Record<string, unknown> }
  }
  return { handler, send, sent, findUnique, puts, upload, answer }
}

describe("run upload handler", () => {
  it("shares the HTTP route's image limit, which is the doc image limit, not the 8 MiB MCP body cap", () => {
    expect(AGENT_IMAGE_MAX_BYTES).toBe(DOC_IMAGE_MAX_BYTES)
    expect(AGENT_IMAGE_MAX_BYTES).toBe(10 * 1024 * 1024)
  })

  it("refuses a READ-only named agent's image and stores nothing", async () => {
    const t = setup({ agentId: "agent-1" })
    await t.upload("u1", PNG)
    const res = await t.answer("u1")
    expect(res.status).toBe(403)
    expect(res.body.code).toBe("AGENT_READ_ONLY")
    expect(t.puts).toHaveLength(0)
  })

  it("stores a piecewise image in the run's own workspace and answers with the markdown", async () => {
    const t = setup()
    await t.upload("u1", PNG, "chart.png", 3)
    const res = await t.answer("u1")
    expect(res.status).toBe(200)
    expect(res.body.markdown).toMatch(/^!\[chart\.png\]\(.+\)$/)
    expect(res.body.fileType).toBe("image/png")
    expect(t.puts).toHaveLength(1)
    expect(t.puts[0]!.key).toContain(WS)
    expect(Buffer.from(t.puts[0]!.bytes).equals(PNG)).toBe(true)
  })

  it("never reads the run from a frame: only this handler's run is consulted, whatever the frame says", async () => {
    const t = setup()
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image", name: "a.png", runId: OTHER_RUN, workspaceId: "33333333-3333-4333-8333-333333333333" }, t.send)
    t.handler.onFrame({ t: "mupbody", id: "u1", data: b64(PNG), end: true, runId: OTHER_RUN, workspaceId: "33333333-3333-4333-8333-333333333333" }, t.send)
    await t.answer("u1")
    expect(t.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: RUN } }))
    expect(t.findUnique).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: OTHER_RUN } }))
    expect(t.puts[0]!.key).toContain(WS)
    expect(t.puts[0]!.key).not.toContain("33333333")
  })

  it.each([
    ["a finished run", { status: "SUCCEEDED" }],
    ["a canceled run", { status: "CANCELED" }],
    ["a queued run that has not started", { status: "QUEUED" }],
    ["a run past its deadline", { deadlineAt: new Date(Date.now() - 1_000) }],
  ])("refuses %s with 409 and stores nothing", async (_name, override) => {
    const t = setup({ row: { status: "RUNNING", kind: "CHAT", workspaceId: WS, deadlineAt: new Date(Date.now() + 600_000), ...override } })
    await t.upload("u1", PNG)
    expect(await t.answer("u1")).toMatchObject({ status: 409, body: { code: "RUN_NOT_RUNNING" } })
    expect(t.puts).toHaveLength(0)
  })

  it("refuses a run that no longer exists, and a run that is not a chat run", async () => {
    const gone = setup({ row: null })
    await gone.upload("u1", PNG)
    expect((await gone.answer("u1")).status).toBe(409)
    const handoff = setup({ row: { status: "RUNNING", kind: "INTERVIEW", workspaceId: WS, deadlineAt: new Date(Date.now() + 600_000) } })
    await handoff.upload("u1", PNG)
    expect(await handoff.answer("u1")).toMatchObject({ status: 409, body: { code: "IMAGES_NOT_SUPPORTED" } })
    expect(handoff.puts).toHaveLength(0)
  })

  it("decides the type from the bytes, not the sandbox's say-so", async () => {
    const t = setup()
    await t.upload("u1", Buffer.from("<svg onload=alert(1)></svg>"), "evil.png")
    expect(await t.answer("u1")).toMatchObject({ status: 415, body: { code: "UNSUPPORTED_IMAGE" } })
    expect(t.puts).toHaveLength(0)
  })

  it("cleans the filename the way the HTTP route does", async () => {
    const t = setup()
    await t.upload("u1", PNG, "../../etc/pa[ss](wd).png")
    expect((await t.answer("u1")).body.markdown).toMatch(/^!\[passwd\.png\]/)
  })

  it("refuses an unknown kind before buffering anything", async () => {
    const t = setup()
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "document" }, t.send)
    t.handler.onFrame({ t: "mupreq", id: "u2", kind: "../../images" }, t.send)
    expect(await t.answer("u1")).toMatchObject({ status: 400, body: { code: "UNSUPPORTED_UPLOAD" } })
    expect(await t.answer("u2")).toMatchObject({ status: 400 })
    expect(t.handler.inFlight()).toBe(0)
  })

  it("caps the bytes buffered at the limit, as they arrive, and drops the upload", async () => {
    const t = setup({ maxImageBytes: 100 })
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image", name: "big.png" }, t.send)
    t.handler.onFrame({ t: "mupbody", id: "u1", data: b64(Buffer.alloc(60)) }, t.send)
    t.handler.onFrame({ t: "mupbody", id: "u1", data: b64(Buffer.alloc(60)) }, t.send)
    expect(await t.answer("u1")).toMatchObject({ status: 413, body: { code: "IMAGE_TOO_LARGE" } })
    expect(t.handler.inFlight()).toBe(0)
    // The rest of that upload is ignored, not answered a second time or stored.
    const before = t.sent.length
    t.handler.onFrame({ t: "mupbody", id: "u1", data: b64(PNG), end: true }, t.send)
    expect(t.sent).toHaveLength(before)
    expect(t.puts).toHaveLength(0)
  })

  it("accepts exactly the limit and refuses one byte more", async () => {
    const limit = PNG.length + 20
    const ok = setup({ maxImageBytes: limit })
    await ok.upload("u1", Buffer.concat([PNG, Buffer.alloc(20)]), "a.png")
    expect((await ok.answer("u1")).status).toBe(200)
    const over = setup({ maxImageBytes: limit })
    await over.upload("u1", Buffer.concat([PNG, Buffer.alloc(21)]), "a.png")
    expect((await over.answer("u1")).status).toBe(413)
  })

  it("refuses a single oversized frame outright, even as the first one", async () => {
    const t = setup()
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image" }, t.send)
    t.handler.onFrame({ t: "mupbody", id: "u1", data: "A".repeat(600 * 1024), end: true }, t.send)
    expect(await t.answer("u1")).toMatchObject({ status: 413 })
    expect(t.puts).toHaveLength(0)
  })

  it("limits uploads in flight per run, and frees the slot when one is aborted", async () => {
    const t = setup({ maxConcurrent: MAX_CONCURRENT_UPLOADS })
    for (let i = 0; i < MAX_CONCURRENT_UPLOADS; i += 1) t.handler.onFrame({ t: "mupreq", id: `u${i}`, kind: "image" }, t.send)
    t.handler.onFrame({ t: "mupreq", id: "extra", kind: "image" }, t.send)
    expect(await t.answer("extra")).toMatchObject({ status: 429 })
    t.handler.onFrame({ t: "mupabort", id: "u0" }, t.send)
    t.handler.onFrame({ t: "mupreq", id: "again", kind: "image" }, t.send)
    expect(t.sent.find((f) => f.id === "again")).toBeUndefined()
    expect(t.handler.inFlight()).toBe(MAX_CONCURRENT_UPLOADS)
  })

  it("ignores ids that are not safe tokens, bodies for unknown uploads, and a repeated request for a live id", async () => {
    const t = setup()
    t.handler.onFrame({ t: "mupreq", id: "../x", kind: "image" }, t.send)
    t.handler.onFrame({ t: "mupreq", id: "x".repeat(65), kind: "image" }, t.send)
    t.handler.onFrame({ t: "mupreq", id: 5, kind: "image" }, t.send)
    t.handler.onFrame({ t: "mupbody", id: "nope", data: b64(PNG), end: true }, t.send)
    expect(t.sent).toHaveLength(0)
    expect(t.handler.inFlight()).toBe(0)
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image", name: "first.png" }, t.send)
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image", name: "second.png" }, t.send)
    t.handler.onFrame({ t: "mupbody", id: "u1", data: b64(PNG), end: true }, t.send)
    expect((await t.answer("u1")).body.markdown).toMatch(/first\.png/)
  })

  it("answers an unexpected failure with a generic 500, not the internal message", async () => {
    const t = setup()
    const failing = createRunUploadHandler({ runId: RUN, prisma: { agentRun: { findUnique: async () => { throw new Error("connect ECONNREFUSED 10.0.0.5:5432") } } } as Any })
    failing.onFrame({ t: "mupreq", id: "u1", kind: "image" }, t.send)
    failing.onFrame({ t: "mupbody", id: "u1", data: b64(PNG), end: true }, t.send)
    const res = await t.answer("u1")
    expect(res).toMatchObject({ status: 500, body: { code: "UPLOAD_FAILED" } })
    expect(JSON.stringify(res)).not.toContain("ECONNREFUSED")
  })

  it("drops everything in flight when the connection goes away", () => {
    const t = setup()
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image" }, t.send)
    t.handler.abortAll()
    expect(t.handler.inFlight()).toBe(0)
  })
})

describe("run upload handler, bounds", () => {
  it("refuses an oversized frame on its encoded length, before anything is decoded or buffered", async () => {
    const t = setup()
    const decode = vi.spyOn(Buffer, "from")
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image" }, t.send)
    decode.mockClear()
    t.handler.onFrame({ t: "mupbody", id: "u1", data: "A".repeat(MAX_UPLOAD_FRAME_CHARS + 1) }, t.send)
    expect(await t.answer("u1")).toMatchObject({ status: 413, body: { code: "IMAGE_TOO_LARGE" } })
    expect(decode).not.toHaveBeenCalled()
    decode.mockRestore()
  })

  it("refuses a frame that would take the upload past the limit before decoding it", async () => {
    const t = setup({ maxImageBytes: 100 })
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image" }, t.send)
    const decode = vi.spyOn(Buffer, "from")
    decode.mockClear()
    t.handler.onFrame({ t: "mupbody", id: "u1", data: "A".repeat(4_000) }, t.send)
    expect(await t.answer("u1")).toMatchObject({ status: 413 })
    expect(decode).not.toHaveBeenCalled()
    decode.mockRestore()
  })

  it("caps how many frames one upload may use, so a stream of tiny frames cannot grow it without bound", async () => {
    const t = setup({ maxImageBytes: 10 * 1024 * 1024 })
    t.handler.onFrame({ t: "mupreq", id: "u1", kind: "image" }, t.send)
    for (let i = 0; i < MAX_UPLOAD_FRAMES; i += 1) t.handler.onFrame({ t: "mupbody", id: "u1", data: b64(Buffer.from([1])) }, t.send)
    expect(t.sent).toHaveLength(0)
    t.handler.onFrame({ t: "mupbody", id: "u1", data: b64(Buffer.from([1])) }, t.send)
    expect(await t.answer("u1")).toMatchObject({ status: 413 })
    expect(t.handler.inFlight()).toBe(0)
  })

  it("drops an upload that never finishes, tells the sandbox, and frees its slot for the next request", async () => {
    let clock = 1_000_000
    const t = setup({ maxConcurrent: 1, ttlMs: UPLOAD_TTL_MS, now: () => new Date(clock) })
    t.handler.onFrame({ t: "mupreq", id: "stalled", kind: "image" }, t.send)
    t.handler.onFrame({ t: "mupreq", id: "early", kind: "image" }, t.send)
    expect(await t.answer("early")).toMatchObject({ status: 429 })
    clock += UPLOAD_TTL_MS + 1
    t.handler.onFrame({ t: "mupreq", id: "next", kind: "image" }, t.send)
    expect(await t.answer("stalled")).toMatchObject({ status: 408, body: { code: "UPLOAD_TIMED_OUT" } })
    expect(t.sent.find((f) => f.id === "next")).toBeUndefined()
    expect(t.handler.inFlight()).toBe(1)
  })

  it("does not drop an upload that is already being stored when its time is up", async () => {
    let clock = 1_000_000
    const t = setup({ now: () => new Date(clock) })
    await t.upload("u1", PNG)
    clock += UPLOAD_TTL_MS + 1
    t.handler.onFrame({ t: "mupreq", id: "u2", kind: "image" }, t.send)
    expect((await t.answer("u1")).status).not.toBe(408)
  })
})
