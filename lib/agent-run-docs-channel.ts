/**
 * The app's half of the run channel's docs phase (wire format in lib/agent-run-docs-protocol.ts).
 *
 * The sandbox streams its final doc tree as `docs` events ahead of the run's terminal event. The tailer stores them like any
 * other event and, once a `commit` is stored, calls `settleRunDocs`, which reassembles the body, runs it through the SAME trust
 * checks and reconciler as the HTTP route (`reconcileDocsBody`), and records the outcome on the commit event itself. The
 * tailer asks again just before it finalizes the run and appends the outcome's notice to the answer, so the user's message
 * carries the conflict notice exactly as it does on the HTTP path.
 *
 * Idempotent: a commit that already has an outcome is returned as is, and a reconciliation that has to run again (the app
 * restarted between storing the commit and recording the outcome) is safe because doc writes carry per-run operation receipts
 * (lib/doc-fs.ts), which is what makes a redelivered HTTP callback harmless too.
 */

import type { AppPrismaClient } from "@/lib/db"
import { AgentRunError } from "@/lib/agent-runs"
import { assertRunMayReconcileDocs, reconcileDocsBody } from "@/lib/agent-docs-callback"
import { DOCS_READ_ONLY_NOTICE, DOCS_SAVE_FAILED_NOTICE, assembleDocsBody, isDocsCommit, type DocsCommitPayload, type DocsOutcome } from "@/lib/agent-run-docs-protocol"

/** What a settled piece looks like once its content has served its purpose. */
const SCRUBBED_PAYLOAD = JSON.stringify({ kind: "docs", scrubbed: true })

function parse(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson)
  } catch {
    return null
  }
}

/**
 * Reconciles the run's docs upload if there is a complete one that has not been settled yet.
 * Resolves null when the run uploaded no docs commit (nothing to say to the user). Throws only on an unexpected failure
 * (database trouble), which is deliberately not recorded so the next call retries.
 */
export async function settleRunDocs(prisma: AppPrismaClient, runId: string): Promise<DocsOutcome | null> {
  const rows = await prisma.agentRunEvent.findMany({
    where: { runId, type: "docs" },
    orderBy: { seq: "asc" },
    select: { seq: true, payloadJson: true },
  })
  const events = rows.map((row) => ({ seq: row.seq, payload: parse(row.payloadJson) }))
  const commitEvent = [...events].reverse().find((event) => isDocsCommit(event.payload))
  if (!commitEvent) return null
  const commit = commitEvent.payload as DocsCommitPayload
  if (commit.outcome) return commit.outcome

  let outcome: DocsOutcome
  try {
    const body = assembleDocsBody(events.filter((event) => event.seq < commitEvent.seq), commit)
    const run = await prisma.agentRun.findUnique({ where: { id: runId }, select: { id: true, workspaceId: true, userId: true, claimId: true, agentId: true } })
    if (!run) throw new AgentRunError("Agent run not found", 404, "RUN_NOT_FOUND")
    await assertRunMayReconcileDocs(prisma, run)
    const result = await reconcileDocsBody(run, body)
    outcome = { notice: result.notice, applied: result.applied }
  } catch (error) {
    // A body that must be refused (forged manifest, bad paths, a torn upload) will be refused every time: record it.
    // Anything else (the database, a bug) may succeed on the next attempt.
    const deterministic = error instanceof AgentRunError || (error instanceof Error && /^docs upload /.test(error.message)) || error instanceof SyntaxError
    console.error("[run-channel] docs reconciliation failed", { runId, deterministic, message: error instanceof Error ? error.message.slice(0, 200) : String(error) })
    if (!deterministic) throw error
    outcome = { notice: error instanceof AgentRunError && error.code === "AGENT_READ_ONLY" ? DOCS_READ_ONLY_NOTICE : DOCS_SAVE_FAILED_NOTICE, failed: true }
  }

  // Record the outcome on the commit and drop the content. Best effort: if this fails the next call reconciles again, which
  // the operation receipts make harmless.
  try {
    await prisma.agentRunEvent.updateMany({ where: { runId, seq: commitEvent.seq, type: "docs" }, data: { payloadJson: JSON.stringify({ ...commit, outcome }) } })
    await prisma.agentRunEvent.updateMany({ where: { runId, type: "docs", seq: { lt: commitEvent.seq } }, data: { payloadJson: SCRUBBED_PAYLOAD } })
  } catch (error) {
    console.error("[run-channel] could not record the docs outcome", { runId, message: error instanceof Error ? error.message.slice(0, 200) : String(error) })
  }
  return outcome
}
