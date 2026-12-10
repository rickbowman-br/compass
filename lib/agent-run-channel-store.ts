/**
 * The database side of the run channel (lib/agent-run-channel.ts). Thin on purpose: every rule worth testing lives in the
 * tailer; this maps its needs onto the existing run functions and the lease table (prisma/migrations/132_agent_run_channels).
 */

import type { AppPrismaClient } from "@/lib/db"
import { AgentRunError, appendAgentRunEvents, finalizeAgentRun, recordAgentRunHeartbeat } from "@/lib/agent-runs"
import type { RunChannelStore } from "@/lib/agent-run-channel"
import { settleRunSession } from "@/lib/agent-run-session-channel"

export function createPrismaRunChannelStore(prisma: AppPrismaClient, now: () => Date = () => new Date()): RunChannelStore {
  return {
    async claim(runId, ownerId, ttlMs) {
      const at = now()
      const expiresAt = new Date(at.getTime() + ttlMs)
      const created = await prisma.agentRunChannel.createMany({ data: [{ runId, ownerId, epoch: 1, expiresAt, createdAt: at, updatedAt: at }], skipDuplicates: true })
      if (created.count === 1) return { epoch: 1 }
      // Ours already (a restart of this container's tailer) or lapsed: take it and move the epoch forward. The run server
      // honors only the highest epoch, so a previous holder that is still connected is closed with 4000.
      const taken = await prisma.agentRunChannel.updateMany({
        where: { runId, OR: [{ ownerId }, { expiresAt: { lt: at } }] },
        data: { ownerId, epoch: { increment: 1 }, expiresAt, updatedAt: at },
      })
      if (taken.count !== 1) return null
      const row = await prisma.agentRunChannel.findUnique({ where: { runId }, select: { ownerId: true, epoch: true } })
      return row && row.ownerId === ownerId ? { epoch: row.epoch } : null
    },

    async renew(runId, ownerId, epoch, ttlMs) {
      const at = now()
      const renewed = await prisma.agentRunChannel.updateMany({
        where: { runId, ownerId, epoch },
        data: { expiresAt: new Date(at.getTime() + ttlMs), updatedAt: at },
      })
      return renewed.count === 1
    },

    async release(runId, ownerId, epoch) {
      const at = now()
      await prisma.agentRunChannel.updateMany({ where: { runId, ownerId, epoch }, data: { expiresAt: new Date(0), updatedAt: at } })
    },

    async lastSeq(runId) {
      const run = await prisma.agentRun.findUnique({ where: { id: runId }, select: { lastSeq: true } })
      return run?.lastSeq ?? 0
    },

    async runState(runId) {
      return prisma.agentRun.findUnique({ where: { id: runId }, select: { status: true } })
    },

    async append(runId, events) {
      await appendAgentRunEvents({ prisma, runId, trusted: true, events })
    },

    async heartbeat(runId) {
      try {
        await recordAgentRunHeartbeat({ prisma, runId, trusted: true })
      } catch (error) {
        // A heartbeat racing an event batch, or arriving after the run ended, is not worth reporting.
        if (!(error instanceof AgentRunError)) throw error
      }
    },

    async finalize(runId, outcome) {
      await finalizeAgentRun({ prisma, runId, ...outcome })
    },

    async settleSession(runId) {
      return settleRunSession(prisma, runId)
    },

    async listAdoptable(limit) {
      const at = now()
      // Start from live runs (indexed by status) so historical released/terminal channel rows can never starve adoption.
      const active = await prisma.agentRun.findMany({
        where: { status: { in: ["QUEUED", "RUNNING"] } },
        select: { id: true },
      })
      if (active.length === 0) return []
      const lapsed = await prisma.agentRunChannel.findMany({
        where: { runId: { in: active.map((run) => run.id) }, expiresAt: { lt: at } },
        select: { runId: true },
        take: limit,
        orderBy: { expiresAt: "asc" },
      })
      return lapsed.map((row) => row.runId)
    },
  }
}
