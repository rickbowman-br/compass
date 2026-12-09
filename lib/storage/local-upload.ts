import { createHmac, timingSafeEqual } from "node:crypto"
import { trustedCompassBaseUrl } from "@/lib/compass-url"
import type { PresignedUploadTarget } from "@/lib/storage/direct-upload-client"

/**
 * Direct upload for the local-disk backend (self-hosted deployments with no Blob or S3 store).
 *
 * The server hands out a PUT target on its own `LOCAL_UPLOAD_ROUTE` whose `t` query parameter is an HMAC-signed grant for ONE
 * pathname, content type and exact byte length, valid for minutes. The route (`app/api/storage/local-upload/route.ts`) verifies
 * it and writes create-only. The response shape matches the S3 presigned target, so browser and agent callers need no new code.
 *
 * The signing key is `ARTIFACT_UPLOAD_RECEIPT_SECRET` when set, else `AUTH_SECRET` (always present on a self-hosted install),
 * domain-separated so a grant can never be replayed as, or forged from, a session token.
 */
export const LOCAL_UPLOAD_ROUTE = "/api/storage/local-upload"

type Grant = { p: string; c: string; n: number; e: number }

function signingKey(): string | null {
  const explicit = process.env.ARTIFACT_UPLOAD_RECEIPT_SECRET?.trim()
  const base = explicit || process.env.AUTH_SECRET?.trim()
  return base ? `compass-local-upload-v1:${base}` : null
}

export function localUploadConfigured(): boolean {
  return signingKey() !== null
}

function mac(encoded: string, key: string): string {
  return createHmac("sha256", key).update(encoded).digest("base64url")
}

export function createLocalUploadTarget(input: { pathname: string; contentType: string; fileSize: number; expiresAt: number }): PresignedUploadTarget {
  const key = signingKey()
  if (!key) throw new Error("Local upload is not configured: set AUTH_SECRET or ARTIFACT_UPLOAD_RECEIPT_SECRET")
  if (!Number.isInteger(input.fileSize) || input.fileSize < 1) throw new Error("Invalid upload size")
  const grant: Grant = { p: input.pathname, c: input.contentType, n: input.fileSize, e: input.expiresAt }
  const encoded = Buffer.from(JSON.stringify(grant)).toString("base64url")
  const url = new URL(LOCAL_UPLOAD_ROUTE, trustedCompassBaseUrl())
  url.searchParams.set("t", `${encoded}.${mac(encoded, key)}`)
  // Absolute, so an agent outside the browser can use it too. The signed URL must never be logged or stored.
  return { method: "PUT", url: url.toString(), headers: { "Content-Type": input.contentType } }
}

export function verifyLocalUploadGrant(token: string, now = Date.now()): { pathname: string; contentType: string; fileSize: number } {
  const key = signingKey()
  if (!key) throw new Error("Local upload is not configured")
  const [encoded, signature, extra] = token.split(".")
  if (!encoded || !signature || extra !== undefined) throw new Error("Invalid upload grant")
  const expected = Buffer.from(mac(encoded, key))
  const actual = Buffer.from(signature)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("Invalid upload grant")
  let grant: Grant
  try { grant = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) } catch { throw new Error("Invalid upload grant") }
  if (typeof grant.p !== "string" || typeof grant.c !== "string" || !Number.isInteger(grant.n) || typeof grant.e !== "number") {
    throw new Error("Invalid upload grant")
  }
  if (grant.e < now) throw new Error("Upload grant has expired; prepare the upload again")
  return { pathname: grant.p, contentType: grant.c, fileSize: grant.n }
}
