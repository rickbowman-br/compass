// Sandbox side of the run channel's session phase. Turns the gzipped transcript turn-entry.ts would have POSTed to
// /api/internal/agent/runs/:id/session into run-channel events: nothing in the sandbox can reach the Compass origin, so the
// transcript travels over the same private socket as every other event. The app half (reassembly, verification, storing) is
// lib/agent-run-session-protocol.ts and lib/agent-run-session-channel.ts. Must stay strip-only TypeScript (see
// __tests__/agent-entry-scripts.test.ts): no enums, namespaces or parameter properties.
//
// Same shape as docs-channel.ts: an event is capped at 64 KB by the reporter, so the (already gzipped) transcript is cut into
// pieces far below that, and a final `commit` names the piece count, the byte length, the SHA-256 and the session id, which is
// how the app knows it holds the complete transcript before it replaces the stored one.

import { createHash } from "node:crypto"

/** 30,000 raw bytes become 40,000 base64 characters: well under the 64 KB event cap, with room for the envelope. */
const RAW_PIECE_BYTES = 30_000

/** The app refuses a transcript larger than this (MAX_AGENT_SESSION_BYTES in lib/agent-session.ts; a test keeps the two equal). */
export const MAX_SESSION_BYTES = 4_000_000

export type SessionChannelPayload =
  | { kind: "session"; id: string; part: "data"; index: number; data: string }
  | { kind: "session"; id: string; part: "commit"; sessionId: string; harness?: string; chunks: number; bytes: number; sha256: string }

/** The payloads to enqueue, in order: every `data` piece, then the `commit`. `gz` is the compressed transcript as the HTTP route would receive it. */
export function encodeSessionForChannel(gz: Buffer, sessionId: string, id: string, harness?: string): SessionChannelPayload[] {
  // Refuse here rather than send pieces the app is certain to reject: the caller treats it like any other failed upload, and the
  // stored session is left as it was.
  if (gz.length > MAX_SESSION_BYTES) throw new Error("session upload is too large for the run channel")
  const payloads: SessionChannelPayload[] = []
  let index = 0
  for (let offset = 0; offset < gz.length; offset += RAW_PIECE_BYTES) {
    payloads.push({ kind: "session", id, part: "data", index, data: gz.subarray(offset, offset + RAW_PIECE_BYTES).toString("base64") })
    index += 1
  }
  payloads.push({ kind: "session", id, part: "commit", sessionId, ...(harness ? { harness } : {}), chunks: index, bytes: gz.length, sha256: createHash("sha256").update(gz).digest("hex") })
  return payloads
}
