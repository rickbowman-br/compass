/**
 * The app's half of the run channel (experimental; off unless AGENT_RUN_CHANNEL=1, see lib/agent-run-channel-runtime.ts).
 *
 * The app opens ONE WebSocket per run to a run server inside the run's sandbox, reads its events, stores them, and acknowledges
 * them. Nothing in the sandbox calls the app's origin for this; every byte flows over a connection the app opened. A disconnect
 * (including every suspend and resume of a sandbox, which closes the socket with 1006) is routine: the tailer reconnects with the
 * last sequence number it stored and the server replays the rest.
 *
 * Wire protocol v1, JSON text frames.
 *   server -> app   {"v":1,"t":"hello","runId","epoch","firstSeq","lastSeq","state"}   once, right after the upgrade
 *                   {"v":1,"t":"ev","seq","type","payload"}                             an event; seq starts at 1, per run
 *                   {"v":1,"t":"hb","ts"}                                               periodic liveness
 *   app -> server   {"t":"ack","seq"}                                                   everything up to seq is stored
 *                   {"t":"cancel","reason"}                                             the run was stopped; wind down
 * The connection URL carries `runId`, `epoch` (our lease epoch) and `from` (the highest seq we have stored; the server replays
 * everything after it). The server honors only the highest epoch it has seen for a run, and closes with:
 *   4000 SUPERSEDED   a newer epoch connected        4001 STALE_EPOCH  we are older than one it has seen
 *   4002 BAD_AUTH     credentials or request refused 4003 GAP          `from` precedes the oldest event it still holds
 *   4100 FINISHED     the run ended and everything was acked
 *
 * One app container owns a run's socket at a time (a lease row, fenced by that epoch). A container that dies or is replaced stops
 * renewing; another adopts the run once the lease lapses.
 *
 * Everything with a side effect is behind `RunChannelStore`, so the tailer is exercised against a fake run server with an
 * in-memory store; the Prisma-backed store is a thin wrapper (lib/agent-run-channel-store.ts). The sandbox side of this protocol is
 * a separate piece and is not part of this module.
 */

import WebSocket from "ws"
import type { RunChannelEndpoint } from "@/lib/sandbox-provider"
import { agentRunOutcomeFromTerminalEvent } from "@/lib/agent-run-callback"
import { DOCS_SAVE_FAILED_NOTICE, isDocsCommit, sanitizeDocsPayload } from "@/lib/agent-run-docs-protocol"
import { AGENT_RUN_EVENT_TYPES, MAX_AGENT_RUN_CALLBACK_BYTES, MAX_AGENT_RUN_CALLBACK_EVENTS, isTerminalAgentRunStatus, type AgentRunEventType } from "@/lib/agent-runs"

/** Close codes. 1006 is what the client sees when the socket just goes away. */
export const RUN_CHANNEL_CLOSE = Object.freeze({ SUPERSEDED: 4000, STALE_EPOCH: 4001, BAD_AUTH: 4002, GAP: 4003, FINISHED: 4100 })

export type ChannelEvent = { seq: number; type: AgentRunEventType; payload: unknown }
export type TerminalOutcome = ReturnType<typeof agentRunOutcomeFromTerminalEvent>

/** Everything the tailer needs from the database. */
export interface RunChannelStore {
  /** Take (or renew as the same owner) the lease. Null when another owner holds an unexpired lease. */
  claim(runId: string, ownerId: string, ttlMs: number): Promise<{ epoch: number } | null>
  /** Extend our lease; false when it is no longer ours (someone adopted the run). */
  renew(runId: string, ownerId: string, epoch: number, ttlMs: number): Promise<boolean>
  release(runId: string, ownerId: string, epoch: number): Promise<void>
  /** Highest sandbox sequence number already stored. */
  lastSeq(runId: string): Promise<number>
  runState(runId: string): Promise<{ status: string } | null>
  append(runId: string, events: ChannelEvent[]): Promise<void>
  heartbeat(runId: string): Promise<void>
  finalize(runId: string, outcome: TerminalOutcome): Promise<void>
  /**
   * The docs phase (lib/agent-run-docs-channel.ts). Reconciles the run's uploaded doc tree if a complete, unsettled upload is
   * stored, and returns the outcome (null when the run uploaded none). Idempotent. A store without it stores `docs` events and
   * does nothing else.
   */
  settleDocs?(runId: string): Promise<{ notice: string | null } | null>
  /** Runs on the channel whose lease has lapsed and that are still running. */
  listAdoptable(limit: number): Promise<string[]>
}

export type RunChannelOutcome = "finished" | "canceled" | "not_owner" | "superseded" | "lost_ownership" | "unauthorized" | "stopped"

export type RunChannelLog = (event: string, fields: Record<string, unknown>) => void

export type OpenChannelSocket = (url: string, headers: Record<string, string>) => WebSocket

export const defaultOpenSocket: OpenChannelSocket = (url, headers) =>
  new WebSocket(url, { headers, handshakeTimeout: 20_000, maxPayload: 16 * 1024 * 1024 })

export type TailerOptions = {
  runId: string
  ownerId: string
  store: RunChannelStore
  /** Fresh credentials for each connection attempt (they may be short-lived). */
  getEndpoint: () => Promise<RunChannelEndpoint>
  openSocket?: OpenChannelSocket
  log?: RunChannelLog
  leaseMs?: number
  renewMs?: number
  flushMs?: number
  cancelPollMs?: number
  /** No frame (not even a heartbeat) for this long means the connection is dead. */
  silenceMs?: number
  backoffMs?: readonly number[]
  sleep?: (ms: number) => Promise<void>
}

const DEFAULT_BACKOFF = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const
const EVENT_TYPES = new Set<string>(AGENT_RUN_EVENT_TYPES)

type SessionEnd = { kind: "closed"; code: number; reason: string } | { kind: "finished" } | { kind: "canceled" } | { kind: "lost_ownership" } | { kind: "stopped" }

/** An option explicitly set to undefined must not erase a default (a spread would). */
function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message.slice(0, 160) : String(error))

/**
 * What the user should be told about their docs before the answer is stored. The sandbox cannot know (it has no way to hear back
 * over the channel), so the app appends it. When the outcome cannot be determined at all the answer still goes out, with the same
 * "may not have saved" notice the HTTP path uses.
 */
async function docsNotice(store: RunChannelStore, runId: string, log: RunChannelLog): Promise<string | null> {
  try {
    return (await store.settleDocs?.(runId))?.notice ?? null
  } catch (error) {
    log("docs_notice_failed", { runId, message: messageOf(error) })
    return DOCS_SAVE_FAILED_NOTICE
  }
}

export class RunChannelTailer {
  private readonly o: Required<Omit<TailerOptions, "openSocket" | "log" | "sleep">> & { openSocket: OpenChannelSocket; log: RunChannelLog; sleep: (ms: number) => Promise<void> }
  private stopRequested = false
  private current: WebSocket | null = null
  private epoch = 0
  private lastHelloFirstSeq = 1
  /** Set when a connection got as far as the server's hello, so a later failure starts the backoff over. */
  private connectedOnce = false

  constructor(opts: TailerOptions) {
    this.o = {
      leaseMs: 45_000,
      renewMs: 10_000,
      flushMs: 100,
      cancelPollMs: 2_000,
      silenceMs: 45_000,
      backoffMs: DEFAULT_BACKOFF,
      openSocket: defaultOpenSocket,
      log: () => {},
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...(definedOnly(opts) as TailerOptions),
    }
  }

  /** Ask the tailer to stop at the next opportunity (container shutdown). The lease is left to lapse so another container adopts. */
  stop() {
    this.stopRequested = true
    this.current?.terminate()
  }

  async run(): Promise<RunChannelOutcome> {
    const { runId, ownerId, store, log } = this.o
    const claim = await store.claim(runId, ownerId, this.o.leaseMs)
    if (!claim) {
      log("not_owner", { runId })
      return "not_owner"
    }
    this.epoch = claim.epoch
    log("claimed", { runId, epoch: this.epoch })

    let attempt = 0
    let overrideFrom: number | null = null
    while (!this.stopRequested) {
      const state = await store.runState(runId)
      if (!state || isTerminalAgentRunStatus(state.status)) {
        await store.release(runId, ownerId, this.epoch).catch(() => {})
        log("run_terminal", { runId, status: state?.status ?? "missing" })
        return "finished"
      }
      const from = overrideFrom ?? (await store.lastSeq(runId))
      overrideFrom = null
      let end: SessionEnd
      try {
        end = await this.session(from)
      } catch (error) {
        end = { kind: "closed", code: 1006, reason: error instanceof Error ? error.message.slice(0, 120) : "error" }
      }
      if (this.stopRequested) return "stopped"

      if (end.kind === "finished") {
        await store.release(runId, ownerId, this.epoch).catch(() => {})
        return "finished"
      }
      if (end.kind === "canceled") return "canceled"
      if (end.kind === "lost_ownership") return "lost_ownership"
      if (end.kind === "stopped") return "stopped"

      if (this.connectedOnce) {
        attempt = 0
        this.connectedOnce = false
      }
      log("closed", { runId, epoch: this.epoch, code: end.code, reason: end.reason, attempt })
      if (end.code === RUN_CHANNEL_CLOSE.FINISHED) {
        await store.release(runId, ownerId, this.epoch).catch(() => {})
        return "finished"
      }
      if (end.code === RUN_CHANNEL_CLOSE.SUPERSEDED || end.code === RUN_CHANNEL_CLOSE.STALE_EPOCH) return "superseded"
      if (end.code === RUN_CHANNEL_CLOSE.BAD_AUTH) {
        attempt += 1
        if (attempt >= 5) return "unauthorized"
      } else if (end.code === RUN_CHANNEL_CLOSE.GAP) {
        // Events between our stored sequence and the sandbox's oldest held one are gone: carry on from what it still has.
        const firstSeq = this.lastHelloFirstSeq
        overrideFrom = firstSeq > 1 ? firstSeq - 1 : null
        attempt = 0
        continue
      } else {
        attempt += 1
      }
      const wait = this.o.backoffMs[Math.min(attempt - 1, this.o.backoffMs.length - 1)] ?? 30_000
      await this.o.sleep(wait)
    }
    return "stopped"
  }

  /** One connection, from open to close. Resolves with why it ended. */
  private async session(from: number): Promise<SessionEnd> {
    const { runId, ownerId, store, log } = this.o
    const endpoint = await this.o.getEndpoint()
    // stop() may have arrived while the endpoint was being looked up, when there was no socket yet to terminate.
    if (this.stopRequested) return { kind: "stopped" }
    const url = new URL(endpoint.url)
    url.searchParams.set("runId", runId)
    url.searchParams.set("epoch", String(this.epoch))
    url.searchParams.set("from", String(from))
    const ws = this.o.openSocket(url.toString(), endpoint.headers)
    this.current = ws

    return new Promise<SessionEnd>((resolve) => {
      let settled = false
      let queue: ChannelEvent[] = []
      let flushing = false
      let flushTimer: NodeJS.Timeout | undefined
      let lastFrameAt = Date.now()
      let lastHeartbeatWrite = 0
      let terminalSeen = false
      let cancelling = false
      const timers: NodeJS.Timeout[] = []

      const settle = (end: SessionEnd) => {
        if (settled) return
        settled = true
        clearTimeout(flushTimer)
        for (const t of timers) clearInterval(t)
        this.current = null
        try {
          ws.removeAllListeners()
          ws.on("error", () => {})
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate()
        } catch {
          /* already gone */
        }
        resolve(end)
      }

      const scheduleFlush = () => {
        if (flushTimer || flushing) return
        flushTimer = setTimeout(() => void flush(), this.o.flushMs)
      }

      const takeBatch = () => {
        const batch: ChannelEvent[] = []
        let bytes = 0
        while (queue.length > 0 && batch.length < MAX_AGENT_RUN_CALLBACK_EVENTS) {
          const size = Buffer.byteLength(JSON.stringify(queue[0]!.payload ?? null), "utf8")
          if (batch.length > 0 && bytes + size > MAX_AGENT_RUN_CALLBACK_BYTES - 16 * 1024) break
          batch.push(queue.shift()!)
          bytes += size
        }
        return batch
      }

      const flush = async () => {
        flushTimer = undefined
        if (flushing || settled) return
        flushing = true
        try {
          while (queue.length > 0 && !settled) {
            const batch = takeBatch()
            try {
              await store.append(runId, batch)
            } catch (error) {
              // Storing failed (database trouble, or the run is already terminal). Drop the connection and resync from what IS
              // stored: the run server replays everything after it, so nothing is lost and nothing is duplicated.
              log("append_failed", { runId, message: messageOf(error) })
              queue = []
              settle({ kind: "closed", code: 1006, reason: "append failed" })
              return
            }
            // The doc tree is reconciled as soon as its commit is stored, before the ack: the sandbox's terminal event follows the
            // commit in sequence order, so by the time it is finalized below the outcome is known.
            if (store.settleDocs && batch.some((e) => e.type === "docs" && isDocsCommit(e.payload))) {
              try {
                await store.settleDocs(runId)
              } catch (error) {
                // Not fatal: the same call is made again before the run is finalized, which is the attempt that decides the notice.
                log("docs_settle_failed", { runId, message: messageOf(error) })
              }
            }
            const last = batch[batch.length - 1]!.seq
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ack", seq: last }))
            const terminal = [...batch].reverse().find((e) => e.type === "result" || e.type === "error")
            if (terminal && !terminalSeen) {
              terminalSeen = true
              try {
                let outcome = agentRunOutcomeFromTerminalEvent(terminal)
                if (outcome.status === "SUCCEEDED" && store.settleDocs) {
                  const notice = await docsNotice(store, runId, log)
                  if (notice) outcome = { ...outcome, text: outcome.text ? `${outcome.text}\n\n${notice}` : notice }
                }
                await store.finalize(runId, outcome)
                log("finalized", { runId, type: terminal.type })
              } catch (error) {
                log("finalize_failed", { runId, message: messageOf(error) })
                terminalSeen = false
                settle({ kind: "closed", code: 1006, reason: "finalize failed" })
                return
              }
            }
          }
        } finally {
          flushing = false
          if (queue.length > 0 && !settled) scheduleFlush()
        }
      }

      ws.on("open", () => {
        lastFrameAt = Date.now()
        log("open", { runId, epoch: this.epoch, from })
      })
      ws.on("error", (error) => log("socket_error", { runId, message: error.message.slice(0, 160) }))
      ws.on("close", (code, reason) => {
        // Let anything still buffered (and a result in the middle of being finalized) reach the database before we report the close.
        void (async () => {
          const started = Date.now()
          while ((flushing || queue.length > 0) && Date.now() - started < 5_000) {
            if (flushing) await new Promise((r) => setTimeout(r, 10))
            else await flush()
          }
          settle({ kind: "closed", code, reason: reason.toString() })
        })()
      })
      ws.on("message", (data, isBinary) => {
        lastFrameAt = Date.now()
        if (isBinary) return
        let frame: { t?: string; seq?: number; type?: string; payload?: unknown; firstSeq?: number }
        try {
          frame = JSON.parse(data.toString())
        } catch {
          return
        }
        if (frame.t === "hello") {
          this.connectedOnce = true
          this.lastHelloFirstSeq = typeof frame.firstSeq === "number" ? frame.firstSeq : 1
        } else if (frame.t === "ev" && typeof frame.seq === "number" && typeof frame.type === "string" && EVENT_TYPES.has(frame.type)) {
          queue.push({ seq: frame.seq, type: frame.type as AgentRunEventType, payload: (frame.type === "docs" ? sanitizeDocsPayload(frame.payload) : frame.payload) ?? null })
          scheduleFlush()
        } else if (frame.t === "hb") {
          const now = Date.now()
          if (now - lastHeartbeatWrite > 10_000) {
            lastHeartbeatWrite = now
            void store.heartbeat(runId).catch(() => {})
          }
        }
      })

      // Our lease, and a way out if it is no longer ours.
      timers.push(
        setInterval(() => {
          void (async () => {
            try {
              const ok = await store.renew(runId, ownerId, this.epoch, this.o.leaseMs)
              if (!ok) {
                log("lost_ownership", { runId, epoch: this.epoch })
                settle({ kind: "lost_ownership" })
              }
            } catch {
              /* a failed renewal is retried; the lease outlives a few of them */
            }
          })()
        }, this.o.renewMs),
      )
      // A user pressed stop (or the sweeper ended the run): tell the sandbox, then let go.
      timers.push(
        setInterval(() => {
          void (async () => {
            try {
              const state = await store.runState(runId)
              if (state && isTerminalAgentRunStatus(state.status) && !terminalSeen && !cancelling) {
                cancelling = true
                if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "cancel", reason: state.status.toLowerCase() }))
                log("cancel_sent", { runId, status: state.status })
                await new Promise((r) => setTimeout(r, 200))
                settle({ kind: "canceled" })
              }
            } catch {
              /* try again on the next poll */
            }
          })()
        }, this.o.cancelPollMs),
      )
      // A silent connection (no event, no heartbeat) is a dead one even if TCP has not noticed.
      timers.push(
        setInterval(() => {
          if (Date.now() - lastFrameAt > this.o.silenceMs) {
            log("silent", { runId, afterMs: Date.now() - lastFrameAt })
            settle({ kind: "closed", code: 1006, reason: "silent" })
          }
        }, Math.max(1_000, Math.floor(this.o.silenceMs / 4))),
      )
    })
  }
}

// ── Local registry and adoption ──────────────────────────────────────────────

export type ChannelManagerOptions = {
  store: RunChannelStore
  ownerId: string
  /** Resolves the run's sandbox and returns its channel address; throws when the sandbox is gone. */
  endpointFor: (runId: string) => Promise<RunChannelEndpoint>
  log?: RunChannelLog
  openSocket?: OpenChannelSocket
  tailer?: Partial<Pick<TailerOptions, "leaseMs" | "renewMs" | "flushMs" | "cancelPollMs" | "silenceMs" | "backoffMs" | "sleep">>
  adoptEveryMs?: number
}

/** Tracks the tailers this container is running and adopts runs whose owner has gone away. */
export class RunChannelManager {
  private readonly tailers = new Map<string, RunChannelTailer>()
  private adoptTimer: NodeJS.Timeout | undefined

  constructor(private readonly o: ChannelManagerOptions) {}

  get active(): string[] {
    return [...this.tailers.keys()]
  }

  /** Start tailing a run in this container. A no-op when it already is. Resolves with how the tailer ended. */
  track(runId: string): Promise<RunChannelOutcome> {
    if (this.tailers.has(runId)) return Promise.resolve("stopped")
    const tailer = new RunChannelTailer({
      runId,
      ownerId: this.o.ownerId,
      store: this.o.store,
      getEndpoint: () => this.o.endpointFor(runId),
      openSocket: this.o.openSocket,
      log: this.o.log,
      ...this.o.tailer,
    })
    this.tailers.set(runId, tailer)
    return tailer.run().finally(() => this.tailers.delete(runId))
  }

  /** Adopt runs whose lease lapsed (a deploy, a scale-in, a crash). Returns the ids it started. */
  async adoptOnce(limit = 10): Promise<string[]> {
    const ids = (await this.o.store.listAdoptable(limit)).filter((id) => !this.tailers.has(id))
    for (const id of ids) {
      void this.track(id).catch((error) => this.o.log?.("adopt_failed", { runId: id, message: messageOf(error) }))
    }
    return ids
  }

  startAdopter() {
    if (this.adoptTimer) return
    this.adoptTimer = setInterval(() => void this.adoptOnce().catch(() => {}), this.o.adoptEveryMs ?? 10_000)
    this.adoptTimer.unref?.()
  }

  stopAll() {
    if (this.adoptTimer) clearInterval(this.adoptTimer)
    this.adoptTimer = undefined
    for (const t of this.tailers.values()) t.stop()
  }
}
