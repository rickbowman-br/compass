// @vitest-environment node
/**
 * The session phase over the run channel, end to end minus the sandbox and the Next server: the REAL encoder and SocketRunReporter -> the
 * REAL run server (unix socket, WebSocket) -> the REAL tailer + `settleRunSession` (over an in-memory Prisma stand-in). Only the session
 * store underneath the HTTP route's own `commitRunSession` is mocked. Nothing here touches HTTP.
 */
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RunChannelTailer, type ChannelEvent, type RunChannelStore, type TerminalOutcome } from "@/lib/agent-run-channel"
import { createPrismaRunChannelStore } from "@/lib/agent-run-channel-store"
import { SocketRunReporter } from "../../scripts/agent/socket-reporter"
import { encodeSessionForChannel } from "../../scripts/agent/session-channel"
import { createRunServer } from "../../scripts/sandbox/run-server.mjs"

const session = vi.hoisted(() => ({ available: vi.fn(), anchor: vi.fn(), commit: vi.fn() }))
vi.mock("@/lib/agent-session", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/agent-session")>()
  return { ...actual, agentSessionsAvailable: session.available, findRunUserMessageId: session.anchor, commitAgentSession: session.commit }
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const SECRET = "s".repeat(40)
const RUN = "11111111-2222-4333-8444-555555555555"
const WS = "22222222-2222-4222-8222-222222222222"
const CONVERSATION = "33333333-3333-4333-8333-333333333333"
const SESSION_ID = "44444444-4444-4444-8444-444444444444"

type Row = { runId: string; seq: number; type: string; payloadJson: string }
let dir: string
let server: ReturnType<typeof createRunServer>
let tailer: RunChannelTailer | undefined
let tailerDone: Promise<unknown> | undefined
let reporter: SocketRunReporter
let rows: Row[]
let finalized: TerminalOutcome[]
let order: string[]

const until = async (cond: () => boolean, ms = 5000) => {
  const start = Date.now()
  while (!cond() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 10))
  if (!cond()) throw new Error("timed out waiting")
}

/** Just enough of Prisma for the settler: the run row and the event table. */
function fakePrisma() {
  return {
    agentRun: { findUnique: vi.fn(async () => ({ id: RUN, status: "RUNNING", kind: "CHAT", conversationId: CONVERSATION, workspaceId: WS, createdAt: new Date(5_000) })) },
    agentRunEvent: {
      findMany: vi.fn(async ({ where }: Any) => rows.filter((r) => r.runId === where.runId && r.type === where.type).sort((a, b) => a.seq - b.seq).map((r) => ({ seq: r.seq, payloadJson: r.payloadJson }))),
      updateMany: vi.fn(async ({ where, data }: Any) => {
        const hit = rows.filter((r) => r.runId === where.runId && r.type === where.type && (where.seq?.lt !== undefined ? r.seq < where.seq.lt : r.seq === where.seq))
        for (const r of hit) r.payloadJson = data.payloadJson
        return { count: hit.length }
      }),
    },
  } as Any
}

class Store implements RunChannelStore {
  async claim() { return { epoch: 1 } }
  async renew() { return true }
  async release() {}
  async lastSeq() { return 0 }
  async runState() { return { status: "RUNNING" } }
  async append(_r: string, batch: ChannelEvent[]) {
    for (const e of batch) rows.push({ runId: RUN, seq: e.seq, type: e.type, payloadJson: JSON.stringify(e.payload) })
  }
  async heartbeat() {}
  async finalize(_r: string, outcome: TerminalOutcome) { order.push("finalize"); finalized.push(outcome) }
  async listAdoptable() { return [] }
  settleSession = (runId: string) => createPrismaRunChannelStore(fakePrisma()).settleSession!(runId)
}

async function start() {
  dir = mkdtempSync(path.join(tmpdir(), "sessions-"))
  rows = []; finalized = []; order = []
  session.available.mockResolvedValue(true)
  session.anchor.mockResolvedValue("55555555-5555-4555-8555-555555555555")
  session.commit.mockImplementation(async () => (order.push("commit"), { committed: true, revision: 1 }))
  server = createRunServer({ secret: () => SECRET, port: 0, host: "127.0.0.1", socketPath: path.join(dir, "run.sock"), logDir: path.join(dir, "runs"), heartbeatMs: 60_000, allowUnprotectedSocket: true })
  await server.start()
  tailer = new RunChannelTailer({
    runId: RUN, ownerId: "a", store: new Store(),
    getEndpoint: async () => ({ url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/run`, headers: { "x-sandbox-secret": SECRET } }),
    renewMs: 100, flushMs: 5, cancelPollMs: 100, silenceMs: 5_000, backoffMs: [10, 20], leaseMs: 5_000,
  })
  tailerDone = tailer.run()
  tailerDone.catch(() => {})
  await until(() => !!server.runs.get(RUN)?.conn)
  reporter = new SocketRunReporter(RUN, path.join(dir, "run.sock"), () => {})
  reporter.start()
}

afterEach(async () => {
  tailer?.stop()
  await Promise.race([tailerDone, new Promise((r) => setTimeout(r, 500))]).catch(() => {})
  tailer = undefined
  await server?.stop().catch(() => {})
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => vi.clearAllMocks())

describe("the session transcript over the run channel", () => {
  it("carries a multi-piece transcript to the app, which stores it before the run is finalized", async () => {
    await start()
    const gz = gzipSync(randomBytes(400_000))
    for (const payload of encodeSessionForChannel(gz, SESSION_ID, "up-1")) reporter.enqueue("session", payload)
    await reporter.finish("result", { text: "Done." })
    await until(() => finalized.length === 1)
    expect(session.commit).toHaveBeenCalledTimes(1)
    const call = session.commit.mock.calls[0]![0]
    expect(call).toMatchObject({ conversationId: CONVERSATION, workspaceId: WS, sessionId: SESSION_ID, harness: "claude" })
    expect(Buffer.from(call.bytes).equals(gz)).toBe(true)
    expect(order).toEqual(["commit", "finalize"])
    expect(finalized[0]).toMatchObject({ status: "SUCCEEDED", text: "Done." })
  })

  it("leaves the stored session alone when the transcript arrives torn, and still finalizes the run", async () => {
    await start()
    const payloads = encodeSessionForChannel(gzipSync(randomBytes(300_000)), SESSION_ID, "up-1")
    // The first piece never arrives, as if the reporter's backlog had overflowed.
    for (const payload of payloads.slice(1)) reporter.enqueue("session", payload)
    await reporter.finish("result", { text: "Done." })
    await until(() => finalized.length === 1)
    expect(session.commit).not.toHaveBeenCalled()
    expect(finalized[0]).toMatchObject({ status: "SUCCEEDED", text: "Done." })
  })

  it("does not accept a commit whose outcome the sandbox filled in", async () => {
    await start()
    const gz = gzipSync(randomBytes(50_000))
    const payloads = encodeSessionForChannel(gz, SESSION_ID, "up-1") as Any[]
    payloads[payloads.length - 1] = { ...payloads[payloads.length - 1], outcome: { committed: true, revision: 99 } }
    for (const payload of payloads) reporter.enqueue("session", payload)
    await reporter.finish("result", { text: "Done." })
    await until(() => finalized.length === 1)
    // Had the forged outcome been believed, nothing would have been stored.
    expect(session.commit).toHaveBeenCalledTimes(1)
  })
})
