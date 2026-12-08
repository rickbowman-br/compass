// @vitest-environment node
/**
 * Both halves of the run channel together: the app's tailer (lib/agent-run-channel.ts) reading from the real sandbox-side run server
 * (scripts/sandbox/run-server.mjs), fed by the real agent-side reporter (scripts/agent/socket-reporter.ts), with an in-memory store
 * standing in for the database. The unit tests for each half use a fake of the other; this one proves the two real halves agree.
 */
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { RunChannelTailer, type ChannelEvent, type RunChannelStore, type TerminalOutcome } from "@/lib/agent-run-channel"
import { SocketRunReporter } from "../../scripts/agent/socket-reporter"
import { createRunServer } from "../../scripts/sandbox/run-server.mjs"

const SECRET = "s".repeat(40)
const RUN = "11111111-2222-4333-8444-555555555555"

class MemoryStore implements RunChannelStore {
  status = "RUNNING"
  events = new Map<number, ChannelEvent>()
  epoch = 0
  outcome: TerminalOutcome | null = null
  async claim() {
    this.epoch += 1
    return { epoch: this.epoch }
  }
  async renew() {
    return true
  }
  async release() {}
  async lastSeq() {
    return Math.max(0, ...this.events.keys())
  }
  async runState() {
    return { status: this.status }
  }
  async append(_runId: string, events: ChannelEvent[]) {
    for (const event of events) this.events.set(event.seq, event)
  }
  async heartbeat() {}
  async finalize(_runId: string, outcome: TerminalOutcome) {
    this.outcome = outcome
    this.status = outcome.status
  }
  async listAdoptable() {
    return []
  }
}

const until = async (cond: () => boolean, ms = 4000) => {
  const start = Date.now()
  while (!cond() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 10))
  if (!cond()) throw new Error("timed out waiting")
}

let dir: string
let server: ReturnType<typeof createRunServer>
let store: MemoryStore

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "run-channel-sandbox-"))
  store = new MemoryStore()
  server = createRunServer({ secret: () => SECRET, port: 0, host: "127.0.0.1", socketPath: path.join(dir, "run.sock"), logDir: path.join(dir, "runs"), heartbeatMs: 60_000, allowUnprotectedSocket: true })
  await server.start()
})
afterEach(async () => {
  await server.stop().catch(() => {})
  rmSync(dir, { recursive: true, force: true })
})

describe("run channel, both real halves", () => {
  it("stores what the agent reports, in order, and finalizes the run on its result", async () => {
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/run`
    const tailer = new RunChannelTailer({
      runId: RUN,
      ownerId: "container-a",
      store,
      getEndpoint: async () => ({ url, headers: { "x-sandbox-secret": SECRET } }),
      renewMs: 40,
      flushMs: 5,
      cancelPollMs: 30,
      silenceMs: 2_000,
      backoffMs: [10, 20, 40],
      leaseMs: 400,
    })
    const ended = tailer.run()

    const reporter = new SocketRunReporter(RUN, path.join(dir, "run.sock"), () => {})
    reporter.start()
    reporter.enqueue("status", { phase: "running" })
    reporter.enqueue("agent", { type: "assistant", text: "hello" })
    await reporter.finish("result", { text: "done" })

    await until(() => store.outcome !== null)
    expect([...store.events.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3])
    expect(store.events.get(2)).toMatchObject({ type: "agent", payload: { text: "hello" } })
    expect(store.outcome).toMatchObject({ status: "SUCCEEDED" })
    await expect(ended).resolves.toBe("finished")
  })
})
