// The run channel's server half: the process inside a sandbox that the Compass app dials (see lib/agent-run-channel.ts for
// the app half and the wire protocol).
//
// The app opens ONE WebSocket per run to this server. Events, heartbeats and the result flow down it; acks and cancellation
// flow up it. Nothing here ever calls the Compass origin, so a sandbox that cannot reach the app (localhost, a private
// address) still reports its run.
//
//   agent process (scripts/agent/socket-reporter.ts) --unix socket--> [ replay log ] --WebSocket--> Compass app
//
// - The replay log is append-only per run (a file plus an in-memory index). A disconnect, including every suspend and
//   resume (the socket closes with 1006 but process memory survives), is routine: the app reconnects with the last `seq`
//   it stored and the server replays everything after it.
// - Ownership is fenced by an integer `epoch`: the highest epoch seen for a run wins. A lower epoch is closed with 4001,
//   a higher epoch closes the current connection with 4000.
// - The agent process publishes over a unix socket that only the sandbox user (and root) can open, so an untrusted shell
//   sharing the sandbox's network namespace cannot forge events.
//
// Runs as root inside the sandbox, loaded from a root-owned directory: `ws` is installed beside this file, never from a
// user-writable work directory. Not wired into any sandbox image yet; the sandbox provider that starts it supplies
// `secret`, `socketPath` and `logDir`.

import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import crypto from "node:crypto"
import { WebSocketServer } from "ws"

export const PROTOCOL_VERSION = 1
/** Close codes. 1006 is not sent by anyone: it is what a client sees when the socket just goes away. */
export const CLOSE = Object.freeze({ SUPERSEDED: 4000, STALE_EPOCH: 4001, BAD_AUTH: 4002, GAP: 4003, FINISHED: 4100 })
const TERMINAL_TYPES = new Set(["result", "error"])
const EVENT_TYPES = new Set(["status", "agent", "result", "error", "heartbeat"])
const RUN_ID = /^[A-Za-z0-9-]{8,64}$/

const timingSafeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? ""))
  const y = Buffer.from(String(b ?? ""))
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y)
}

/**
 * @param {object} opts
 * @param {() => (string|null|undefined)} opts.secret per-sandbox secret the app presents (x-sandbox-secret); null = not configured yet
 * @param {number} opts.port WebSocket listen port (0 picks one; read it from `address()`)
 * @param {string} [opts.host]
 * @param {string} opts.socketPath unix socket the agent process publishes on
 * @param {string} opts.logDir directory for the per-run replay logs
 * @param {(p: string) => void} [opts.protectSocket] called with the socket path once created (chmod 0600 + chown to the sandbox user)
 * @param {number} [opts.heartbeatMs]
 * @param {number} [opts.maxEventBytes] one event larger than this is replaced by a marker
 * @param {number} [opts.maxMemoryBytes] in-memory replay index cap; events at or below the ack are dropped first
 * @param {(...a: unknown[]) => void} [opts.log]
 */
export function createRunServer(opts) {
  const {
    secret,
    port,
    host = "0.0.0.0",
    socketPath,
    logDir,
    protectSocket = () => {},
    heartbeatMs = 15_000,
    maxEventBytes = 64 * 1024,
    maxMemoryBytes = 64 * 1024 * 1024,
    log = () => {},
  } = opts

  /** @typedef {{ runId: string, events: {seq:number, line:string}[], firstSeq: number, lastSeq: number, bytes: number, acked: number, finished: boolean, epoch: number, conn: import("ws").WebSocket|null, publishers: Set<net.Socket>, fd: number|null }} Run */
  /** @type {Map<string, Run>} */
  const runs = new Map()

  fs.mkdirSync(logDir, { recursive: true })

  const logPath = (runId) => path.join(logDir, `${runId}.ndjson`)

  function getRun(runId) {
    let run = runs.get(runId)
    if (!run) {
      run = { runId, events: [], firstSeq: 1, lastSeq: 0, bytes: 0, acked: 0, finished: false, epoch: 0, conn: null, publishers: new Set(), fd: null }
      runs.set(runId, run)
    }
    return run
  }

  /** Rebuild the index from files left by an earlier process (the run server was restarted inside a live sandbox). */
  function loadExisting() {
    for (const name of fs.readdirSync(logDir)) {
      if (!name.endsWith(".ndjson")) continue
      const runId = name.slice(0, -".ndjson".length)
      if (!RUN_ID.test(runId)) continue
      const run = getRun(runId)
      for (const line of fs.readFileSync(path.join(logDir, name), "utf8").split("\n")) {
        if (!line) continue
        try {
          const ev = JSON.parse(line)
          if (typeof ev.seq !== "number" || ev.seq <= run.lastSeq) continue
          if (run.events.length === 0) run.firstSeq = ev.seq
          run.events.push({ seq: ev.seq, line })
          run.lastSeq = ev.seq
          run.bytes += line.length
          if (TERMINAL_TYPES.has(ev.type)) run.finished = true
        } catch {
          /* a torn last line from a crash: ignore it */
        }
      }
    }
  }

  function append(run, line) {
    if (run.fd === null) run.fd = fs.openSync(logPath(run.runId), "a", 0o600)
    fs.writeSync(run.fd, line + "\n")
  }

  function trimMemory(run) {
    while (run.bytes > maxMemoryBytes && run.events.length > 0 && run.events[0].seq <= run.acked) {
      const dropped = run.events.shift()
      run.bytes -= dropped.line.length
      run.firstSeq = run.events.length ? run.events[0].seq : run.lastSeq + 1
    }
  }

  /** Accept one event from the agent process. `seq` is assigned by the publisher (the reporter), monotonic per run from 1. */
  function publish(runId, seq, type, payload) {
    if (!RUN_ID.test(runId) || !Number.isInteger(seq) || seq < 1 || !EVENT_TYPES.has(type)) return false
    const run = getRun(runId)
    if (seq <= run.lastSeq) return true // redelivered by the publisher: already stored
    let line = JSON.stringify({ seq, type, payload: payload ?? null })
    if (line.length > maxEventBytes) line = JSON.stringify({ seq, type, payload: { truncated: true, type, bytes: line.length } })
    if (run.events.length === 0) run.firstSeq = seq
    run.events.push({ seq, line })
    run.lastSeq = seq
    run.bytes += line.length
    if (TERMINAL_TYPES.has(type)) run.finished = true
    append(run, line)
    trimMemory(run)
    if (run.conn && run.conn.readyState === 1) run.conn.send(frame("ev", { line }))
    return true
  }

  /** `ev` frames carry the stored line's fields; build the frame from it without re-serializing the payload. */
  function frame(t, fields) {
    if (t === "ev") {
      const { line } = fields
      return `{"v":${PROTOCOL_VERSION},"t":"ev",${line.slice(1)}`
    }
    return JSON.stringify({ v: PROTOCOL_VERSION, t, ...fields })
  }

  // ---------------------------------------------------------------- WebSocket side (the app dials this)
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  const httpServer = http.createServer((req, res) => {
    res.writeHead(404, { "content-type": "text/plain" })
    res.end("not found")
  })
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://run")
    if (url.pathname !== "/run") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
      socket.destroy()
      return
    }
    // Accept, then close with a code: the client can tell "bad secret" (4002) from a network failure.
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req, url))
  })

  function onConnection(ws, req, url) {
    const runId = url.searchParams.get("runId") ?? ""
    const epoch = Number(url.searchParams.get("epoch") ?? "0")
    const from = Number(url.searchParams.get("from") ?? "0")
    const expected = secret()
    if (!expected || !timingSafeEqual(req.headers["x-sandbox-secret"], expected)) return ws.close(CLOSE.BAD_AUTH, "bad secret")
    if (!RUN_ID.test(runId) || !Number.isInteger(epoch) || epoch < 1 || !Number.isInteger(from) || from < 0) return ws.close(CLOSE.BAD_AUTH, "bad request")

    const run = getRun(runId)
    if (epoch < run.epoch) return ws.close(CLOSE.STALE_EPOCH, "stale epoch")
    if (run.conn && run.conn.readyState === 1) run.conn.close(CLOSE.SUPERSEDED, "superseded")
    run.epoch = epoch
    run.conn = ws

    ws.send(frame("hello", { runId, epoch, firstSeq: run.firstSeq, lastSeq: run.lastSeq, state: run.finished ? "finished" : "running" }))
    // Events between `from` and the oldest one still held are gone (the replay index was trimmed): tell the app.
    if (from < run.firstSeq - 1) return ws.close(CLOSE.GAP, "gap")
    for (const ev of run.events) if (ev.seq > from) ws.send(frame("ev", { line: ev.line }))
    run.acked = Math.max(run.acked, from)
    if (run.finished && from >= run.lastSeq) ws.close(CLOSE.FINISHED, "finished")

    const hb = setInterval(() => {
      if (ws.readyState === 1) ws.send(frame("hb", { ts: Date.now() }))
    }, heartbeatMs)
    ws.on("close", () => {
      clearInterval(hb)
      if (run.conn === ws) run.conn = null
    })
    ws.on("error", () => {})
    ws.on("message", (data, isBinary) => {
      if (isBinary) return
      let msg
      try {
        msg = JSON.parse(data.toString())
      } catch {
        return
      }
      if (msg.t === "ack" && Number.isInteger(msg.seq)) {
        run.acked = Math.max(run.acked, msg.seq)
        trimMemory(run)
        if (run.finished && run.acked >= run.lastSeq) ws.close(CLOSE.FINISHED, "finished")
      } else if (msg.t === "cancel") {
        const line = JSON.stringify({ op: "cancel", runId, reason: String(msg.reason ?? "").slice(0, 200) }) + "\n"
        for (const p of run.publishers) p.write(line)
      }
    })
  }

  // ---------------------------------------------------------------- publisher side (the agent process)
  const publisherServer = net.createServer((conn) => {
    let buf = ""
    let attached = null
    conn.setEncoding("utf8")
    conn.on("data", (chunk) => {
      buf += chunk
      if (buf.length > 32 * 1024 * 1024) return conn.destroy()
      let nl
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.op === "begin" && typeof msg.runId === "string" && RUN_ID.test(msg.runId)) {
          attached = getRun(msg.runId)
          attached.publishers.add(conn)
        } else if (msg.op === "event" && typeof msg.runId === "string") {
          publish(msg.runId, msg.seq, msg.type, msg.payload)
        }
      }
    })
    conn.on("close", () => attached?.publishers.delete(conn))
    conn.on("error", () => {})
  })

  return {
    runs,
    publish,
    /** Resolves once both listeners are up. */
    async start() {
      loadExisting()
      fs.mkdirSync(path.dirname(socketPath), { recursive: true })
      fs.rmSync(socketPath, { force: true })
      await new Promise((resolve, reject) => {
        publisherServer.once("error", reject)
        publisherServer.listen(socketPath, () => {
          protectSocket(socketPath)
          resolve(undefined)
        })
      })
      await new Promise((resolve, reject) => {
        httpServer.once("error", reject)
        httpServer.listen(port, host, () => resolve(undefined))
      })
      log("run server listening", `${host}:${httpServer.address().port}`, socketPath)
    },
    address: () => httpServer.address(),
    async stop() {
      for (const run of runs.values()) {
        run.conn?.terminate()
        for (const p of run.publishers) p.destroy()
        if (run.fd !== null) fs.closeSync(run.fd)
      }
      wss.close()
      await new Promise((r) => publisherServer.close(() => r(undefined)))
      await new Promise((r) => httpServer.close(() => r(undefined)))
    },
  }
}
