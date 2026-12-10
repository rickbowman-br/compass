/**
 * Wire format of the run channel's docs phase. Pure on purpose: no database, no doc layer, so the tailer
 * and the tests can use it without pulling either in. The sandbox side that produces it is scripts/agent/docs-channel.ts (a
 * separate copy, because the sandbox only has the files the turn route writes next to the entry script); the two are held
 * together by __tests__/lib/agent-run-docs-protocol.test.ts, which runs the real encoder against `assembleDocsBody`.
 *
 * Why not one event: the doc tree can be thousands of files, an event is capped at 64 KB, and an over-cap event is replaced
 * by a marker. So the body the HTTP route would have received (`{ manifest, files, incomplete, deletedPaths }`) is serialized,
 * gzipped and cut into `data` pieces; a final `commit` event names how many pieces and their SHA-256. The app reconciles only
 * from a commit whose pieces are all present and whose digest matches, so a truncated upload can never look like a complete one
 * (which would turn "missing from the tree" into deletes).
 */

import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"

/** Shown to the user when the docs could not be reconciled; the same text the HTTP path uses. */
export const DOCS_SAVE_FAILED_NOTICE = "(Some doc changes from this turn may not have saved -- please check the affected docs.)"

/** Shown instead when the run's agent only has READ access: nothing was saved, by design. */
export const DOCS_READ_ONLY_NOTICE = "(This agent has read-only access to the workspace, so none of its doc changes were saved.)"

/** Decompressed body ceiling; the same as the HTTP callback's body cap. */
export const MAX_DOCS_BODY_BYTES = 8 * 1024 * 1024

export type DocsDataPayload = { kind: "docs"; id: string; part: "data"; index: number; data: string }
export type DocsCommitPayload = {
  kind: "docs"
  id: string
  part: "commit"
  /** Number of `data` pieces. */
  chunks: number
  /** Length of the compressed body. */
  bytes: number
  /** SHA-256 (hex) of the compressed body. */
  sha256: string
  /** Files in the body, a second check on what was decoded. */
  files: number
  /** Set by the app once the commit has been reconciled; never sent by the sandbox. */
  outcome?: DocsOutcome
}
export type DocsOutcome = { notice: string | null; applied?: number; failed?: boolean }

/**
 * A `docs` payload as the app should store it. `outcome` is the app's own record of what reconciling the commit did, and the
 * tailer appends its notice to the user's answer, so a sandbox must never be able to supply one: it is removed on the way in.
 */
export function sanitizeDocsPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("outcome" in payload)) return payload
  const { outcome: _ignored, ...rest } = payload as Record<string, unknown>
  void _ignored
  return rest
}

export function isDocsCommit(payload: unknown): payload is DocsCommitPayload {
  const p = payload as Partial<DocsCommitPayload> | null
  return Boolean(p) && typeof p === "object" && p?.kind === "docs" && p.part === "commit" && typeof p.id === "string"
}

function isDocsData(payload: unknown): payload is DocsDataPayload {
  const p = payload as Partial<DocsDataPayload> | null
  return Boolean(p) && typeof p === "object" && p?.kind === "docs" && p.part === "data" && typeof p.id === "string" && Number.isInteger(p.index) && typeof p.data === "string"
}

/**
 * Rebuilds the body a commit describes from the stored `docs` events (any order, other uploads' pieces ignored). Throws when
 * anything is missing, duplicated, oversized or does not match the digest.
 */
export function assembleDocsBody(events: readonly { payload: unknown }[], commit: DocsCommitPayload): unknown {
  if (!Number.isInteger(commit.chunks) || commit.chunks < 1 || commit.chunks > 4_096) throw new Error("docs upload has an invalid piece count")
  if (!Number.isInteger(commit.bytes) || commit.bytes < 1 || commit.bytes > MAX_DOCS_BODY_BYTES) throw new Error("docs upload has an invalid size")
  const pieces = new Map<number, Buffer>()
  for (const event of events) {
    if (!isDocsData(event.payload) || event.payload.id !== commit.id) continue
    const { index, data } = event.payload
    if (index < 0 || index >= commit.chunks) throw new Error("docs upload piece is out of range")
    // The same piece twice is a redelivery of identical bytes; a different one is corruption.
    const bytes = Buffer.from(data, "base64")
    const existing = pieces.get(index)
    if (existing && !existing.equals(bytes)) throw new Error("docs upload piece repeated with different content")
    pieces.set(index, bytes)
  }
  if (pieces.size !== commit.chunks) throw new Error(`docs upload is incomplete (${pieces.size} of ${commit.chunks} pieces)`)
  const compressed = Buffer.concat(Array.from({ length: commit.chunks }, (_, index) => pieces.get(index)!))
  if (compressed.length !== commit.bytes) throw new Error("docs upload size does not match")
  if (createHash("sha256").update(compressed).digest("hex") !== commit.sha256) throw new Error("docs upload digest does not match")
  const body = JSON.parse(gunzipSync(compressed, { maxOutputLength: MAX_DOCS_BODY_BYTES }).toString("utf8")) as { files?: unknown }
  if (!Array.isArray(body.files) || body.files.length !== commit.files) throw new Error("docs upload file count does not match")
  return body
}
