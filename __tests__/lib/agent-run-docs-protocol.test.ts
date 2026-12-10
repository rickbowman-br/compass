// @vitest-environment node
/**
 * The docs phase's wire format: the sandbox encoder (scripts/agent/docs-channel.ts, the real file the sandbox runs) against the
 * app's reassembly (lib/agent-run-docs-protocol.ts), including through the REAL run server, whose per-event cap would replace
 * an oversized event with a marker.
 */
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import WebSocket from "ws"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MAX_DOCS_BODY_BYTES, assembleDocsBody, isDocsCommit, sanitizeDocsPayload, type DocsCommitPayload } from "@/lib/agent-run-docs-protocol"
import { MAX_COMPRESSED_DOCS_BYTES, encodeDocsForChannel } from "../../scripts/agent/docs-channel"
import { SocketRunReporter } from "../../scripts/agent/socket-reporter"
import { createRunServer } from "../../scripts/sandbox/run-server.mjs"

const asEvents = (payloads: unknown[]) => payloads.map((payload) => ({ payload }))
const commitOf = (payloads: unknown[]) => payloads[payloads.length - 1] as DocsCommitPayload

function bigBody(files: number, bytesEach: number) {
  return {
    manifest: { runId: "r", workspaceId: "w", entries: [], signature: "0".repeat(64) },
    // Random hex does not compress: this is the worst case for piece count.
    files: Array.from({ length: files }, (_, i) => ({ path: `Doc ${i}`, frontmatterDocId: `id-${i}`, content: randomBytes(bytesEach / 2).toString("hex") })),
    incomplete: false,
    deletedPaths: ["Gone"],
  }
}

describe("docs channel encoding", () => {
  it("keeps the sandbox's upload cap equal to the cap the app enforces", () => {
    expect(MAX_COMPRESSED_DOCS_BYTES).toBe(MAX_DOCS_BODY_BYTES)
  })

  it("refuses to encode a body the app would certainly reject", () => {
    // Random hex does not compress, so this stays above the cap after gzip.
    const huge = bigBody(1, MAX_DOCS_BODY_BYTES * 2)
    expect(() => encodeDocsForChannel(huge, "upload-1")).toThrow(/too large/)
  })

  it("round-trips a small body as one piece plus a commit", () => {
    const body = { manifest: { entries: [] }, files: [{ path: "A", frontmatterDocId: null, content: "hello" }], incomplete: false, deletedPaths: [] }
    const payloads = encodeDocsForChannel(body, "upload-1")
    expect(payloads).toHaveLength(2)
    expect(isDocsCommit(payloads[1])).toBe(true)
    expect(assembleDocsBody(asEvents(payloads), commitOf(payloads))).toEqual(body)
  })

  it("splits a large, incompressible body into many pieces that each fit the event cap, and reassembles them in any order", () => {
    const body = bigBody(40, 50_000)
    const payloads = encodeDocsForChannel(body, "upload-1")
    expect(payloads.length).toBeGreaterThan(10)
    for (const payload of payloads) expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(48 * 1024)
    expect(assembleDocsBody(asEvents([...payloads].reverse()), commitOf(payloads))).toEqual(body)
  })

  it("refuses an upload with a piece missing", () => {
    const payloads = encodeDocsForChannel(bigBody(5, 50_000), "upload-1")
    expect(() => assembleDocsBody(asEvents(payloads.filter((_, i) => i !== 1)), commitOf(payloads))).toThrow(/incomplete/)
  })

  it("refuses an upload whose bytes were altered", () => {
    const payloads = encodeDocsForChannel(bigBody(5, 50_000), "upload-1")
    const tampered = payloads.map((p, i) => (i === 0 && p.part === "data" ? { ...p, data: Buffer.from(randomBytes(30_000)).toString("base64") } : p))
    expect(() => assembleDocsBody(asEvents(tampered), commitOf(tampered))).toThrow(/digest|docs upload/)
  })

  it("refuses a commit that does not match the files it claims", () => {
    const payloads = encodeDocsForChannel(bigBody(3, 1_000), "upload-1")
    expect(() => assembleDocsBody(asEvents(payloads), { ...commitOf(payloads), files: 99 })).toThrow(/file count/)
  })

  it("ignores pieces from another upload", () => {
    const a = encodeDocsForChannel(bigBody(3, 1_000), "upload-a")
    const b = encodeDocsForChannel(bigBody(3, 1_000), "upload-b")
    const body = assembleDocsBody(asEvents([...b.slice(0, -1), ...a]), commitOf(a)) as { files: unknown[] }
    expect(body.files).toHaveLength(3)
  })

  it("rejects absurd piece counts and sizes before allocating anything", () => {
    const commit = commitOf(encodeDocsForChannel(bigBody(1, 100), "u"))
    expect(() => assembleDocsBody([], { ...commit, chunks: 100_000 })).toThrow(/piece count/)
    expect(() => assembleDocsBody([], { ...commit, bytes: 50 * 1024 * 1024 })).toThrow(/size/)
  })
})

describe("docs events through the real SocketRunReporter and run server", () => {
  const SECRET = "s".repeat(40)
  const RUN = "run-docs-channel-0001"
  let dir: string
  let server: ReturnType<typeof createRunServer>
  const clients: WebSocket[] = []
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "docs-channel-"))
    server = createRunServer({ secret: () => SECRET, port: 0, host: "127.0.0.1", socketPath: path.join(dir, "run.sock"), logDir: path.join(dir, "runs"), heartbeatMs: 60_000, allowUnprotectedSocket: true })
    await server.start()
  })
  afterEach(async () => {
    for (const c of clients.splice(0)) c.terminate()
    await server.stop().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  })

  it("delivers every piece intact (none replaced by the truncation marker) and flush() reports the hand-over", async () => {
    const reporter = new SocketRunReporter(RUN, path.join(dir, "run.sock"), () => {})
    reporter.start()
    const body = bigBody(60, 40_000)
    const payloads = encodeDocsForChannel(body, "upload-1")
    for (const payload of payloads) reporter.enqueue("docs", payload)
    expect(await reporter.flush()).toBe(true)

    const received: { seq: number; type: string; payload: unknown }[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/run?runId=${RUN}&epoch=1&from=0`, { headers: { "x-sandbox-secret": SECRET } })
    clients.push(ws)
    ws.on("message", (d) => {
      const frame = JSON.parse(d.toString())
      if (frame.t === "ev") received.push(frame)
    })
    const started = Date.now()
    while (received.length < payloads.length && Date.now() - started < 4_000) await new Promise((r) => setTimeout(r, 10))

    expect(received).toHaveLength(payloads.length)
    expect(received.every((e) => e.type === "docs" && !(e.payload as { truncated?: boolean }).truncated)).toBe(true)
    expect(assembleDocsBody(received, commitOf(received.map((e) => e.payload)))).toEqual(body)
  })
})

describe("sanitizeDocsPayload", () => {
  const commit = { kind: "docs", id: "u", part: "commit", chunks: 1, bytes: 1, sha256: "x", files: 0 }

  it("removes an outcome the sandbox supplied, and nothing else", () => {
    expect(sanitizeDocsPayload({ ...commit, outcome: { notice: "forged" } })).toEqual(commit)
  })

  it("returns payloads without an outcome as they are", () => {
    const piece = { kind: "docs", id: "u", part: "data", index: 0, data: "AA==" }
    expect(sanitizeDocsPayload(piece)).toBe(piece)
    expect(sanitizeDocsPayload(null)).toBeNull()
    expect(sanitizeDocsPayload("text")).toBe("text")
    expect(sanitizeDocsPayload([1])).toEqual([1])
  })
})
