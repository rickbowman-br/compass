// @vitest-environment node
/**
 * The agent-side half (scripts/agent/socket-reporter.ts) against the REAL run server: events reach the replay log with their
 * seq, a cancel from the app reaches the agent process, and a dropped socket does not lose an event.
 */
import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import WebSocket from "ws"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { AGENT_IMAGE_MAX_BYTES } from "@/lib/agent-image-callback"
import { MAX_UPLOAD_BYTES, SocketRunReporter } from "../../scripts/agent/socket-reporter"
import { createRunServer } from "../../scripts/sandbox/run-server.mjs"

const SECRET = "s".repeat(40)
const RUN = "run-socket-reporter-0001"
let dir: string
let server: ReturnType<typeof createRunServer>
const clients: WebSocket[] = []
const until = async (cond: () => boolean, ms = 3000) => {
  const t = Date.now()
  while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 10))
  if (!cond()) throw new Error("timed out waiting")
}
const notes: string[] = []
const reporter = () => new SocketRunReporter(RUN, path.join(dir, "run.sock"), (m) => notes.push(m))

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "socket-reporter-"))
  notes.length = 0
  server = createRunServer({ secret: () => SECRET, port: 0, host: "127.0.0.1", socketPath: path.join(dir, "run.sock"), logDir: path.join(dir, "runs"), heartbeatMs: 60_000, allowUnprotectedSocket: true })
  await server.start()
})
afterEach(async () => {
  for (const c of clients.splice(0)) c.terminate()
  await server.stop().catch(() => {})
  rmSync(dir, { recursive: true, force: true })
})

function app() {
  const frames: Record<string, unknown>[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/run?runId=${RUN}&epoch=1&from=0`, { headers: { "x-sandbox-secret": SECRET } })
  clients.push(ws)
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())))
  return { ws, frames }
}

describe("SocketRunReporter", () => {
  it("numbers events from 1 and delivers them in order, ending with the terminal event", async () => {
    const r = reporter()
    r.start()
    r.enqueue("status", { phase: "running" })
    r.enqueue("agent", { type: "assistant" })
    await r.finish("result", { text: "done" })
    const { frames } = app()
    await until(() => frames.filter((f) => f.t === "ev").length === 3)
    expect(frames.filter((f) => f.t === "ev").map((f) => [f.seq, f.type])).toEqual([[1, "status"], [2, "agent"], [3, "result"]])
  })

  it("passes events to a connected app as they happen", async () => {
    const r = reporter()
    r.start()
    const { frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    r.enqueue("agent", { n: 1 })
    await until(() => frames.some((f) => f.t === "ev"))
    expect(frames.find((f) => f.t === "ev")).toMatchObject({ seq: 1, type: "agent", payload: { n: 1 } })
    await r.finish("result", { text: "x" })
  })

  it("replaces an oversize payload with the marker object, like the HTTP reporter", async () => {
    const r = reporter()
    r.start()
    r.enqueue("agent", { text: "x".repeat(200_000) })
    await r.flush()
    expect(JSON.parse(server.runs.get(RUN)!.events[0]!.line).payload).toMatchObject({ truncated: true, type: "agent" })
    await r.finish("result", {})
  })

  it("sets canceledStatus when the app cancels, and then does not report a result", async () => {
    const r = reporter()
    r.start()
    const { ws, frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    ws.send(JSON.stringify({ t: "cancel", reason: "canceled" }))
    await until(() => r.canceledStatus !== undefined)
    expect(r.canceledStatus).toMatch(/^CANCELED/)
    await r.finish("result", { text: "late" })
    expect(notes.join(" ")).toContain("already terminal")
    expect([...server.runs.get(RUN)!.events].some((e: { line: string }) => e.line.includes("late"))).toBe(false)
  })

  it("calls onCancel once, so the entry script can abort in-flight work instead of waiting for its next checkpoint", async () => {
    const r = reporter()
    let calls = 0
    r.onCancel = () => { calls += 1 }
    r.start()
    const { ws, frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    ws.send(JSON.stringify({ t: "cancel", reason: "canceled" }))
    ws.send(JSON.stringify({ t: "cancel", reason: "canceled again" }))
    await until(() => calls >= 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(calls).toBe(1)
    expect(r.canceledStatus).toBe("CANCELED (canceled)")
  })

  it("survives an onCancel that throws", async () => {
    const r = reporter()
    r.onCancel = () => { throw new Error("boom") }
    r.start()
    const { ws, frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    ws.send(JSON.stringify({ t: "cancel", reason: "x" }))
    await until(() => r.canceledStatus !== undefined)
    expect(r.canceledStatus).toMatch(/^CANCELED/)
  })

  it("does not lose an event when the run server is not up yet or the socket drops", async () => {
    const r = reporter()
    r.start()
    r.enqueue("agent", { n: 1 })
    await r.flush()
    // drop the agent-process connection from the server side
    for (const p of server.runs.get(RUN)!.publishers) p.destroy()
    r.enqueue("agent", { n: 2 })
    r.enqueue("agent", { n: 3 })
    await r.finish("result", { text: "ok" })
    await until(() => (server.runs.get(RUN)?.lastSeq ?? 0) === 4)
    expect(server.runs.get(RUN)!.events.map((e: { seq: number }) => e.seq)).toEqual([1, 2, 3, 4])
  })

  it("delivers a cancel the app sent before this reporter connected", async () => {
    const { ws, frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    ws.send(JSON.stringify({ t: "cancel", reason: "early" }))
    await until(() => server.runs.get(RUN)?.cancelRequested === "early")
    const r = reporter()
    r.start()
    await until(() => r.canceledStatus !== undefined)
    expect(r.canceledStatus).toBe("CANCELED (early)")
  })

  it("keeps working while the run server rejects events after a terminal one", async () => {
    const r = reporter()
    r.start()
    await r.finish("result", { text: "done" })
    expect(server.publish(RUN, 2, "agent", {})).toBe(false)
    expect(server.runs.get(RUN)!.lastSeq).toBe(1)
  })

  it("bounds the backlog while disconnected, never dropping the terminal event", async () => {
    const r = new SocketRunReporter(RUN, path.join(dir, "missing.sock"), (m) => notes.push(m))
    for (let i = 0; i < 6000; i++) r.enqueue("agent", { i })
    r.enqueue("result", { done: true })
    const held = (r as unknown as { unconfirmed: { seq: number; type: string }[] }).unconfirmed
    expect(held.length).toBeLessThanOrEqual(5000)
    expect(held[held.length - 1]).toMatchObject({ type: "result" })
    expect(notes.filter((m) => m.includes("backlog too large"))).toHaveLength(1)
  })

  it("rate-limits the disconnected log line instead of logging every reconnect", async () => {
    const own: string[] = [] // not the shared `notes`: reporters left over from earlier tests may still be logging into it
    const r = new SocketRunReporter(RUN, path.join(dir, "missing.sock"), (m) => own.push(m))
    r.start()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    ;(r as unknown as { close: () => void }).close()
    expect(own.filter((m) => m.startsWith("run socket:"))).toHaveLength(1)
  })


  it("upload(): resolves with the app's answer, and a dropped connection resolves it as a 503 instead of leaving the caller waiting", async () => {
    const r = reporter()
    r.start()
    const { ws, frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    const answered = r.upload("image", "a.png", Buffer.from("abc"))
    await until(() => frames.some((f) => f.t === "mupbody" && f.end === true))
    ws.send(JSON.stringify({ t: "mupres", id: frames.find((f) => f.t === "mupreq")!.id, status: 200, body: { markdown: "![a](/x)" } }))
    expect(await answered).toEqual({ status: 200, body: { markdown: "![a](/x)" } })

    const dropped = r.upload("image", "b.png", Buffer.from("abc"))
    dropped.catch(() => {})
    await until(() => frames.filter((f) => f.t === "mupreq").length === 2)
    for (const p of server.runs.get(RUN)!.publishers) p.destroy()
    expect(await dropped).toMatchObject({ status: 503 })
    await r.finish("result", { text: "ok" })
  })

  it("upload(): sends the pieces in order under one id, an empty file as a single ended piece", async () => {
    const r = reporter()
    r.start()
    const { frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    void r.upload("image", "big.png", Buffer.alloc(250 * 1024, 1)).catch(() => {})
    await until(() => frames.some((f) => f.t === "mupbody" && f.end === true))
    const bodies = frames.filter((f) => f.t === "mupbody")
    expect(bodies).toHaveLength(3)
    expect(bodies.map((f) => f.end)).toEqual([false, false, true])
    expect(new Set(frames.filter((f) => String(f.t).startsWith("mup")).map((f) => f.id)).size).toBe(1)
    expect(Buffer.concat(bodies.map((f) => Buffer.from(f.data as string, "base64"))).length).toBe(250 * 1024)
    void r.upload("image", "empty.png", Buffer.alloc(0)).catch(() => {})
    await until(() => frames.filter((f) => f.t === "mupbody").length === 4)
    expect(frames.filter((f) => f.t === "mupbody")[3]).toMatchObject({ data: "", end: true })
    await r.finish("result", { text: "ok" })
  })

  it("upload(): refuses an unknown kind and an image over the app's limit without sending a byte", async () => {
    const r = reporter()
    r.start()
    const { frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    expect(await r.upload("session", "x", Buffer.from("x"))).toMatchObject({ status: 400, body: { code: "UNSUPPORTED_UPLOAD" } })
    expect(await r.upload("image", "huge.png", { byteLength: MAX_UPLOAD_BYTES + 1 } as Uint8Array)).toMatchObject({ status: 413, body: { code: "IMAGE_TOO_LARGE" } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(frames.filter((f) => String(f.t).startsWith("mup"))).toHaveLength(0)
    await r.finish("result", { text: "ok" })
  })

  it("upload(): its size cap is the one the app enforces", () => {
    expect(MAX_UPLOAD_BYTES).toBe(AGENT_IMAGE_MAX_BYTES)
  })
})
