// @vitest-environment node
/**
 * The run server's upload relay (scripts/sandbox/run-server.mjs, `op: "up"` in, `mupreq/mupbody` out, `mupres` back, `op: "res"` to the
 * requester), run for real with WebSocket clients playing the app of two different runs and unix-socket clients playing agent processes.
 * The sandbox is untrusted: what matters is that a request can only ever reach, and be answered by, the run its connection began, and
 * that nothing but the allowlisted fields crosses.
 */
import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import WebSocket from "ws"
import { createRunServer } from "../../scripts/sandbox/run-server.mjs"

const SECRET = "s".repeat(40)
const RUN_A = "run-aaaaaaaa-0001"
const RUN_B = "run-bbbbbbbb-0002"
type Server = ReturnType<typeof createRunServer>
type Frame = { v: number; t: string; [k: string]: unknown }

let dir: string
let server: Server
let sockets: net.Socket[] = []
let clients: WebSocket[] = []

const until = async (cond: () => boolean, ms = 3000) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 10)); if (!cond()) throw new Error("timed out waiting") }
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms))

function app(runId: string) {
  const frames: Frame[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/run?runId=${runId}&epoch=1&from=0`, { headers: { "x-sandbox-secret": SECRET } })
  clients.push(ws)
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())))
  ws.on("error", () => {})
  const uploads = () => frames.filter((f) => f.t.startsWith("mup"))
  return { ws, frames, uploads, answer: (frame: Record<string, unknown>) => ws.send(JSON.stringify({ t: "mupres", ...frame })) }
}

/** An agent process: `begin` is optional so a connection that never began can be tried too. */
async function agent(runId: string | null) {
  const sock = net.connect(path.join(dir, "run.sock"))
  sockets.push(sock)
  await new Promise((r) => sock.once("connect", () => r(undefined)))
  const incoming: Record<string, unknown>[] = []
  let buf = ""
  sock.setEncoding("utf8").on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n")) >= 0) { incoming.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } })
  if (runId) sock.write(JSON.stringify({ op: "begin", runId }) + "\n")
  return { sock, incoming, up: (frame: Record<string, unknown>) => sock.write(JSON.stringify({ op: "up", ...frame }) + "\n") }
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "run-server-up-"))
  server = createRunServer({ secret: () => SECRET, port: 0, host: "127.0.0.1", socketPath: path.join(dir, "run.sock"), logDir: path.join(dir, "runs"), heartbeatMs: 60_000, allowUnprotectedSocket: true })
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

describe("upload relay", () => {
  it("forwards a request and its pieces to the app of the run the connection began, and returns the answer to that connection", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.some((f) => f.t === "hello"))
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image", name: "shot.png" })
    agentA.up({ t: "mupbody", id: "u1", data: "AAEC", end: true })
    await until(() => a.uploads().length === 2)
    expect(a.uploads()).toEqual([
      { v: 1, t: "mupreq", id: "u1", kind: "image", name: "shot.png" },
      { v: 1, t: "mupbody", id: "u1", data: "AAEC", end: true },
    ])
    a.answer({ id: "u1", status: 200, body: { markdown: "![shot.png](/api/docs/images/x/y.png)" } })
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toEqual({ op: "res", id: "u1", status: 200, body: { markdown: "![shot.png](/api/docs/images/x/y.png)" } })
  })

  it("takes the run from the connection's begin, never from the frame: a request cannot reach another run's app", async () => {
    const a = app(RUN_A)
    const b = app(RUN_B)
    await until(() => a.frames.length > 0 && b.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image", name: "x.png", runId: RUN_B, workspaceId: "someone-else" })
    await until(() => a.uploads().length === 1)
    await settle()
    expect(b.uploads()).toHaveLength(0)
    expect(a.uploads()[0]).not.toHaveProperty("runId")
    expect(a.uploads()[0]).not.toHaveProperty("workspaceId")
  })

  it("ignores upload frames from a connection that never began a run, and ops that are not upload frames", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const stranger = await agent(null)
    stranger.up({ t: "mupreq", id: "u1", kind: "image" })
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mcpreq", id: "u2" })
    agentA.up({ t: "mupres", id: "u3", status: 200, body: {} })
    agentA.up({ t: "mupreq", id: "../escape", kind: "image" })
    agentA.up({ t: "mupreq", id: "x".repeat(65), kind: "image" })
    await settle()
    expect(a.uploads()).toHaveLength(0)
    expect(stranger.incoming).toHaveLength(0)
  })

  it("an answer from another run's app for this run's upload id is ignored", async () => {
    const a = app(RUN_A)
    const b = app(RUN_B)
    await until(() => a.frames.length > 0 && b.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image" })
    await until(() => a.uploads().length === 1)
    b.answer({ id: "u1", status: 200, body: { markdown: "![forged](/x)" } })
    await settle()
    expect(agentA.incoming).toHaveLength(0)
    a.answer({ id: "u1", status: 200, body: { markdown: "![real](/y)" } })
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toMatchObject({ body: { markdown: "![real](/y)" } })
  })

  it("another connection of the same run can neither continue nor cancel an upload it did not start, nor receive its answer", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const first = await agent(RUN_A)
    const second = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 2)
    first.up({ t: "mupreq", id: "u1", kind: "image" })
    await until(() => a.uploads().length === 1)
    second.up({ t: "mupbody", id: "u1", data: "ZZZZ", end: true })
    second.up({ t: "mupabort", id: "u1" })
    await settle()
    expect(a.uploads()).toHaveLength(1)
    a.answer({ id: "u1", status: 200, body: {} })
    await until(() => first.incoming.length === 1)
    expect(second.incoming).toHaveLength(0)
  })

  it("answers 503 at once when the app is not connected, and never queues the request", async () => {
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)?.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image" })
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toMatchObject({ op: "res", id: "u1", status: 503, body: { code: "UPLOAD_CHANNEL_DOWN" } })
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    await settle()
    expect(a.uploads()).toHaveLength(0)
  })

  it("fails uploads in flight when the app drops, instead of leaving the agent waiting", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image" })
    await until(() => a.uploads().length === 1)
    a.ws.terminate()
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toMatchObject({ op: "res", id: "u1", status: 502, body: { code: "UPLOAD_CHANNEL_LOST" } })
  })

  it("tells the app to drop what it buffered when the agent connection goes away", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image" })
    await until(() => a.uploads().length === 1)
    agentA.sock.destroy()
    await until(() => a.uploads().length === 2)
    expect(a.uploads()[1]).toEqual({ v: 1, t: "mupabort", id: "u1" })
  })

  it("refuses an oversized frame without carrying it, and aborts the app's copy", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image" })
    agentA.up({ t: "mupbody", id: "u1", data: "A".repeat(600 * 1024), end: true })
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toMatchObject({ status: 413, body: { code: "IMAGE_TOO_LARGE" } })
    expect(a.uploads().map((f) => f.t)).toEqual(["mupreq", "mupabort"])
  })

  it("limits the uploads one run may have open, to what the app allows, without relaying the rest", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    for (let i = 0; i < 4; i += 1) agentA.up({ t: "mupreq", id: `u${i}`, kind: "image" })
    await until(() => agentA.incoming.length === 2)
    expect(agentA.incoming.map((m) => [m.id, m.status])).toEqual([["u2", 429], ["u3", 429]])
    expect(a.uploads()).toHaveLength(2)
  })

  it("cuts off an upload whose pieces add up to more than an image may be, even when each piece is small", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image" })
    const piece = "A".repeat(500 * 1024)
    for (let i = 0; i < 30; i += 1) agentA.up({ t: "mupbody", id: "u1", data: piece })
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toMatchObject({ id: "u1", status: 413, body: { code: "IMAGE_TOO_LARGE" } })
    expect(a.uploads().at(-1)).toEqual({ v: 1, t: "mupabort", id: "u1" })
    // nothing more is relayed for it
    const relayed = a.uploads().length
    agentA.up({ t: "mupbody", id: "u1", data: "AAAA", end: true })
    await settle()
    expect(a.uploads()).toHaveLength(relayed)
  })

  it("refuses a new upload once the run has finished, instead of relaying it to an app that no longer wants it", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    server.publish(RUN_A, 1, "result", { text: "done" })
    agentA.up({ t: "mupreq", id: "late", kind: "image" })
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toMatchObject({ id: "late", status: 409, body: { code: "RUN_FINISHED" } })
    expect(a.uploads()).toHaveLength(0)
  })

  it("fails uploads in flight when a newer connection takes the run over", async () => {
    const first = app(RUN_A)
    await until(() => first.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image" })
    await until(() => first.uploads().length === 1)
    const second = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/run?runId=${RUN_A}&epoch=2&from=0`, { headers: { "x-sandbox-secret": SECRET } })
    clients.push(second)
    second.on("error", () => {})
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toMatchObject({ op: "res", id: "u1", status: 502, body: { code: "UPLOAD_CHANNEL_LOST" } })
  })

  it("bounds what an answer can carry back: an out-of-range status or an oversized body does not reach the agent as sent", async () => {
    const a = app(RUN_A)
    await until(() => a.frames.length > 0)
    const agentA = await agent(RUN_A)
    await until(() => server.runs.get(RUN_A)!.publishers.size === 1)
    agentA.up({ t: "mupreq", id: "u1", kind: "image" })
    await until(() => a.uploads().length === 1)
    a.answer({ id: "u1", status: 99999, body: { filler: "x".repeat(20_000) } })
    await until(() => agentA.incoming.length === 1)
    expect(agentA.incoming[0]).toEqual({ op: "res", id: "u1", status: 502, body: {} })
  })
})
