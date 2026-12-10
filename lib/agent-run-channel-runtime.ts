/**
 * Process-wide wiring for the experimental run channel (lib/agent-run-channel.ts): the on/off switch, this container's identity,
 * and the one manager that tails runs for it. The tailer takes everything as parameters; this is where the real database, the
 * real sandbox provider and the real log line come in.
 *
 * Off unless `AGENT_RUN_CHANNEL` is exactly "1". With it off nothing here runs, nothing is read from or written to
 * `agent_run_channels`, and a run keeps the HTTP-callback model.
 */

import { hostname } from "node:os"
import { randomUUID } from "node:crypto"
import getPrisma from "@/lib/db"
import { RunChannelManager } from "@/lib/agent-run-channel"
import { createPrismaRunChannelStore } from "@/lib/agent-run-channel-store"
import { createRunUploadHandler } from "@/lib/agent-run-upload-channel"
import { getSandboxProvider } from "@/lib/sandbox-provider-select"
import type { SandboxHandle } from "@/lib/sandbox-provider"

/** EXPERIMENTAL. The only accepted value is the string "1"; unset (the default), "true", "0" and anything else mean off. */
export function runChannelEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AGENT_RUN_CHANNEL === "1"
}

/** Whether a run on this sandbox should have its events read over the channel: the flag is on AND the provider's handle can host one. */
export function shouldStartRunChannel(sandbox: Pick<SandboxHandle, "runChannel">, env: Record<string, string | undefined> = process.env): boolean {
  return runChannelEnabled(env) && typeof sandbox.runChannel === "function"
}

type Holder = { manager?: RunChannelManager }
const holder = ((globalThis as { __compassRunChannel?: Holder }).__compassRunChannel ??= {})

/** This container's identity in lease rows: readable in a log (the hostname) and unique per process start. */
const ownerId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`

export function getRunChannelManager(): RunChannelManager {
  if (!holder.manager) {
    const prisma = getPrisma()
    holder.manager = new RunChannelManager({
      store: createPrismaRunChannelStore(prisma),
      ownerId,
      // show_image: the sandbox hands over a screenshot and gets back the markdown that displays it, stored by the same code as the HTTP route.
      uploadGateway: (runId) => createRunUploadHandler({ runId, prisma, log: (event, fields) => console.log("[run-upload]", JSON.stringify({ event, runId, ...fields })) }),
      endpointFor: async (runId) => {
        const run = await prisma.agentRun.findUnique({ where: { id: runId }, select: { sandboxName: true } })
        if (!run?.sandboxName) throw new Error("run has no sandbox")
        // resume: false. A suspended sandbox has no running agent to listen to; resuming one would only wake it for nothing.
        const sandbox = await getSandboxProvider().getByName(run.sandboxName, { resume: false })
        if (!sandbox.runChannel) throw new Error("this sandbox provider has no run channel")
        return sandbox.runChannel()
      },
      log: (event, fields) => console.log("[run-channel]", JSON.stringify({ event, owner: ownerId, ...fields })),
    })
  }
  return holder.manager
}

/**
 * Start tailing a run in this container (called right after the turn route starts its command). Never throws and never blocks
 * the caller; a failure is logged, and the sweeper still ends a run that goes silent.
 */
export function startRunChannel(runId: string): void {
  try {
    void getRunChannelManager()
      .track(runId)
      .then((outcome) => console.log("[run-channel]", JSON.stringify({ event: "ended", owner: ownerId, runId, outcome })))
      .catch((error) => console.error("[run-channel] tailer crashed", { runId, message: error instanceof Error ? error.message : String(error) }))
  } catch (error) {
    console.error("[run-channel] could not start", { runId, message: error instanceof Error ? error.message : String(error) })
  }
}

/** Adopt orphaned runs periodically. Called once from instrumentation.ts on a long-lived Node server; a no-op unless enabled. */
export function startRunChannelAdopter(): void {
  if (!runChannelEnabled()) return
  getRunChannelManager().startAdopter()
  console.log("[run-channel]", JSON.stringify({ event: "adopter_started", owner: ownerId }))
}
