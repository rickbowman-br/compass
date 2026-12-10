// @vitest-environment node
/**
 * show_image over the run channel, end to end minus the sandbox and the Next server: the REAL agent-side SocketRunReporter -> the REAL
 * run server (unix socket, WebSocket) -> the REAL tailer + upload handler (over an in-memory Prisma stand-in and a fake object store).
 * Nothing here touches HTTP: that the Compass origin is unreachable is the point.
 */
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_IMAGE_MAX_BYTES } from "@/lib/agent-image-callback"
import { RunChannelTailer, type RunChannelStore } from "@/lib/agent-run-channel"
import { createRunUploadHandler } from "@/lib/agent-run-upload-channel"
import { SocketRunReporter } from "../../scripts/agent/socket-reporter"
import { createRunServer } from "../../scripts/sandbox/run-server.mjs"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const SECRET = "s".repeat(40)
const RUN = "11111111-2222-4333-8444-555555555555"
const WS = "22222222-2222-4222-8222-222222222222"
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const png = (size: number) => Buffer.concat([PNG_HEAD, randomBytes(Math.max(0, size - PNG_HEAD.length))])

class Store implements RunChannelStore {
  async claim() { return { epoch: 1 } }
  async renew() { return true }
  async release() {}
  async lastSeq() { return 0 }
  async runState() { return { status: "RUNNING" } }
  async append() {}
  async heartbeat() {}
  async finalize() {}
  async listAdoptable() { return [] }
}

let dir: string
let server: ReturnType<typeof createRunServer>
let tailer: RunChannelTailer | undefined
let tailerDone: Promise<unknown> | undefined
let reporter: SocketRunReporter
let runRow: Record<string, unknown> | null
let puts: { key: string; bytes: Uint8Array }[]

const until = async (cond: () => boolean, ms = 5000) => {
  const start = Date.now()
  while (!cond() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 10))
  if (!cond()) throw new Error("timed out waiting")
}

async function start() {
  dir = mkdtempSync(path.join(tmpdir(), "uploads-"))
  puts = []
  runRow = { id: RUN, status: "RUNNING", kind: "CHAT", workspaceId: WS, deadlineAt: new Date(Date.now() + 600_000) }
  server = createRunServer({ secret: () => SECRET, port: 0, host: "127.0.0.1", socketPath: path.join(dir, "run.sock"), logDir: path.join(dir, "runs"), heartbeatMs: 60_000, allowUnprotectedSocket: true })
  await server.start()
  const prisma = { agentRun: { findUnique: vi.fn(async () => runRow), findFirst: vi.fn(async () => ({ agentId: null })) } } as Any
  const storage = () => ({ put: vi.fn(async (key: string, bytes: Uint8Array) => (puts.push({ key, bytes }), { pathname: key })) })
  tailer = new RunChannelTailer({
    runId: RUN,
    ownerId: "a",
    store: new Store(),
    uploadGateway: createRunUploadHandler({ runId: RUN, prisma, storage: storage as Any }),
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

describe("show_image over the run channel", () => {
  it("carries a multi-piece screenshot to the app and brings the markdown back", async () => {
    await start()
    const bytes = png(700_000)
    const result = await reporter.upload("image", "dashboard.png", bytes)
    expect(result.status).toBe(200)
    expect(result.body.markdown).toMatch(/^!\[dashboard\.png\]\(\/api\/docs\/images\/.+\)$/)
    expect(puts).toHaveLength(1)
    expect(puts[0]!.key).toContain(WS)
    expect(Buffer.from(puts[0]!.bytes).equals(bytes)).toBe(true)
  })

  it("accepts an image at the limit and refuses one a byte over, without sending it", async () => {
    await start()
    expect((await reporter.upload("image", "max.png", png(AGENT_IMAGE_MAX_BYTES))).status).toBe(200)
    const over = await reporter.upload("image", "over.png", png(AGENT_IMAGE_MAX_BYTES + 1))
    expect(over).toMatchObject({ status: 413, body: { code: "IMAGE_TOO_LARGE" } })
    expect(puts).toHaveLength(1)
  }, 30_000)

  it("answers 409 once the run is no longer running, and stores nothing", async () => {
    await start()
    runRow = { ...runRow!, status: "CANCELED" }
    expect(await reporter.upload("image", "late.png", png(1_000))).toMatchObject({ status: 409, body: { code: "RUN_NOT_RUNNING" } })
    expect(puts).toHaveLength(0)
  })

  it("refuses bytes that are not an image, whatever the name claims", async () => {
    await start()
    expect(await reporter.upload("image", "photo.png", Buffer.from("#!/bin/sh\nrm -rf /\n"))).toMatchObject({ status: 415, body: { code: "UNSUPPORTED_IMAGE" } })
    expect(puts).toHaveLength(0)
  })

  it("answers two uploads in flight to the right callers", async () => {
    await start()
    const [a, b] = await Promise.all([reporter.upload("image", "a.png", png(300_000)), reporter.upload("image", "b.png", png(250_000))])
    expect(a.body.markdown).toMatch(/\[a\.png\]/)
    expect(b.body.markdown).toMatch(/\[b\.png\]/)
    expect(puts).toHaveLength(2)
  })

  it("fails cleanly (a status, not a hang or a throw) when the app is not connected", async () => {
    await start()
    tailer!.stop()
    await Promise.race([tailerDone, new Promise((r) => setTimeout(r, 500))]).catch(() => {})
    await until(() => !server.runs.get(RUN)?.conn)
    expect((await reporter.upload("image", "x.png", png(1_000))).status).toBe(503)
    expect(puts).toHaveLength(0)
  })
})
