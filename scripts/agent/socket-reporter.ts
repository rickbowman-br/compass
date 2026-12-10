// Run-event reporter for the app-initiated run channel (lib/agent-run-channel.ts). Same surface as RunReporter
// (run-reporter.ts) so a turn entry script can use either, but nothing leaves the sandbox: events go to the run server
// (scripts/sandbox/run-server.mjs) over a unix socket that only the sandbox user can open, and the Compass app reads them
// from there over a WebSocket it opened itself. Meant to be written into the sandbox next to the entry script, so it must
// stay strip-only TypeScript (no parameter properties, enums or namespaces; see __tests__/agent-entry-scripts.test.ts).
//
// - `seq` is assigned here, monotonic per run from 1, exactly as RunReporter does, so the database's unique (run, seq)
//   makes any redelivery harmless.
// - The run server sends `{"op":"cancel"}` on the same socket when the app wants the run stopped; that sets
//   `canceledStatus`, which an entry script treats as "stop now".
// - There is no heartbeat here: the run server sends its own, which also covers an agent process that has hung.

import net from "node:net"

export type SocketRunEventType = "status" | "agent" | "result" | "error" | "heartbeat" | "session"

/** One event larger than this is replaced by a marker rather than blowing the batch (same cap as run-reporter.ts). */
const MAX_EVENT_BYTES = 64 * 1024
const RECONNECT_MS = 250
const FINISH_WAIT_MS = 10_000
/** Cap on lines held while disconnected. Past it the oldest non-terminal events are dropped (and noted) rather than growing without bound. */
const MAX_UNCONFIRMED_EVENTS = 5_000
const MAX_UNCONFIRMED_BYTES = 16 * 1024 * 1024
/** The reconnect loop retries every RECONNECT_MS; its failures are logged at most this often. */
const NOTE_INTERVAL_MS = 30_000

export class SocketRunReporter {
  /** Set when the app asked for the run to stop. */
  canceledStatus: string | undefined
  /** Called once when the app asks for the run to stop, so the caller can abort in-flight work instead of waiting for its next checkpoint. */
  onCancel: (() => void) | undefined

  private readonly runId: string
  private readonly socketPath: string
  private readonly note: (message: string) => void
  private socket: net.Socket | undefined
  private connected = false
  private stopped = false
  private nextSeq = 1
  /** Lines written to the socket but not yet confirmed flushed, plus lines waiting for a connection. Resent after a reconnect. */
  private unconfirmed: { seq: number; line: string; type: SocketRunEventType; bytes: number }[] = []
  private unconfirmedBytes = 0
  private dropped = 0
  private lastNoteAt = 0
  private suppressedNotes = 0
  private reconnect: NodeJS.Timeout | undefined

  // Fields are declared and assigned explicitly: parameter properties are codegen syntax and abort the process at load.
  constructor(runId: string, socketPath: string, note: (message: string) => void) {
    this.runId = runId
    this.socketPath = socketPath
    this.note = note
  }

  start() {
    this.connect()
  }

  enqueue(type: SocketRunEventType, payload: unknown) {
    let body = payload
    const bytes = Buffer.byteLength(JSON.stringify(payload ?? null), "utf8")
    if (bytes > MAX_EVENT_BYTES) body = { truncated: true, type, bytes }
    const seq = this.nextSeq++
    const line = JSON.stringify({ op: "event", runId: this.runId, seq, type, payload: body ?? null }) + "\n"
    const lineBytes = Buffer.byteLength(line, "utf8")
    this.unconfirmed.push({ seq, line, type, bytes: lineBytes })
    this.unconfirmedBytes += lineBytes
    this.boundUnconfirmed()
    if (this.connected) this.socket?.write(line, (error) => this.confirmIfWritten(seq, error))
  }

  /** Resolves when every enqueued event has been handed to the run server (or the wait runs out). True when it did. */
  async flush(): Promise<boolean> {
    const deadline = Date.now() + FINISH_WAIT_MS
    while (this.unconfirmed.length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    return this.unconfirmed.length === 0
  }

  async finish(type: "result" | "error", payload: unknown) {
    if (this.canceledStatus) {
      this.note(`run already terminal (${this.canceledStatus}); not reporting ${type}`)
      this.close()
      return
    }
    this.enqueue(type, payload)
    await this.flush()
    this.close()
  }

  /** Drops the oldest events that are not terminal once the backlog is too big. The run server accepts a seq gap. */
  private boundUnconfirmed() {
    while (this.unconfirmed.length > MAX_UNCONFIRMED_EVENTS || this.unconfirmedBytes > MAX_UNCONFIRMED_BYTES) {
      const index = this.unconfirmed.findIndex((entry) => entry.type !== "result" && entry.type !== "error")
      if (index < 0) return
      const [removed] = this.unconfirmed.splice(index, 1)
      this.unconfirmedBytes -= removed!.bytes
      this.dropped++
      if (this.dropped === 1) this.note("run socket: backlog too large while disconnected; dropping the oldest events")
    }
  }

  /** Reports a connection problem, but not on every 250 ms retry. */
  private noteRateLimited(message: string) {
    const now = Date.now()
    if (now - this.lastNoteAt < NOTE_INTERVAL_MS) {
      this.suppressedNotes++
      return
    }
    this.lastNoteAt = now
    const suffix = this.suppressedNotes > 0 ? ` (${this.suppressedNotes} similar messages suppressed)` : ""
    this.suppressedNotes = 0
    this.note(message + suffix)
  }

  private close() {
    this.stopped = true
    clearTimeout(this.reconnect)
    this.socket?.end()
  }

  /** A write callback with an error means the line never reached the run server: keep it for the next connection. */
  private confirmIfWritten(seq: number, error?: Error | null) {
    if (error) return
    const index = this.unconfirmed.findIndex((entry) => entry.seq === seq)
    if (index < 0) return
    this.unconfirmedBytes -= this.unconfirmed[index]!.bytes
    this.unconfirmed.splice(index, 1)
  }

  private connect() {
    if (this.stopped) return
    const socket = net.connect(this.socketPath)
    // The connection must never be the reason the process stays alive: when the run is canceled the entry script returns without
    // calling finish(), and an open socket would hold the process (and the sandbox command) until its timeout. finish() waits for
    // its own flush with a timer, which does keep the loop alive for as long as it needs to.
    socket.unref()
    this.socket = socket
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("connect", () => {
      this.connected = true
      socket.write(JSON.stringify({ op: "begin", runId: this.runId }) + "\n")
      // Anything not confirmed yet is resent; the run server ignores a seq it already has.
      for (const entry of this.unconfirmed) socket.write(entry.line, (error) => this.confirmIfWritten(entry.seq, error))
    })
    socket.on("data", (chunk) => {
      buffer += chunk
      let newline = buffer.indexOf("\n")
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf("\n")
        try {
          const message = JSON.parse(line) as { op?: string; reason?: string }
          if (message.op === "cancel" && !this.canceledStatus) {
            this.canceledStatus = message.reason ? `CANCELED (${message.reason})` : "CANCELED"
            try {
              this.onCancel?.()
            } catch {
              /* aborting is best effort; the per-message checkpoint still stops the run */
            }
          }
        } catch {
          /* not for us */
        }
      }
    })
    const lost = () => {
      this.connected = false
      if (this.stopped) return
      clearTimeout(this.reconnect)
      this.reconnect = setTimeout(() => this.connect(), RECONNECT_MS)
      this.reconnect.unref?.()
    }
    socket.on("error", (error) => {
      if (!this.stopped) this.noteRateLimited(`run socket: ${error.message}`)
    })
    socket.on("close", lost)
  }
}
