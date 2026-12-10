/**
 * The app's half of the run channel's session phase (wire format in lib/agent-run-session-protocol.ts).
 *
 * The sandbox streams its finished transcript as `session` events ahead of the run's terminal event. The tailer stores them like
 * any other event and, once a `commit` is stored, calls `settleRunSession`, which reassembles and verifies the transcript and
 * hands it to the SAME persistence the HTTP route uses (`commitRunSession`), recording the outcome on the commit event itself.
 *
 * What stands in for the HTTP route's worker bearer token: the commit arrived on the WebSocket THIS app opened to THIS run's
 * sandbox, and the run id used here is the tailer's own, never anything in the payload. The run must still be RUNNING, which is
 * what the bearer token's binding enforced (a terminal run's token stops working). The conversation, workspace and Blob key come
 * from the run row, so a sandbox can only ever write its own conversation's session.
 *
 * Idempotent: a commit that already has an outcome is returned as is, and a commit that has to run again (the app restarted
 * between storing it and recording the outcome) is safe because the transcript write is a compare-and-set on the stored revision.
 */

import type { AppPrismaClient } from "@/lib/db"
import { AgentRunError } from "@/lib/agent-runs"
import { commitRunSession } from "@/lib/agent-session-callback"
import { assembleSessionBody, harnessOfCommit, isSessionCommit, type SessionCommitPayload, type SessionOutcome } from "@/lib/agent-run-session-protocol"
import type { ArtifactStorage } from "@/lib/artifact-storage"

/** What a settled piece looks like once its content has served its purpose. */
const SCRUBBED_PAYLOAD = JSON.stringify({ kind: "session", scrubbed: true })

function parse(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson)
  } catch {
    return null
  }
}

/**
 * Stores the run's transcript if there is a complete one that has not been settled yet. Resolves null when the run uploaded no
 * session commit. Throws only on an unexpected failure (database or storage trouble), which is deliberately not recorded so the
 * next call retries.
 */
export async function settleRunSession(prisma: AppPrismaClient, runId: string, storage?: () => ArtifactStorage): Promise<SessionOutcome | null> {
  const rows = await prisma.agentRunEvent.findMany({
    where: { runId, type: "session" },
    orderBy: { seq: "asc" },
    select: { seq: true, payloadJson: true },
  })
  const events = rows.map((row) => ({ seq: row.seq, payload: parse(row.payloadJson) }))
  const commitEvent = [...events].reverse().find((event) => isSessionCommit(event.payload))
  if (!commitEvent) return null
  const commit = commitEvent.payload as SessionCommitPayload
  if (commit.outcome) return commit.outcome

  let outcome: SessionOutcome
  try {
    const bytes = assembleSessionBody(events.filter((event) => event.seq < commitEvent.seq), commit)
    const run = await prisma.agentRun.findUnique({ where: { id: runId }, select: { id: true, status: true, kind: true, conversationId: true, workspaceId: true } })
    if (!run) throw new AgentRunError("Agent run not found", 404, "RUN_NOT_FOUND")
    if (run.status !== "RUNNING") throw new AgentRunError("Agent run is no longer running", 409, "RUN_NOT_RUNNING")
    const result = await commitRunSession({ prisma, run, runId, sessionId: commit.sessionId, readBytes: async () => bytes, harness: harnessOfCommit(commit), storage })
    const body = result.body as { committed?: boolean; code?: string; revision?: number }
    outcome = result.status === 200 && body.committed
      ? { committed: true, revision: body.revision }
      : { committed: false, code: typeof body.code === "string" ? body.code : `HTTP_${result.status}`, failed: result.status !== 200 }
  } catch (error) {
    // A transcript that must be refused (a torn upload, a run that ended) will be refused every time: record it. Anything else
    // (the database, storage) may succeed on the next attempt.
    const deterministic = error instanceof AgentRunError || (error instanceof Error && /^session upload /.test(error.message))
    console.error("[run-channel] session commit failed", { runId, deterministic, message: error instanceof Error ? error.message.slice(0, 200) : String(error) })
    if (!deterministic) throw error
    outcome = { committed: false, code: error instanceof AgentRunError ? error.code : "INVALID_UPLOAD", failed: true }
  }

  // Record the outcome on the commit and drop the content. Best effort: if this fails the next call commits again, which the
  // revision compare-and-set makes harmless.
  try {
    await prisma.agentRunEvent.updateMany({ where: { runId, seq: commitEvent.seq, type: "session" }, data: { payloadJson: JSON.stringify({ ...commit, outcome }) } })
    await prisma.agentRunEvent.updateMany({ where: { runId, type: "session", seq: { lt: commitEvent.seq } }, data: { payloadJson: SCRUBBED_PAYLOAD } })
  } catch (error) {
    console.error("[run-channel] could not record the session outcome", { runId, message: error instanceof Error ? error.message.slice(0, 200) : String(error) })
  }
  return outcome
}
