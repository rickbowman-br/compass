// @vitest-environment node
/**
 * The run channel's session phase: the real sandbox encoder (scripts/agent/session-channel.ts) against `assembleSessionBody` and
 * `settleRunSession`, over an in-memory event table. Persistence is the HTTP route's own `commitRunSession` (its checks are exercised
 * here for real); only the session store underneath it is mocked.
 */
import { createHash, randomBytes } from "node:crypto"
import { gzipSync } from "node:zlib"
import { beforeEach, describe, expect, it, vi } from "vitest"

const session = vi.hoisted(() => ({
  available: vi.fn(),
  anchor: vi.fn(),
  commit: vi.fn(),
}))
vi.mock("@/lib/agent-session", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/agent-session")>()
  return { ...actual, agentSessionsAvailable: session.available, findRunUserMessageId: session.anchor, commitAgentSession: session.commit }
})

import { settleRunSession } from "@/lib/agent-run-session-channel"
import { assembleSessionBody, harnessOfCommit, isSessionCommit, MAX_SESSION_PIECES, sanitizeSessionPayload, type SessionCommitPayload } from "@/lib/agent-run-session-protocol"
import { MAX_AGENT_SESSION_BYTES } from "@/lib/agent-session"
import { MAX_SESSION_BYTES, encodeSessionForChannel } from "../../scripts/agent/session-channel"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const RUN = "11111111-1111-4111-8111-111111111111"
const CONVERSATION = "33333333-3333-4333-8333-333333333333"
const WS = "22222222-2222-4222-8222-222222222222"
const SESSION_ID = "44444444-4444-4444-8444-444444444444"
const transcript = (bytes = 200_000) => gzipSync(randomBytes(bytes))

type Row = { runId: string; seq: number; type: string; payloadJson: string }
let rows: Row[]
let run: Record<string, unknown> | null
let prisma: Any

const store = (payloads: unknown[], startSeq = 1) => payloads.forEach((payload, i) => rows.push({ runId: RUN, seq: startSeq + i, type: "session", payloadJson: JSON.stringify(payload) }))
const commitOf = (payloads: ReturnType<typeof encodeSessionForChannel>) => payloads.at(-1) as unknown as SessionCommitPayload

beforeEach(() => {
  vi.clearAllMocks()
  rows = []
  run = { id: RUN, status: "RUNNING", kind: "CHAT", conversationId: CONVERSATION, workspaceId: WS, createdAt: new Date(5_000) }
  session.available.mockResolvedValue(true)
  session.anchor.mockResolvedValue("55555555-5555-4555-8555-555555555555")
  session.commit.mockResolvedValue({ committed: true, revision: 3 })
  prisma = {
    agentRunEvent: {
      findMany: vi.fn(async ({ where }: Any) => rows.filter((r) => r.runId === where.runId && r.type === where.type).sort((a, b) => a.seq - b.seq).map((r) => ({ seq: r.seq, payloadJson: r.payloadJson }))),
      updateMany: vi.fn(async ({ where, data }: Any) => {
        const hit = rows.filter((r) => r.runId === where.runId && r.type === where.type && (where.seq?.lt !== undefined ? r.seq < where.seq.lt : r.seq === where.seq))
        for (const r of hit) r.payloadJson = data.payloadJson
        return { count: hit.length }
      }),
    },
    agentRun: { findUnique: vi.fn(async () => run) },
  }
})

describe("encodeSessionForChannel / assembleSessionBody", () => {
  it("round-trips a transcript through pieces far below the event cap", () => {
    const gz = transcript(300_000)
    const payloads = encodeSessionForChannel(gz, SESSION_ID, "up-1")
    expect(payloads.length).toBeGreaterThan(2)
    for (const p of payloads) expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThan(48 * 1024)
    const commit = commitOf(payloads)
    expect(isSessionCommit(commit)).toBe(true)
    expect(commit).toMatchObject({ sessionId: SESSION_ID, chunks: payloads.length - 1, bytes: gz.length, sha256: createHash("sha256").update(gz).digest("hex") })
    // Any order, and another upload's pieces are ignored.
    const other = encodeSessionForChannel(transcript(40_000), SESSION_ID, "up-2")
    const events = [...payloads.slice(0, -1).reverse(), ...other.slice(0, -1)].map((payload) => ({ payload }))
    expect(assembleSessionBody(events, commit).equals(gz)).toBe(true)
  })

  it("a 4 MB transcript, the most the HTTP route takes, fits the piece limit", () => {
    const payloads = encodeSessionForChannel(Buffer.alloc(MAX_AGENT_SESSION_BYTES, 7), SESSION_ID, "up-1")
    expect(payloads.length - 1).toBeLessThanOrEqual(MAX_SESSION_PIECES)
  })

  it("refuses anything incomplete, repeated differently, out of range, or not matching the digest", () => {
    const gz = transcript()
    const payloads = encodeSessionForChannel(gz, SESSION_ID, "up-1")
    const commit = commitOf(payloads)
    const pieces = payloads.slice(0, -1).map((payload) => ({ payload }))
    expect(() => assembleSessionBody(pieces.slice(1), commit)).toThrow(/^session upload is incomplete/)
    const tampered = pieces.map((e, i) => (i === 0 ? { payload: { ...(e.payload as Any), data: Buffer.from("tampered").toString("base64") } } : e))
    expect(() => assembleSessionBody(tampered, commit)).toThrow(/^session upload (size|digest) does not match/)
    expect(() => assembleSessionBody([...pieces, { payload: { ...(pieces[0]!.payload as Any), data: "AAAA" } }], commit)).toThrow(/repeated with different content/)
    expect(() => assembleSessionBody([...pieces, { payload: { ...(pieces[0]!.payload as Any), index: 99 } }], commit)).toThrow(/out of range/)
    expect(() => assembleSessionBody(pieces, { ...commit, chunks: 0 })).toThrow(/invalid piece count/)
    expect(() => assembleSessionBody(pieces, { ...commit, chunks: MAX_SESSION_PIECES + 1 })).toThrow(/invalid piece count/)
    expect(() => assembleSessionBody(pieces, { ...commit, bytes: MAX_AGENT_SESSION_BYTES + 1 })).toThrow(/invalid size/)
    // The same piece twice with the same bytes is a redelivery, not corruption.
    expect(assembleSessionBody([...pieces, pieces[0]!], commit).equals(gz)).toBe(true)
  })
})

describe("settleRunSession", () => {
  it("returns null when the run uploaded nothing, or only pieces with no commit", async () => {
    expect(await settleRunSession(prisma, RUN)).toBeNull()
    store(encodeSessionForChannel(transcript(), SESSION_ID, "up-1").slice(0, -1))
    expect(await settleRunSession(prisma, RUN)).toBeNull()
    expect(session.commit).not.toHaveBeenCalled()
  })

  it("stores the transcript under the RUN's conversation and workspace, anchored to the run's message, and records the outcome", async () => {
    const gz = transcript()
    store(encodeSessionForChannel(gz, SESSION_ID, "up-1"))
    expect(await settleRunSession(prisma, RUN)).toEqual({ committed: true, revision: 3 })
    expect(session.commit).toHaveBeenCalledTimes(1)
    const call = session.commit.mock.calls[0]![0]
    expect(call).toMatchObject({ conversationId: CONVERSATION, workspaceId: WS, sessionId: SESSION_ID, throughMessageId: "55555555-5555-4555-8555-555555555555", harness: "claude" })
    expect(Buffer.from(call.bytes).equals(gz)).toBe(true)
    expect(session.anchor).toHaveBeenCalledWith(prisma, CONVERSATION, new Date(5_000))
    // The content is dropped once settled, and the commit carries the outcome.
    expect(rows.slice(0, -1).every((r) => JSON.parse(r.payloadJson).scrubbed === true)).toBe(true)
    expect(JSON.parse(rows.at(-1)!.payloadJson).outcome).toEqual({ committed: true, revision: 3 })
  })

  it("is idempotent: a settled commit is not stored again", async () => {
    store(encodeSessionForChannel(transcript(), SESSION_ID, "up-1"))
    await settleRunSession(prisma, RUN)
    await settleRunSession(prisma, RUN)
    expect(session.commit).toHaveBeenCalledTimes(1)
  })

  it("never lets a payload pick the conversation or workspace", async () => {
    const payloads = encodeSessionForChannel(transcript(), SESSION_ID, "up-1")
    const forged = { ...commitOf(payloads), conversationId: "99999999-9999-4999-8999-999999999999", workspaceId: "99999999-9999-4999-8999-999999999999", runId: "99999999-9999-4999-8999-999999999999" }
    store([...payloads.slice(0, -1), forged])
    await settleRunSession(prisma, RUN)
    expect(session.commit.mock.calls[0]![0]).toMatchObject({ conversationId: CONVERSATION, workspaceId: WS })
    expect(prisma.agentRun.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: RUN } }))
  })

  it.each([
    ["a run that already finished", { status: "SUCCEEDED" }, "RUN_NOT_RUNNING"],
    ["a canceled run", { status: "CANCELED" }, "RUN_NOT_RUNNING"],
    ["a handoff run, which never resumes", { kind: "INTERVIEW" }, "SESSION_NOT_SUPPORTED"],
  ])("refuses %s and writes nothing", async (_name, override, code) => {
    run = { ...run!, ...override }
    store(encodeSessionForChannel(transcript(), SESSION_ID, "up-1"))
    const outcome = await settleRunSession(prisma, RUN)
    expect(outcome).toMatchObject({ committed: false, failed: true, code })
    expect(session.commit).not.toHaveBeenCalled()
  })

  it("refuses a session id that is not a UUID, and records it rather than retrying forever", async () => {
    store(encodeSessionForChannel(transcript(), "../../escape", "up-1"))
    expect(await settleRunSession(prisma, RUN)).toMatchObject({ committed: false, failed: true, code: "INVALID_SESSION_ID" })
    expect(session.commit).not.toHaveBeenCalled()
  })

  it("records a torn upload as a failed outcome (it will fail the same way every time) and leaves the stored session alone", async () => {
    const payloads = encodeSessionForChannel(transcript(), SESSION_ID, "up-1")
    store([...payloads.slice(1)])
    expect(await settleRunSession(prisma, RUN)).toMatchObject({ committed: false, failed: true })
    expect(session.commit).not.toHaveBeenCalled()
  })

  it("a transcript that the store calls stale or invalid is an outcome, not an error", async () => {
    store(encodeSessionForChannel(transcript(), SESSION_ID, "up-1"))
    session.commit.mockResolvedValue({ committed: false, reason: "STALE" })
    expect(await settleRunSession(prisma, RUN)).toEqual({ committed: false, code: "STALE", failed: false })
  })

  it("rethrows an unexpected failure without recording it, so the next call retries", async () => {
    store(encodeSessionForChannel(transcript(), SESSION_ID, "up-1"))
    session.commit.mockRejectedValueOnce(new Error("blob store unavailable"))
    await expect(settleRunSession(prisma, RUN)).rejects.toThrow("blob store unavailable")
    expect(JSON.parse(rows.at(-1)!.payloadJson).outcome).toBeUndefined()
    expect(await settleRunSession(prisma, RUN)).toEqual({ committed: true, revision: 3 })
  })

  it("does nothing when sessions are unavailable (the migration is not applied)", async () => {
    session.available.mockResolvedValue(false)
    store(encodeSessionForChannel(transcript(), SESSION_ID, "up-1"))
    expect(await settleRunSession(prisma, RUN)).toMatchObject({ committed: false, code: "SESSIONS_UNAVAILABLE" })
    expect(session.commit).not.toHaveBeenCalled()
  })
})

describe("session phase, fail-safe and bounded", () => {
  it("keeps the sandbox's upload cap equal to the cap the app enforces", () => {
    expect(MAX_SESSION_BYTES).toBe(MAX_AGENT_SESSION_BYTES)
  })

  it("refuses to encode a transcript the app would certainly reject", () => {
    expect(() => encodeSessionForChannel(Buffer.alloc(MAX_SESSION_BYTES + 1), SESSION_ID, "up-1")).toThrow(/too large/)
    expect(() => encodeSessionForChannel(Buffer.alloc(MAX_SESSION_BYTES), SESSION_ID, "up-1")).not.toThrow()
  })

  it("removes an outcome the sandbox supplied, and nothing else", () => {
    const commit = commitOf(encodeSessionForChannel(transcript(1_000), SESSION_ID, "up-1"))
    expect(sanitizeSessionPayload({ ...commit, outcome: { committed: true, revision: 99 } })).toEqual(commit)
    const piece = { kind: "session", id: "u", part: "data", index: 0, data: "AA==" }
    expect(sanitizeSessionPayload(piece)).toBe(piece)
    expect(sanitizeSessionPayload(null)).toBeNull()
    expect(sanitizeSessionPayload([1])).toEqual([1])
  })

  it("reads the harness a commit names, and falls back to claude for anything unknown", () => {
    expect(harnessOfCommit({ harness: "opencode" })).toBe("opencode")
    expect(harnessOfCommit({ harness: "antigravity" })).toBe("antigravity")
    expect(harnessOfCommit({})).toBe("claude")
    expect(harnessOfCommit({ harness: "../../etc" as Any })).toBe("claude")
  })

  it("stores a transcript under the harness its commit names", async () => {
    store(encodeSessionForChannel(transcript(), SESSION_ID, "up-1", "opencode"))
    await settleRunSession(prisma, RUN)
    expect(session.commit.mock.calls[0]![0]).toMatchObject({ harness: "opencode" })
  })

  it("falls back to claude when a forged commit names a harness that does not exist", async () => {
    const payloads = encodeSessionForChannel(transcript(), SESSION_ID, "up-1")
    store([...payloads.slice(0, -1), { ...commitOf(payloads), harness: "../../etc/passwd" }])
    await settleRunSession(prisma, RUN)
    expect(session.commit.mock.calls[0]![0]).toMatchObject({ harness: "claude" })
  })

  it("never stores anything from a commit that arrived with a prefilled outcome, once the app has stripped it", async () => {
    const payloads = encodeSessionForChannel(transcript(), SESSION_ID, "up-1")
    const forged = sanitizeSessionPayload({ ...commitOf(payloads), outcome: { committed: true, revision: 99 } })
    store([...payloads.slice(0, -1), forged])
    expect(await settleRunSession(prisma, RUN)).toEqual({ committed: true, revision: 3 })
    expect(session.commit).toHaveBeenCalledTimes(1)
  })
})
