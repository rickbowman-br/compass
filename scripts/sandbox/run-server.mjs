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
// - Upload requests (show_image): the agent process sends `{"op":"up"}` lines on the same socket (an upload id, then the bytes in
//   pieces); they are forwarded to the app as `mupreq/mupbody/mupabort` frames and the app's `mupres` comes back as `{"op":"res"}`
//   to that connection only. The run is the one the connection said `begin` for, never a field of a frame.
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
export const CLOSE = Object.freeze({ SUPERSEDED: 4000, STALE_EPOCH: 4001, BAD_AUTH: 4002, GAP: 4003, FINISHED: 4100, INTERNAL: 1011 })
const TERMINAL_TYPES = new Set(["result", "error"])
const EVENT_TYPES = new Set(["status", "agent", "result", "error", "heartbeat"])
const RUN_ID = /^[A-Za-z0-9-]{8,64}$/
/** Upload requests: the agent process asks the app to store something and waits for the answer. See relayUpload. */
const UPLOAD_ID = /^[A-Za-z0-9._-]{1,64}$/
const UPLOAD_FRAMES = new Set(["mupreq", "mupbody", "mupabort"])
/** The app caps a frame's data at 512 KiB of base64; refuse the same here rather than carry it. */
const MAX_UPLOAD_DATA_CHARS = 512 * 1024
/** One upload may carry at most this much base64 in total (the app's 10 MiB image limit, plus encoding overhead), so a stream of small frames is cut off too. */
const MAX_UPLOAD_TOTAL_CHARS = Math.ceil((10 * 1024 * 1024 * 4) / 3) + 4096
/** The app allows two uploads in flight per run; refuse the rest here instead of relaying a request that is sure to be refused. */
const MAX_UPLOADS_PER_RUN = 2
/** An answer's body may be at most this many bytes when it is handed back to the agent process. */
const MAX_UPLOAD_ANSWER_BYTES = 16 * 1024

/** process.umask(mask) throws inside a worker thread; there the socket is only as private as protectSocket makes it. Returns the old mask, or null. */
const setUmask = (mask) => {
  try {
    return process.umask(mask)
  } catch {
    return null
  }
}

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
 * @param {(p: string) => void} [opts.protectSocket] called with the socket path once created (chmod 0600 + chown to the sandbox user).
 *   Required: start() refuses to run without it, because an unprotected socket lets any local process forge events.
 * @param {boolean} [opts.allowUnprotectedSocket] explicit opt-out of the requirement above (tests only)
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
    protectSocket,
    allowUnprotectedSocket = false,
    heartbeatMs = 15_000,
    maxEventBytes = 64 * 1024,
    maxMemoryBytes = 64 * 1024 * 1024,
    log = () => {},
  } = opts

  /** @typedef {{ runId: string, events: {seq:number, line:string}[], firstSeq: number, lastSeq: number, bytes: number, acked: number, finished: boolean, epoch: number, cancelRequested: string|null, needsNewline: boolean, conn: import("ws").WebSocket|null, publishers: Set<net.Socket>, fd: number|null }} Run */
  /** @type {Map<string, Run>} */
  const runs = new Map()

  /** runId -> (upload id -> { conn: the publisher connection that asked, chars: base64 forwarded so far }). The answer goes back to that connection only. */
  const uploads = new Map()

  fs.mkdirSync(logDir, { recursive: true })

  const logPath = (runId) => path.join(logDir, `${runId}.ndjson`)
  const epochPath = (runId) => path.join(logDir, `${runId}.epoch`)

  function getRun(runId) {
    let run = runs.get(runId)
    if (!run) {
      run = { runId, events: [], firstSeq: 1, lastSeq: 0, bytes: 0, acked: 0, finished: false, epoch: 0, cancelRequested: null, needsNewline: false, conn: null, publishers: new Set(), fd: null }
      runs.set(runId, run)
    }
    return run
  }

  /** Rebuild the index from files left by an earlier process (the run server was restarted inside a live sandbox). */
  function loadExisting() {
    for (const name of fs.readdirSync(logDir)) {
      const isLog = name.endsWith(".ndjson")
      if (!isLog && !name.endsWith(".epoch")) continue
      const runId = name.slice(0, name.lastIndexOf("."))
      if (!RUN_ID.test(runId)) continue
      const run = getRun(runId)
      if (!isLog) {
        const stored = Number.parseInt(fs.readFileSync(path.join(logDir, name), "utf8"), 10)
        if (Number.isInteger(stored) && stored > run.epoch) run.epoch = stored
        continue
      }
      const file = path.join(logDir, name)
      const text = fs.readFileSync(file, "utf8")
      // A crash can leave a torn last line with no newline. Cut the file back to the last newline so the next append does not
      // get glued onto it.
      const complete = text.slice(0, text.lastIndexOf("\n") + 1)
      if (complete.length !== text.length) fs.truncateSync(file, Buffer.byteLength(complete, "utf8"))
      for (const line of complete.split("\n")) {
        if (!line) continue
        try {
          const ev = JSON.parse(line)
          if (typeof ev.seq !== "number" || ev.seq <= run.lastSeq) continue
          if (run.events.length === 0) run.firstSeq = ev.seq
          run.events.push({ seq: ev.seq, line })
          run.lastSeq = ev.seq
          run.bytes += Buffer.byteLength(line, "utf8")
          if (TERMINAL_TYPES.has(ev.type)) run.finished = true
        } catch {
          /* a corrupt line (for example one cut short by a failed write): skip it */
        }
      }
    }
  }

  /** Throws on any disk error; the caller decides what to do. A failed write may leave a partial line, so the next write starts on a fresh line. */
  function append(run, line) {
    try {
      if (run.fd === null) run.fd = fs.openSync(logPath(run.runId), "a", 0o600)
      fs.writeSync(run.fd, (run.needsNewline ? "\n" : "") + line + "\n")
      run.needsNewline = false
    } catch (error) {
      run.needsNewline = true
      if (run.fd !== null) {
        try {
          fs.closeSync(run.fd)
        } catch {
          /* already unusable */
        }
        run.fd = null
      }
      throw error
    }
  }

  /** The epoch fence has to survive a restart, so it is written next to the log before a connection is accepted. */
  function persistEpoch(run, epoch) {
    const tmp = `${epochPath(run.runId)}.tmp`
    fs.writeFileSync(tmp, String(epoch), { mode: 0o600 })
    fs.renameSync(tmp, epochPath(run.runId))
  }

  function sendToApp(runId, frameObject) {
    const run = runs.get(runId)
    if (!run?.conn || run.conn.readyState !== 1) return false
    run.conn.send(JSON.stringify({ v: PROTOCOL_VERSION, ...frameObject }))
    return true
  }

  function answerUpload(conn, id, status, body) {
    try {
      conn.write(JSON.stringify({ op: "res", id, status, body }) + "\n")
    } catch {
      /* the requester went away */
    }
  }

  /** Every upload this run has in flight fails now: the app that would have answered is not there (or is a different connection). */
  function failUploads(runId, message) {
    const pending = uploads.get(runId)
    if (!pending) return
    uploads.delete(runId)
    for (const [id, upload] of pending) answerUpload(upload.conn, id, 502, { error: message, code: "UPLOAD_CHANNEL_LOST" })
  }

  /**
   * One upload frame from the agent process, forwarded to the app on the run's socket. The run is the one this connection said
   * `begin` for, never a field of the frame, so it cannot address another run; the answer (`mupres`) is routed back to the
   * connection that asked, by the same pair. Only the fields below cross.
   */
  function relayUpload(run, conn, msg) {
    const runId = run.runId
    if (!UPLOAD_FRAMES.has(msg.t) || typeof msg.id !== "string" || !UPLOAD_ID.test(msg.id)) return
    let pending = uploads.get(runId)
    let out
    if (msg.t === "mupreq") {
      if (pending?.has(msg.id)) return
      if (run.finished) return answerUpload(conn, msg.id, 409, { error: "This run has ended", code: "RUN_FINISHED" })
      if ((pending?.size ?? 0) >= MAX_UPLOADS_PER_RUN) return answerUpload(conn, msg.id, 429, { error: "Too many uploads in flight", code: "TOO_MANY_UPLOADS" })
      if (!pending) uploads.set(runId, (pending = new Map()))
      pending.set(msg.id, { conn, chars: 0 })
      out = { t: "mupreq", id: msg.id, kind: String(msg.kind ?? "").slice(0, 16), name: typeof msg.name === "string" ? msg.name.slice(0, 400) : null }
    } else {
      // Only the connection that opened an upload may continue or cancel it.
      const upload = pending?.get(msg.id)
      if (!upload || upload.conn !== conn) return
      if (msg.t === "mupabort") {
        pending.delete(msg.id)
        out = { t: "mupabort", id: msg.id }
      } else {
        const data = typeof msg.data === "string" ? msg.data : ""
        upload.chars += data.length
        if (data.length > MAX_UPLOAD_DATA_CHARS || upload.chars > MAX_UPLOAD_TOTAL_CHARS) {
          pending.delete(msg.id)
          sendToApp(runId, { t: "mupabort", id: msg.id })
          if (pending.size === 0) uploads.delete(runId)
          return answerUpload(conn, msg.id, 413, { error: "Image is too large", code: "IMAGE_TOO_LARGE" })
        }
        out = { t: "mupbody", id: msg.id, data, end: msg.end === true }
      }
    }
    if (!sendToApp(runId, out) && msg.t !== "mupabort") {
      pending.delete(msg.id)
      answerUpload(conn, msg.id, 503, { error: "The app is not connected; try again", code: "UPLOAD_CHANNEL_DOWN" })
    }
    if (pending.size === 0) uploads.delete(runId)
  }

  /** The app's answer to an upload, forwarded to the connection that asked. An id this run has no upload for is ignored. */
  function deliverUploadResult(runId, msg) {
    const pending = uploads.get(runId)
    const upload = typeof msg.id === "string" ? pending?.get(msg.id) : undefined
    if (!pending || !upload) return
    pending.delete(msg.id)
    if (pending.size === 0) uploads.delete(runId)
    const status = Number(msg.status)
    const body = msg.body && typeof msg.body === "object" && Buffer.byteLength(JSON.stringify(msg.body), "utf8") <= MAX_UPLOAD_ANSWER_BYTES ? msg.body : {}
    answerUpload(upload.conn, msg.id, Number.isInteger(status) && status >= 100 && status <= 599 ? status : 502, body)
  }

  /** A disk failure poisons the run: drop its connections with an error rather than crash or pretend the event was stored. */
  function failRun(run, error) {
    log("run storage failed", run.runId, error instanceof Error ? error.message : error)
    failUploads(run.runId, "the run server could not store the run")
    const conn = run.conn
    run.conn = null
    if (conn && (conn.readyState === 0 || conn.readyState === 1)) conn.close(CLOSE.INTERNAL, "storage error")
    for (const p of run.publishers) p.destroy()
    run.publishers.clear()
  }

  function trimMemory(run) {
    while (run.bytes > maxMemoryBytes && run.events.length > 0 && run.events[0].seq <= run.acked) {
      const dropped = run.events.shift()
      run.bytes -= Buffer.byteLength(dropped.line, "utf8")
      run.firstSeq = run.events.length ? run.events[0].seq : run.lastSeq + 1
    }
  }

  /** Accept one event from the agent process. `seq` is assigned by the publisher (the reporter), monotonic per run from 1. */
  function publish(runId, seq, type, payload) {
    if (!RUN_ID.test(runId) || !Number.isInteger(seq) || seq < 1 || !EVENT_TYPES.has(type)) return false
    const run = getRun(runId)
    if (seq <= run.lastSeq) return true // redelivered by the publisher: already stored
    if (run.finished) return false // nothing may follow the terminal result or error
    let line = JSON.stringify({ seq, type, payload: payload ?? null })
    const size = Buffer.byteLength(line, "utf8")
    if (size > maxEventBytes) line = JSON.stringify({ seq, type, payload: { truncated: true, type, bytes: size } })
    // Disk first: only an event that is on disk enters the index, so a failed write never leaves memory ahead of the log.
    try {
      append(run, line)
    } catch (error) {
      failRun(run, error)
      return false
    }
    if (run.events.length === 0) run.firstSeq = seq
    run.events.push({ seq, line })
    run.lastSeq = seq
    run.bytes += Buffer.byteLength(line, "utf8")
    if (TERMINAL_TYPES.has(type)) run.finished = true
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
    // The new app connection knows nothing of uploads begun on the old one, so they cannot be answered.
    failUploads(runId, "the connection to the app changed; try again")
    if (epoch > run.epoch) {
      try {
        persistEpoch(run, epoch)
      } catch (error) {
        failRun(run, error)
        return ws.close(CLOSE.INTERNAL, "storage error")
      }
    }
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
      if (run.conn === ws) {
        run.conn = null
        failUploads(runId, "the connection to the app dropped; try again")
      }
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
      } else if (msg.t === "mupres") {
        deliverUploadResult(runId, msg)
      } else if (msg.t === "cancel") {
        // Remembered on the run, so a publisher that is not connected right now (or connects later) still gets it on `begin`.
        run.cancelRequested = String(msg.reason ?? "").slice(0, 200)
        const line = cancelLine(run)
        for (const p of run.publishers) p.write(line)
      }
    })
  }

  // ---------------------------------------------------------------- publisher side (the agent process)
  const cancelLine = (run) => JSON.stringify({ op: "cancel", runId: run.runId, reason: run.cancelRequested }) + "\n"
  const publisherServer = net.createServer((conn) => {
    let buf = ""
    let attached = null
    conn.setEncoding("utf8")
    conn.on("data", (chunk) => {
      buf += chunk
      if (Buffer.byteLength(buf, "utf8") > 32 * 1024 * 1024) return conn.destroy()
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
          if (attached.cancelRequested !== null) conn.write(cancelLine(attached))
        } else if (msg.op === "event" && typeof msg.runId === "string") {
          publish(msg.runId, msg.seq, msg.type, msg.payload)
        } else if (msg.op === "up" && attached) {
          relayUpload(attached, conn, msg)
        }
      }
    })
    conn.on("close", () => {
      if (!attached) return
      attached.publishers.delete(conn)
      // Nobody is left to read the answers this connection was waiting for; tell the app to drop what it has buffered.
      const pending = uploads.get(attached.runId)
      for (const [id, upload] of pending ?? []) {
        if (upload.conn !== conn) continue
        pending.delete(id)
        sendToApp(attached.runId, { t: "mupabort", id })
      }
      if (pending?.size === 0) uploads.delete(attached.runId)
    })
    conn.on("error", () => {})
  })

  return {
    runs,
    publish,
    /** Resolves once both listeners are up. */
    async start() {
      if (typeof protectSocket !== "function" && !allowUnprotectedSocket) {
        throw new Error("run server: protectSocket is required (the publisher socket must be restricted to the sandbox user); pass allowUnprotectedSocket to opt out")
      }
      loadExisting()
      fs.mkdirSync(path.dirname(socketPath), { recursive: true })
      fs.rmSync(socketPath, { force: true })
      // Create the socket owner-only from the start, so there is no window where another local user could connect before
      // protectSocket runs.
      const previousUmask = setUmask(0o077)
      try {
        await new Promise((resolve, reject) => {
          publisherServer.once("error", reject)
          publisherServer.listen(socketPath, () => {
            if (previousUmask !== null) setUmask(previousUmask)
            try {
              protectSocket?.(socketPath)
              resolve(undefined)
            } catch (error) {
              publisherServer.close()
              reject(error)
            }
          })
        })
      } catch (error) {
        if (previousUmask !== null) setUmask(previousUmask)
        throw error
      }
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
