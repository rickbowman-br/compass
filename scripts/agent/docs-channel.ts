// Sandbox side of the run channel's docs phase. Turns the body turn-entry.ts would have POSTed to
// /api/internal/agent/runs/:id/docs into run-channel events: nothing in the sandbox can reach the Compass origin, so the doc
// tree travels over the same private socket as every other event. The app half (reassembly, verification, reconciliation) is
// lib/agent-run-docs-protocol.ts and lib/agent-run-docs-channel.ts. Must stay strip-only TypeScript (see
// __tests__/agent-entry-scripts.test.ts): no enums, namespaces or parameter properties.
//
// An event is capped at 64 KB by the reporter, and an over-cap event is replaced by a marker, so the body is gzipped and cut
// into pieces far below that; the final `commit` event names the piece count and the SHA-256 of the compressed body, which is
// how the app knows it holds the complete set before it reconciles anything.

import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"

/** 30,000 raw bytes become 40,000 base64 characters: well under the 64 KB event cap, with room for the envelope. */
const RAW_PIECE_BYTES = 30_000
/** The app refuses a compressed upload larger than this (MAX_DOCS_BODY_BYTES in lib/agent-run-docs-protocol.ts; a test keeps the two equal). */
export const MAX_COMPRESSED_DOCS_BYTES = 8 * 1024 * 1024

export type DocsChannelPayload =
  | { kind: "docs"; id: string; part: "data"; index: number; data: string }
  | { kind: "docs"; id: string; part: "commit"; chunks: number; bytes: number; sha256: string; files: number }

/** The payloads to enqueue, in order: every `data` piece, then the `commit`. */
export function encodeDocsForChannel(body: { files: unknown[] } & Record<string, unknown>, id: string): DocsChannelPayload[] {
  const compressed = gzipSync(Buffer.from(JSON.stringify(body), "utf8"))
  // Refuse here rather than send pieces the app is certain to reject: the caller falls back to its "may not have saved" notice.
  if (compressed.length > MAX_COMPRESSED_DOCS_BYTES) throw new Error("docs upload is too large for the run channel")
  const payloads: DocsChannelPayload[] = []
  let index = 0
  for (let offset = 0; offset < compressed.length; offset += RAW_PIECE_BYTES) {
    payloads.push({ kind: "docs", id, part: "data", index, data: compressed.subarray(offset, offset + RAW_PIECE_BYTES).toString("base64") })
    index += 1
  }
  payloads.push({
    kind: "docs",
    id,
    part: "commit",
    chunks: index,
    bytes: compressed.length,
    sha256: createHash("sha256").update(compressed).digest("hex"),
    files: body.files.length,
  })
  return payloads
}
