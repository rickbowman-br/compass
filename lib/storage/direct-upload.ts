import { generateClientTokenFromReadWriteToken } from "@vercel/blob/client"
import { publicFileUrl } from "@/lib/public-file-keys"
import { resolveStorageBackend } from "@/lib/storage/config"
import { privateUploadReceiptSecret } from "@/lib/storage/receipt-secrets"
import type { PresignedUploadTarget } from "@/lib/storage/direct-upload-client"
import { createPresignedUpload } from "@/lib/storage/s3"
import { shouldUseLocalStorage } from "@/lib/artifact-storage"
import { createLocalUploadTarget, localUploadConfigured } from "@/lib/storage/local-upload"

/**
 * Server side of a browser (or agent) direct-to-store upload: the app hands out a
 * short-lived, path- and size-scoped credential and the bytes go straight to the
 * object store, bypassing the serverless request-body limit.
 *
 * Callers use this instead of `@vercel/blob/client`, so a deployment on another
 * store changes one implementation. The browser half is
 * `lib/storage/direct-upload-client.ts`.
 *
 * Backends: Vercel Blob (a client token, the default) and, only with
 * `COMPASS_STORAGE_BACKEND=s3`, a presigned PUT that pins the key, the exact content
 * type, the exact byte length and create-only (`If-None-Match: *`), valid for minutes.
 * Presigned URLs are for uploads only; nothing here ever signs a read.
 */
export type DirectUploadStore = "private" | "public"

const PRIVATE_NOT_CONFIGURED = "Private artifact storage is not configured"

/** The private store's read/write token, or null when direct upload is not set up. */
function privateStoreToken(): string | null {
  return process.env.ARTIFACT_BLOB_READ_WRITE_TOKEN?.trim() || null
}

/** Whether a private-store direct upload can be issued at all (no local-disk fallback is considered here). */
export function privateDirectUploadConfigured(): boolean {
  if (resolveStorageBackend() === "s3") return Boolean(process.env.COMPASS_S3_BUCKET?.trim() && privateUploadReceiptSecret())
  if (shouldUseLocalStorage()) return localUploadConfigured()
  return privateStoreToken() !== null
}

export type DirectUploadRequest = {
  /** `private` uses the artifact store's token; `public` uses the ambient Blob token. */
  store: DirectUploadStore
  pathname: string
  allowedContentTypes: string[]
  /** The size the uploader declared. Blob treats it as a ceiling; S3 pins the exact byte length. */
  maxBytes: number
  /** Epoch ms after which the credential stops working. */
  validUntil: number
  /**
   * The same window as a duration, for stores whose credential is signed with a lifetime rather than an expiry
   * instant. Vercel Blob uses `validUntil` and ignores this.
   */
  ttlSeconds: number
  /** Refuse to replace an existing object at `pathname`; S3 uploads are always create-only. */
  allowOverwrite?: boolean
  /** Error message when the private store has no token. */
  notConfiguredMessage?: string
}

/**
 * The fields a prepare-upload response carries for the credential. Spread them into the response
 * (`{ ..., ...credential }`) instead of naming `clientToken`. `clientToken` is always present (an empty string on S3) so the
 * response shape does not depend on the backend; `upload` (and `url` for the public store) appear only on S3.
 */
export type BlobDirectUploadFields = { clientToken: string }
/** `url` (the app route the finished upload is served at) is present for the public store only. */
export type S3DirectUploadFields = { clientToken: ""; upload: PresignedUploadTarget; backend: "s3"; url?: string }
export type DirectUploadFields = BlobDirectUploadFields | S3DirectUploadFields

export async function createDirectUpload(request: DirectUploadRequest): Promise<DirectUploadFields> {
  if (resolveStorageBackend() === "s3") {
    // For the public store, publicFileUrl() refuses a pathname the serving route would not serve.
    const url = request.store === "public" ? publicFileUrl(request.pathname) : undefined
    // S3 pins ONE content type: the first. Blob accepts any of the list; the uploader must send the first.
    const contentType = request.allowedContentTypes[0]
    if (!contentType) throw new Error("An S3 upload needs a content type")
    const upload = await createPresignedUpload({
      store: request.store === "public" ? "public" : "artifacts",
      pathname: request.pathname,
      contentType,
      fileSize: request.maxBytes,
      expiresInSeconds: request.ttlSeconds,
    })
    return { clientToken: "", upload, backend: "s3", ...(url ? { url } : {}) }
  }
  // Self-hosted with no Blob store: the app itself accepts the PUT and writes to local disk (same target shape as S3).
  if (request.store === "private" && shouldUseLocalStorage()) {
    const contentType = request.allowedContentTypes[0]
    if (!contentType) throw new Error("A local upload needs a content type")
    const upload = createLocalUploadTarget({ pathname: request.pathname, contentType, fileSize: request.maxBytes, expiresAt: request.validUntil })
    return { clientToken: "", upload, backend: "s3" }
  }
  return { clientToken: await createDirectUploadToken(request) }
}

/** Mint a Vercel Blob client token. Throws when the store is not configured. */
export async function createDirectUploadToken(request: DirectUploadRequest): Promise<string> {
  const token = request.store === "private" ? privateStoreToken() : undefined
  if (request.store === "private" && !token) throw new Error(request.notConfiguredMessage ?? PRIVATE_NOT_CONFIGURED)
  return generateClientTokenFromReadWriteToken({
    ...(token ? { token } : {}),
    pathname: request.pathname,
    allowedContentTypes: request.allowedContentTypes,
    maximumSizeInBytes: request.maxBytes,
    validUntil: request.validUntil,
    addRandomSuffix: false,
    ...(request.allowOverwrite !== undefined ? { allowOverwrite: request.allowOverwrite } : {}),
  })
}
