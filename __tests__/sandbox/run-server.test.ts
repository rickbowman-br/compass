// @vitest-environment node
/**
 * The run channel's server half (scripts/sandbox/run-server.mjs, wire protocol v1 as documented in lib/agent-run-channel.ts), run
 * for real: a WebSocket client plays the Compass app and a unix-socket client plays the agent process. What a real sandbox adds
 * (the network edge, the root-owned socket, the unprivileged user) is checked against a real sandbox, not here.
 */
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import WebSocket from "ws"
import { CLOSE, createRunServer } from "../../scripts/sandbox/run-server.mjs"

const SECRET = "s".repeat(40)
const RUN = "run-aaaaaaaa-0001"
type Server = ReturnType<typeof createRunServer>
const portOf = (s: Server): number => (s.address() as import("node:net").AddressInfo).port
type Frame = { v: number; t: string; [k: string]: unknown }

let dir: string
let server: Server
let sockets: net.Socket[] = []
let clients: WebSocket[] = []

function make(over: Record<string, unknown> = {}): Server {
  return createRunServer({ secret: () => SECRET, port: 0, host: "127.0.0.1", socketPath: path.join(dir, "run.sock"), logDir: path.join(dir, "runs"), heartbeatMs: 60_000, allowUnprotectedSocket: true, ...over })
}
const url = (runId = RUN, epoch = 1, from = 0) => `ws://127.0.0.1:${portOf(server)}/run?runId=${runId}&epoch=${epoch}&from=${from}`

/** Connects as the app and collects frames and the close. */
function app(runId = RUN, epoch = 1, from = 0, secret: string | null = SECRET) {
  const frames: Frame[] = []
  const state: { closed: { code: number; reason: string } | null } = { closed: null }
  const ws = new WebSocket(url(runId, epoch, from), { headers: secret ? { "x-sandbox-secret": secret } : {} })
  clients.push(ws)
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())))
  ws.on("close", (code, reason) => { state.closed = { code, reason: reason.toString() } })
  ws.on("error", () => {})
  return { ws, frames, state }
}
const until = async (cond: () => boolean, ms = 3000) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 10)); if (!cond()) throw new Error("timed out waiting") }

/** Connects as the agent process on the unix socket. */
async function publisher(runId = RUN) {
  const sock = net.connect(path.join(dir, "run.sock"))
  sockets.push(sock)
  await new Promise((r) => sock.once("connect", () => r(undefined)))
  const incoming: Record<string, unknown>[] = []
  let buf = ""
  sock.setEncoding("utf8").on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n")) >= 0) { incoming.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } })
  sock.write(JSON.stringify({ op: "begin", runId }) + "\n")
  const send = (seq: number, type: string, payload: unknown = {}) => sock.write(JSON.stringify({ op: "event", runId, seq, type, payload }) + "\n")
  return { sock, send, incoming }
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "run-server-"))
  server = make()
  await server.start()
})
afterEach(async () => {
  for (const c of clients) c.terminate()
  for (const s of sockets) s.destroy()
  clients = []
  sockets = []
  await server.stop().catch(() => {})
  rmSync(dir, { recursive: true, force: true })
})

describe("run server", () => {
  it("greets with hello, then streams events published by the agent process", async () => {
    const { frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    expect(frames[0]).toMatchObject({ v: 1, t: "hello", runId: RUN, epoch: 1, firstSeq: 1, lastSeq: 0, state: "running" })
    const p = await publisher()
    p.send(1, "status", { phase: "start" })
    p.send(2, "agent", { text: "hi" })
    await until(() => frames.filter((f) => f.t === "ev").length === 2)
    expect(frames.filter((f) => f.t === "ev")).toEqual([
      { v: 1, t: "ev", seq: 1, type: "status", payload: { phase: "start" } },
      { v: 1, t: "ev", seq: 2, type: "agent", payload: { text: "hi" } },
    ])
  })

  it("replays only what is after `from` when the app reconnects", async () => {
    const p = await publisher()
    for (let i = 1; i <= 5; i++) p.send(i, "agent", { i })
    await until(() => (server.runs.get(RUN)?.lastSeq ?? 0) === 5)
    const { frames } = app(RUN, 1, 3)
    await until(() => frames.filter((f) => f.t === "ev").length === 2)
    expect(frames.filter((f) => f.t === "ev").map((f) => f.seq)).toEqual([4, 5])
  })

  it("ignores a redelivered seq and keeps events in order", async () => {
    const p = await publisher()
    p.send(1, "agent", { a: 1 })
    p.send(1, "agent", { a: "duplicate" })
    p.send(2, "agent", { a: 2 })
    await until(() => (server.runs.get(RUN)?.lastSeq ?? 0) === 2)
    const { frames } = app()
    await until(() => frames.filter((f) => f.t === "ev").length === 2)
    expect(frames.filter((f) => f.t === "ev").map((f) => (f.payload as { a: unknown }).a)).toEqual([1, 2])
  })

  it("replaces an oversize event with the marker object", async () => {
    const small = make({ port: 0, socketPath: path.join(dir, "small.sock"), logDir: path.join(dir, "small"), maxEventBytes: 200 })
    await small.start()
    try {
      small.publish(RUN, 1, "agent", { text: "x".repeat(5000) })
      const stored = small.runs.get(RUN)!.events[0]!.line
      expect(stored).toContain('"truncated":true')
      expect(JSON.parse(stored).payload).toMatchObject({ truncated: true, type: "agent" })
    } finally {
      await small.stop()
    }
  })

  it("rejects a bad or missing secret with 4002, and nothing is replayed", async () => {
    const bad = app(RUN, 1, 0, "wrong")
    await until(() => !!bad.state.closed)
    expect(bad.state.closed?.code).toBe(CLOSE.BAD_AUTH)
    const none = app(RUN, 1, 0, null)
    await until(() => !!none.state.closed)
    expect(none.state.closed?.code).toBe(CLOSE.BAD_AUTH)
    expect(bad.frames).toEqual([])
  })

  it("rejects everything while no secret is configured yet", async () => {
    const unset = make({ secret: () => null, socketPath: path.join(dir, "u.sock"), logDir: path.join(dir, "u") })
    await unset.start()
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${portOf(unset)}/run?runId=${RUN}&epoch=1&from=0`, { headers: { "x-sandbox-secret": "anything" } })
      const code = await new Promise<number>((r) => ws.on("close", (c) => r(c)))
      expect(code).toBe(CLOSE.BAD_AUTH)
    } finally {
      await unset.stop()
    }
  })

  it("fences by epoch: a newer connection supersedes the older (4000), a stale one is refused (4001)", async () => {
    const first = app(RUN, 5)
    await until(() => first.frames.some((f) => f.t === "hello"))
    const second = app(RUN, 6)
    await until(() => !!first.state.closed)
    expect(first.state.closed?.code).toBe(CLOSE.SUPERSEDED)
    await until(() => second.frames.some((f) => f.t === "hello"))
    const stale = app(RUN, 5)
    await until(() => !!stale.state.closed)
    expect(stale.state.closed?.code).toBe(CLOSE.STALE_EPOCH)
    expect(second.state.closed).toBeNull()
    const p = await publisher()
    p.send(1, "agent", {})
    await until(() => second.frames.some((f) => f.t === "ev"))
  })

  it("closes with 4003 when the app asks for events that were trimmed away", async () => {
    const tiny = make({ socketPath: path.join(dir, "t.sock"), logDir: path.join(dir, "t"), maxMemoryBytes: 100 })
    await tiny.start()
    try {
      for (let i = 1; i <= 6; i++) tiny.publish(RUN, i, "agent", { pad: "y".repeat(40) })
      // nothing acked yet, so nothing may be trimmed
      expect(tiny.runs.get(RUN)!.firstSeq).toBe(1)
      const ws0 = new WebSocket(`ws://127.0.0.1:${portOf(tiny)}/run?runId=${RUN}&epoch=1&from=0`, { headers: { "x-sandbox-secret": SECRET } })
      clients.push(ws0)
      ws0.on("open", () => ws0.send(JSON.stringify({ t: "ack", seq: 4 })))
      await new Promise((r) => setTimeout(r, 200))
      ws0.close()
      expect(tiny.runs.get(RUN)!.firstSeq).toBeGreaterThan(1)
      const frames: Frame[] = []
      const ws = new WebSocket(`ws://127.0.0.1:${portOf(tiny)}/run?runId=${RUN}&epoch=2&from=0`, { headers: { "x-sandbox-secret": SECRET } })
      clients.push(ws)
      ws.on("message", (d) => frames.push(JSON.parse(d.toString())))
      const closed = await new Promise<number>((r) => ws.on("close", (c) => r(c)))
      expect(closed).toBe(CLOSE.GAP)
      expect(frames[0]).toMatchObject({ t: "hello", firstSeq: tiny.runs.get(RUN)!.firstSeq })
    } finally {
      await tiny.stop()
    }
  })

  it("finishes the run: the terminal event is delivered, and the final ack closes with 4100", async () => {
    const { ws, frames, state } = app()
    const p = await publisher()
    await until(() => frames.some((f) => f.t === "hello"))
    p.send(1, "agent", {})
    p.send(2, "result", { text: "done" })
    await until(() => frames.filter((f) => f.t === "ev").length === 2)
    expect(state.closed).toBeNull()
    ws.send(JSON.stringify({ t: "ack", seq: 2 }))
    await until(() => !!state.closed)
    expect(state.closed?.code).toBe(CLOSE.FINISHED)
    // a later reconnect with everything stored is told the run is over straight away
    const again = app(RUN, 2, 2)
    await until(() => !!again.state.closed)
    expect(again.state.closed?.code).toBe(CLOSE.FINISHED)
    expect(again.frames[0]).toMatchObject({ t: "hello", state: "finished" })
  })

  it("forwards cancel to the agent process on its socket", async () => {
    const { ws, frames } = app()
    const p = await publisher()
    await until(() => frames.some((f) => f.t === "hello"))
    ws.send(JSON.stringify({ t: "cancel", reason: "user pressed stop" }))
    await until(() => p.incoming.length === 1)
    expect(p.incoming[0]).toEqual({ op: "cancel", runId: RUN, reason: "user pressed stop" })
  })

  it("sends heartbeats on its own, so a stuck agent process is distinguishable from a dead sandbox", async () => {
    const fast = make({ socketPath: path.join(dir, "h.sock"), logDir: path.join(dir, "h"), heartbeatMs: 30 })
    await fast.start()
    try {
      const frames: Frame[] = []
      const ws = new WebSocket(`ws://127.0.0.1:${portOf(fast)}/run?runId=${RUN}&epoch=1&from=0`, { headers: { "x-sandbox-secret": SECRET } })
      clients.push(ws)
      ws.on("message", (d) => frames.push(JSON.parse(d.toString())))
      await until(() => frames.filter((f) => f.t === "hb").length >= 2)
      expect(frames.find((f) => f.t === "hb")).toMatchObject({ v: 1, t: "hb", ts: expect.any(Number) })
    } finally {
      await fast.stop()
    }
  })

  it("rebuilds its replay log from disk when the server restarts inside a live sandbox", async () => {
    const p = await publisher()
    p.send(1, "status", {})
    p.send(2, "agent", { n: 2 })
    p.send(3, "result", { ok: true })
    await until(() => (server.runs.get(RUN)?.lastSeq ?? 0) === 3)
    for (const c of clients) c.terminate()
    sockets.forEach((s) => s.destroy())
    await server.stop()
    expect(readFileSync(path.join(dir, "runs", `${RUN}.ndjson`), "utf8").trim().split("\n")).toHaveLength(3)
    server = make()
    await server.start()
    const { frames } = app(RUN, 1, 1)
    await until(() => frames.some((f) => f.t === "hello"))
    expect(frames[0]).toMatchObject({ firstSeq: 1, lastSeq: 3, state: "finished" })
    await until(() => frames.filter((f) => f.t === "ev").length === 2)
    expect(frames.filter((f) => f.t === "ev").map((f) => f.seq)).toEqual([2, 3])
  })

  it("stores a `session` event like any other, and still refuses an unknown type", async () => {
    const p = await publisher()
    await until(() => server.runs.get(RUN)?.publishers.size === 1)
    p.send(1, "session", { kind: "session", part: "data" })
    p.send(2, "upload", {})
    await until(() => (server.runs.get(RUN)?.events.length ?? 0) >= 1)
    await new Promise((r) => setTimeout(r, 80))
    expect(server.runs.get(RUN)!.events.map((e) => e.seq)).toEqual([1])
  })

  it("asks the host to protect the publisher socket, and only serves /run", async () => {
    const seen: string[] = []
    const protectedServer = make({ socketPath: path.join(dir, "p.sock"), logDir: path.join(dir, "p"), protectSocket: (p: string) => seen.push(p) })
    await protectedServer.start()
    try {
      expect(seen).toEqual([path.join(dir, "p.sock")])
      const res = await fetch(`http://127.0.0.1:${portOf(protectedServer)}/v1/anything`)
      expect(res.status).toBe(404)
      const ws = new WebSocket(`ws://127.0.0.1:${portOf(protectedServer)}/other`, { headers: { "x-sandbox-secret": SECRET } })
      const failed = await new Promise<boolean>((r) => { ws.on("error", () => r(true)); ws.on("open", () => r(false)) })
      expect(failed).toBe(true)
    } finally {
      await protectedServer.stop()
    }
  })

  it("rejects malformed run ids, epochs and events", async () => {
    const odd = app("bad id/../x", 1)
    await until(() => !!odd.state.closed)
    expect(odd.state.closed?.code).toBe(CLOSE.BAD_AUTH)
    const noEpoch = app(RUN, 0)
    await until(() => !!noEpoch.state.closed)
    expect(noEpoch.state.closed?.code).toBe(CLOSE.BAD_AUTH)
    expect(server.publish(RUN, 0, "agent", {})).toBe(false)
    expect(server.publish(RUN, 1, "bogus", {})).toBe(false)
    expect(server.publish("x", 1, "agent", {})).toBe(false)
  })

  it("does not crash when the log cannot be written: the event is not stored and the run's connections are closed with an error", async () => {
    const { frames, state } = app()
    const p = await publisher()
    await until(() => frames.some((f) => f.t === "hello"))
    p.send(1, "agent", { n: 1 })
    await until(() => frames.some((f) => f.t === "ev"))
    // Make the next write fail: swap the open log for a directory by closing the fd and putting a directory in its place.
    const run = server.runs.get(RUN)!
    const logFile = path.join(dir, "runs", `${RUN}.ndjson`)
    const { closeSync } = await import("node:fs")
    closeSync(run.fd as number)
    run.fd = null
    rmSync(logFile)
    mkdirSync(logFile)
    expect(server.publish(RUN, 2, "agent", { n: 2 })).toBe(false)
    expect(run.lastSeq).toBe(1)
    expect(run.events.map((e: { seq: number }) => e.seq)).toEqual([1])
    await until(() => !!state.closed)
    expect(state.closed?.code).toBe(1011)
    // the process is alive and other runs are unaffected
    expect(server.publish("run-bbbbbbbb-0002", 1, "agent", {})).toBe(true)
  })

  it("delivers a cancel that arrived before the agent process began, and one that arrives after a reconnect", async () => {
    const { ws, frames } = app()
    await until(() => frames.some((f) => f.t === "hello"))
    ws.send(JSON.stringify({ t: "cancel", reason: "early" }))
    await until(() => server.runs.get(RUN)?.cancelRequested === "early")
    const p = await publisher()
    await until(() => p.incoming.length === 1)
    expect(p.incoming[0]).toEqual({ op: "cancel", runId: RUN, reason: "early" })
    // the agent process reconnects (its socket dropped): the cancel is delivered again, it is not one-shot
    p.sock.destroy()
    const again = await publisher()
    await until(() => again.incoming.length === 1)
    expect(again.incoming[0]).toEqual({ op: "cancel", runId: RUN, reason: "early" })
  })

  it("keeps the epoch fence across a restart: a stale lower epoch is still refused (4001)", async () => {
    const first = app(RUN, 7)
    await until(() => first.frames.some((f) => f.t === "hello"))
    first.ws.terminate()
    await server.stop()
    server = make()
    await server.start()
    const stale = app(RUN, 6)
    await until(() => !!stale.state.closed)
    expect(stale.state.closed?.code).toBe(CLOSE.STALE_EPOCH)
    const current = app(RUN, 7)
    await until(() => current.frames.some((f) => f.t === "hello"))
    expect(current.state.closed).toBeNull()
  })

  it("cuts a torn last line back to the last newline on load, so later appends stay parseable", async () => {
    await server.stop()
    const logDir = path.join(dir, "runs")
    const file = path.join(logDir, `${RUN}.ndjson`)
    const good = [1, 2].map((seq) => JSON.stringify({ seq, type: "agent", payload: { seq } })).join("\n") + "\n"
    writeFileSync(file, good + '{"seq":3,"type":"ag')
    server = make()
    await server.start()
    expect(readFileSync(file, "utf8")).toBe(good)
    expect(server.runs.get(RUN)!.lastSeq).toBe(2)
    expect(server.publish(RUN, 3, "agent", { seq: 3 })).toBe(true)
    const lines = readFileSync(file, "utf8").trim().split("\n")
    expect(lines.map((l) => JSON.parse(l).seq)).toEqual([1, 2, 3])
  })

  it("refuses to start without protectSocket unless explicitly opted out", async () => {
    const unsafe = make({ socketPath: path.join(dir, "n.sock"), logDir: path.join(dir, "n"), allowUnprotectedSocket: false })
    await expect(unsafe.start()).rejects.toThrow(/protectSocket is required/)
    expect(() => statSync(path.join(dir, "n.sock"))).toThrow()
  })

  it("creates the publisher socket owner-only", async () => {
    expect(statSync(path.join(dir, "run.sock")).mode & 0o077).toBe(0)
  })

  it("rejects events after a terminal result or error, but accepts a redelivery of stored ones", async () => {
    expect(server.publish(RUN, 1, "agent", {})).toBe(true)
    expect(server.publish(RUN, 2, "result", { ok: true })).toBe(true)
    expect(server.publish(RUN, 3, "agent", { late: true })).toBe(false)
    expect(server.publish(RUN, 3, "error", {})).toBe(false)
    expect(server.publish(RUN, 2, "result", { ok: true })).toBe(true)
    expect(server.runs.get(RUN)!.lastSeq).toBe(2)
    expect(readFileSync(path.join(dir, "runs", `${RUN}.ndjson`), "utf8").trim().split("\n")).toHaveLength(2)
  })

  it("measures event size in bytes, not characters", async () => {
    const small = make({ socketPath: path.join(dir, "b.sock"), logDir: path.join(dir, "b"), maxEventBytes: 300 })
    await small.start()
    try {
      // 120 three-byte characters: ~120 chars of text but ~360 bytes, over the 300-byte cap
      small.publish(RUN, 1, "agent", { text: "€".repeat(120) })
      expect(JSON.parse(small.runs.get(RUN)!.events[0]!.line).payload).toMatchObject({ truncated: true })
      small.publish(RUN, 2, "agent", { text: "€".repeat(10) })
      expect(small.runs.get(RUN)!.bytes).toBe(small.runs.get(RUN)!.events.reduce((n: number, e: { line: string }) => n + Buffer.byteLength(e.line), 0))
    } finally {
      await small.stop()
    }
  })
})
