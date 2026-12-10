/**
 * Wire format of the run channel's session phase: the finished agent transcript, which the HTTP path POSTs to
 * /api/internal/agent/runs/:id/session. Pure on purpose (no database), like lib/agent-run-docs-protocol.ts, whose design it follows:
 * the gzipped transcript is cut into `data` pieces far below the 64 KB event cap and a final `commit` names how many pieces, how
 * many bytes and their SHA-256, plus the session id. The app stores a transcript only from a commit whose pieces are all present
 * and whose digest matches, so a truncated upload can never replace a good session with a broken one.
 *
 * The sandbox side that produces it is scripts/agent/session-channel.ts (a separate copy, because the sandbox only has the files
 * the turn route writes next to the entry script); __tests__/lib/agent-run-session-channel.test.ts runs the real encoder against
 * `assembleSessionBody`.
 */

import { createHash } from "node:crypto"
import { MAX_AGENT_SESSION_BYTES, SESSION_HARNESSES, type SessionHarness } from "@/lib/agent-session"

export type SessionDataPayload = { kind: "session"; id: string; part: "data"; index: number; data: string }
export type SessionOutcome = { committed: boolean; code?: string; revision?: number; failed?: boolean }
export type SessionCommitPayload = {
  kind: "session"
  id: string
  part: "commit"
  /** The Agent SDK session the transcript belongs to. */
  sessionId: string
  /** Which harness wrote it (default "claude"); transcripts are not portable between harnesses. Anything unknown is read as "claude". */
  harness?: SessionHarness
  /** Number of `data` pieces. */
  chunks: number
  /** Length of the compressed transcript. */
  bytes: number
  /** SHA-256 (hex) of the compressed transcript. */
  sha256: string
  /** Set by the app once the commit has been settled; never sent by the sandbox. */
  outcome?: SessionOutcome
}

/** MAX_AGENT_SESSION_BYTES at 30 KB a piece is 134 pieces; this leaves slack and still bounds the work an upload can cause. */
export const MAX_SESSION_PIECES = 256

/**
 * A `session` payload as the app should store it. `outcome` is the app's own record of what settling the commit did, and a prefilled
 * one would make `settleRunSession` skip storing the transcript, so a sandbox must never be able to supply one: it is removed on the
 * way in.
 */
export function sanitizeSessionPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("outcome" in payload)) return payload
  const { outcome: _ignored, ...rest } = payload as Record<string, unknown>
  void _ignored
  return rest
}

/** The harness a commit names, when it is one the app knows; otherwise "claude", the same default the HTTP route applies. */
export function harnessOfCommit(commit: Pick<SessionCommitPayload, "harness">): SessionHarness {
  return (SESSION_HARNESSES as readonly unknown[]).includes(commit.harness) ? (commit.harness as SessionHarness) : "claude"
}

export function isSessionCommit(payload: unknown): payload is SessionCommitPayload {
  const p = payload as Partial<SessionCommitPayload> | null
  return Boolean(p) && typeof p === "object" && p?.kind === "session" && p.part === "commit" && typeof p.id === "string"
}

function isSessionData(payload: unknown): payload is SessionDataPayload {
  const p = payload as Partial<SessionDataPayload> | null
  return Boolean(p) && typeof p === "object" && p?.kind === "session" && p.part === "data" && typeof p.id === "string" && Number.isInteger(p.index) && typeof p.data === "string"
}

/**
 * Rebuilds the compressed transcript a commit describes from the stored `session` events (any order, other uploads' pieces
 * ignored). Throws, with a message starting "session upload ", when anything is missing, duplicated, oversized or does not match
 * the digest.
 */
export function assembleSessionBody(events: readonly { payload: unknown }[], commit: SessionCommitPayload): Buffer {
  if (!Number.isInteger(commit.chunks) || commit.chunks < 1 || commit.chunks > MAX_SESSION_PIECES) throw new Error("session upload has an invalid piece count")
  if (!Number.isInteger(commit.bytes) || commit.bytes < 1 || commit.bytes > MAX_AGENT_SESSION_BYTES) throw new Error("session upload has an invalid size")
  const pieces = new Map<number, Buffer>()
  for (const event of events) {
    if (!isSessionData(event.payload) || event.payload.id !== commit.id) continue
    const { index, data } = event.payload
    if (index < 0 || index >= commit.chunks) throw new Error("session upload piece is out of range")
    const bytes = Buffer.from(data, "base64")
    const existing = pieces.get(index)
    if (existing && !existing.equals(bytes)) throw new Error("session upload piece repeated with different content")
    pieces.set(index, bytes)
  }
  if (pieces.size !== commit.chunks) throw new Error(`session upload is incomplete (${pieces.size} of ${commit.chunks} pieces)`)
  const compressed = Buffer.concat(Array.from({ length: commit.chunks }, (_, index) => pieces.get(index)!))
  if (compressed.length !== commit.bytes) throw new Error("session upload size does not match")
  if (createHash("sha256").update(compressed).digest("hex") !== commit.sha256) throw new Error("session upload digest does not match")
  return compressed
}
