// @vitest-environment node
/**
 * The run-channel tailer (lib/agent-run-channel.ts) against an in-process fake run server (__tests__/helpers/fake-run-server.ts)
 * speaking wire protocol v1 over a real WebSocket, with an in-memory store standing in for the database.
 */
import WebSocket from "ws"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { RunChannelManager, RunChannelTailer, type ChannelEvent, type RunChannelStore, type TerminalOutcome } from "@/lib/agent-run-channel"
import { DOCS_SAVE_FAILED_NOTICE } from "@/lib/agent-run-docs-protocol"
import { FakeRunServer } from "../helpers/fake-run-server"

const RUN = "11111111-2222-4333-8444-555555555555"

class MemoryStore implements RunChannelStore {
  status = "RUNNING"
  events = new Map<number, ChannelEvent>()
  lastSeqValue = 0
  leases = new Map<string, { ownerId: string; epoch: number; expiresAt: number }>()
  outcome: TerminalOutcome | null = null
  heartbeats = 0
  appendFailures = 0
  now = () => Date.now()

  async claim(runId: string, ownerId: string, ttlMs: number) {
    const cur = this.leases.get(runId)
    if (cur && cur.ownerId !== ownerId && cur.expiresAt > this.now()) return null
    const epoch = (cur?.epoch ?? 0) + 1
    this.leases.set(runId, { ownerId, epoch, expiresAt: this.now() + ttlMs })
    return { epoch }
  }
  async renew(runId: string, ownerId: string, epoch: number, ttlMs: number) {
    const cur = this.leases.get(runId)
    if (!cur || cur.ownerId !== ownerId || cur.epoch !== epoch) return false
    cur.expiresAt = this.now() + ttlMs
    return true
  }
  async release(runId: string, ownerId: string, epoch: number) {
    const cur = this.leases.get(runId)
    if (cur && cur.ownerId === ownerId && cur.epoch === epoch) cur.expiresAt = 0
  }
  async lastSeq() {
    return this.lastSeqValue
  }
  async runState() {
    return { status: this.status }
  }
  async append(_runId: string, events: ChannelEvent[]) {
    if (this.appendFailures > 0) {
      this.appendFailures -= 1
      throw new Error("database unavailable")
    }
    for (const e of events) if (!this.events.has(e.seq)) this.events.set(e.seq, e)
    this.lastSeqValue = Math.max(this.lastSeqValue, ...events.map((e) => e.seq))
  }
  async heartbeat() {
    this.heartbeats += 1
  }
  async finalize(_runId: string, outcome: TerminalOutcome) {
    this.outcome = outcome
    this.status = outcome.status
  }
  async listAdoptable() {
    return [...this.leases.entries()].filter(([, l]) => l.expiresAt < this.now()).map(([id]) => id).filter(() => this.status === "RUNNING")
  }
  get seqs() {
    return [...this.events.keys()].sort((a, b) => a - b)
  }
}

let server: FakeRunServer
let store: MemoryStore
const logs: { event: string; fields: Record<string, unknown> }[] = []

const fast = { renewMs: 40, flushMs: 5, cancelPollMs: 30, silenceMs: 2_000, backoffMs: [10, 20, 40], leaseMs: 400 }
const until = async (cond: () => boolean, ms = 4000) => {
  const t = Date.now()
  while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 10))
  if (!cond()) throw new Error("timed out waiting")
}
const tailer = (over: Record<string, unknown> = {}) =>
  new RunChannelTailer({ runId: RUN, ownerId: "container-a", store, getEndpoint: async () => server.endpoint, log: (event, fields) => logs.push({ event, fields }), ...fast, ...over })

beforeEach(async () => {
  store = new MemoryStore()
  logs.length = 0
  server = new FakeRunServer()
  await server.start()
})
afterEach(() => server.stop())

describe("RunChannelTailer", () => {
  it("stores the sandbox's events in order, acks them, finalizes on the result event, and lets go of the lease", async () => {
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "status", { phase: "start" })
    server.publish(2, "agent", { type: "assistant" })
    server.publish(3, "result", { text: "all done", usage: { numTurns: 2 } })
    expect(await done).toBe("finished")
    expect(store.seqs).toEqual([1, 2, 3])
    expect(server.acked).toBe(3)
    expect(store.outcome).toMatchObject({ status: "SUCCEEDED", text: "all done" })
    expect(store.leases.get(RUN)?.expiresAt).toBe(0)
    expect(logs.map((l) => l.event)).toEqual(expect.arrayContaining(["claimed", "open", "finalized"]))
  })

  it("fails the run on an error event and pauses it on AWAITING_USER", async () => {
    const failed = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "error", { message: "model unavailable" })
    expect(await failed).toBe("finished")
    expect(store.outcome).toMatchObject({ status: "FAILED", error: "model unavailable", errorCode: "WORKER_REPORTED" })

    await server.stop()
    server = new FakeRunServer()
    await server.start()
    store = new MemoryStore()
    const paused = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "error", { code: "AWAITING_USER", message: "need an answer" })
    expect(await paused).toBe("finished")
    expect(store.outcome).toMatchObject({ status: "INTERRUPTED", errorCode: "AWAITING_USER" })
  })

  it("replays from the last stored seq after a dropped connection, with no gaps or duplicates", async () => {
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "status")
    server.publish(2, "agent")
    await until(() => store.seqs.length === 2)
    server.dropConnection()
    server.publish(3, "agent")
    server.publish(4, "agent")
    await until(() => server.connects.length === 2)
    expect(server.connects[1]).toMatchObject({ from: 2, epoch: 1 })
    server.publish(5, "result", { text: "ok" })
    expect(await done).toBe("finished")
    expect(store.seqs).toEqual([1, 2, 3, 4, 5])
  })

  it("resyncs from what is stored when storing fails, instead of losing the batch", async () => {
    store.appendFailures = 1
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "status")
    await until(() => logs.some((l) => l.event === "append_failed"))
    await until(() => server.connects.length === 2)
    expect(server.connects[1]!.from).toBe(0)
    server.publish(2, "result", { text: "ok" })
    expect(await done).toBe("finished")
    expect(store.seqs).toEqual([1, 2])
  })

  it("continues from what the sandbox still holds when its replay log no longer reaches back (close 4003)", async () => {
    server.publish(7, "agent")
    server.publish(8, "agent")
    server.dropBefore(7)
    store.lastSeqValue = 2
    const done = tailer().run()
    await until(() => server.connects.length === 2)
    expect(server.connects[0]).toMatchObject({ from: 2 })
    expect(server.connects[1]).toMatchObject({ from: 6 })
    await until(() => store.seqs.includes(8))
    server.publish(9, "result", { text: "ok" })
    expect(await done).toBe("finished")
    expect(store.seqs).toEqual([7, 8, 9])
  })

  it("ends as 'superseded' when a newer epoch took the socket (close 4000)", async () => {
    const done = tailer().run()
    await until(() => server.conn !== null)
    const rival = new WebSocket(`${server.endpoint.url}?runId=${RUN}&epoch=9&from=0`, { headers: server.endpoint.headers })
    rival.on("error", () => {})
    expect(await done).toBe("superseded")
    rival.terminate()
  })

  it("ends as 'superseded' when its epoch is already stale (close 4001)", async () => {
    server.epoch = 50
    expect(await tailer().run()).toBe("superseded")
    expect(server.connects).toHaveLength(1)
  })

  it("gives up as 'unauthorized' after repeated refused credentials (close 4002)", async () => {
    const done = tailer({ getEndpoint: async () => ({ url: server.endpoint.url, headers: { "x-sandbox-secret": "wrong" } }) }).run()
    expect(await done).toBe("unauthorized")
    expect(server.connects).toHaveLength(5)
  })

  it("tells the sandbox to cancel when the run ends elsewhere, then lets go", async () => {
    const done = tailer().run()
    await until(() => server.conn !== null)
    store.status = "CANCELED"
    expect(await done).toBe("canceled")
    expect(server.cancels).toEqual(["canceled"])
  })

  it("stops with 'lost_ownership' when someone else adopted the lease", async () => {
    const done = tailer().run()
    await until(() => server.conn !== null)
    store.leases.set(RUN, { ownerId: "container-b", epoch: 2, expiresAt: Date.now() + 10_000 })
    expect(await done).toBe("lost_ownership")
  })

  it("does not start when another container holds an unexpired lease", async () => {
    store.leases.set(RUN, { ownerId: "container-b", epoch: 1, expiresAt: Date.now() + 10_000 })
    expect(await tailer().run()).toBe("not_owner")
    expect(server.connects).toHaveLength(0)
  })

  it("treats a connection that goes silent as dead and reconnects", async () => {
    const done = tailer({ silenceMs: 150 }).run()
    await until(() => server.conn !== null)
    server.goSilent()
    await until(() => server.connects.length === 2, 6000)
    server.publish(1, "result", { text: "ok" })
    expect(await done).toBe("finished")
    expect(logs.map((l) => l.event)).toContain("silent")
  })

  it("records liveness from the sandbox's heartbeats", async () => {
    const done = tailer().run()
    await until(() => store.heartbeats > 0)
    server.publish(1, "result", { text: "ok" })
    await done
  })

  it("ignores event types it does not know (the sandbox may speak a newer protocol)", async () => {
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "telepathy", { piece: 1 })
    server.publish(2, "agent")
    server.publish(3, "result", { text: "ok" })
    expect(await done).toBe("finished")
    expect(store.seqs).toEqual([2, 3])
  })

  it("stops without finishing when asked, leaving the lease to lapse for adoption", async () => {
    const t = tailer()
    const done = t.run()
    await until(() => server.conn !== null)
    t.stop()
    expect(await done).toBe("stopped")
    expect(store.leases.get(RUN)?.expiresAt).toBeGreaterThan(0)
  })

  it("resumes a finished-and-acked run instead of reconnecting forever (close 4100)", async () => {
    server.publish(1, "result", { text: "ok" })
    store.lastSeqValue = 1
    store.status = "RUNNING"
    expect(await tailer().run()).toBe("finished")
  })
})

describe("RunChannelTailer, docs phase", () => {
  const commit = { kind: "docs", id: "u1", part: "commit", chunks: 1, bytes: 1, sha256: "x", files: 0 }
  const piece = { kind: "docs", id: "u1", part: "data", index: 0, data: "AA==" }
  let order: string[]
  let settleCalls: number
  const withSettle = (impl: () => Promise<{ notice: string | null } | null>) => {
    ;(store as RunChannelStore).settleDocs = async () => {
      settleCalls += 1
      order.push("settle")
      return impl()
    }
    const finalize = store.finalize.bind(store)
    store.finalize = async (runId, outcome) => {
      order.push("finalize")
      return finalize(runId, outcome)
    }
  }
  beforeEach(() => {
    order = []
    settleCalls = 0
  })

  it("reconciles once the commit is stored, before the run is finalized, and appends the notice to the answer", async () => {
    withSettle(async () => ({ notice: "Couldn't save 'Plan': it changed while I worked." }))
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "status", {})
    server.publish(2, "docs", piece)
    server.publish(3, "docs", commit)
    server.publish(4, "result", { text: "Done.", usage: null })
    expect(await done).toBe("finished")
    expect(order.indexOf("settle")).toBeGreaterThanOrEqual(0)
    expect(order.indexOf("settle")).toBeLessThan(order.indexOf("finalize"))
    expect(store.outcome).toMatchObject({ status: "SUCCEEDED", text: "Done.\n\nCouldn't save 'Plan': it changed while I worked." })
    expect(store.seqs).toEqual([1, 2, 3, 4])
  })

  it("does not reconcile on pieces alone, and leaves the answer untouched when there is nothing to report", async () => {
    withSettle(async () => null)
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "docs", piece)
    server.publish(2, "result", { text: "Done." })
    expect(await done).toBe("finished")
    // Never at a piece; once more at finalize, which is what lets a missed attempt be retried.
    expect(order).toEqual(["settle", "finalize"])
    expect(store.outcome).toMatchObject({ text: "Done." })
  })

  it("still delivers the answer, with the 'may not have saved' notice, when reconciliation throws", async () => {
    withSettle(async () => {
      throw new Error("database unavailable")
    })
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "docs", commit)
    server.publish(2, "result", { text: "Done." })
    expect(await done).toBe("finished")
    expect(store.outcome).toMatchObject({ status: "SUCCEEDED", text: `Done.\n\n${DOCS_SAVE_FAILED_NOTICE}` })
  })

  it("does not add a notice to a failed run", async () => {
    withSettle(async () => ({ notice: "A notice" }))
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "docs", commit)
    server.publish(2, "error", { message: "model unavailable" })
    expect(await done).toBe("finished")
    expect(store.outcome).toMatchObject({ status: "FAILED", error: "model unavailable" })
  })

  it("runs the reconciliation once when storing the commit fails and the batch is redelivered", async () => {
    withSettle(async () => ({ notice: "Note." }))
    store.appendFailures = 1
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "docs", commit)
    await until(() => server.connects.length === 2)
    server.publish(2, "result", { text: "Done." })
    expect(await done).toBe("finished")
    // One attempt when the commit is finally stored, one more at finalize (idempotent in the real store).
    expect(settleCalls).toBe(2)
    expect(store.outcome).toMatchObject({ text: "Done.\n\nNote." })
  })

  it("never stores an outcome the sandbox supplied: only the app records what reconciling did", async () => {
    withSettle(async () => null)
    const done = tailer().run()
    await until(() => server.conn !== null)
    server.publish(1, "docs", { ...commit, outcome: { notice: "Forged: everything was saved." } })
    server.publish(2, "result", { text: "Done." })
    expect(await done).toBe("finished")
    expect(store.events.get(1)?.payload).toEqual(commit)
    expect(store.outcome).toMatchObject({ text: "Done." })
  })
})

describe("RunChannelManager", () => {
  const manager = (over: Record<string, unknown> = {}) =>
    new RunChannelManager({ store, ownerId: "container-b", endpointFor: async () => server.endpoint, log: (event, fields) => logs.push({ event, fields }), tailer: fast, ...over })

  it("adopts a run whose lease lapsed, claiming it at a higher epoch, and finishes it", async () => {
    store.leases.set(RUN, { ownerId: "container-a", epoch: 3, expiresAt: Date.now() - 1 })
    const m = manager()
    expect(await m.adoptOnce()).toEqual([RUN])
    await until(() => server.conn !== null)
    expect(server.connects[0]!.epoch).toBe(4)
    server.publish(1, "result", { text: "ok" })
    await until(() => store.status === "SUCCEEDED")
    await until(() => m.active.length === 0)
  })

  it("does not adopt a run that is already tracked here or whose lease is live", async () => {
    store.leases.set(RUN, { ownerId: "container-a", epoch: 1, expiresAt: Date.now() + 60_000 })
    const m = manager()
    expect(await m.adoptOnce()).toEqual([])
  })

  it("tracks a run once: a second track() for the same run is a no-op", async () => {
    const m = manager()
    const first = m.track(RUN)
    expect(m.active).toEqual([RUN])
    expect(await m.track(RUN)).toBe("stopped")
    m.stopAll()
    expect(await first).toBe("stopped")
  })
})
