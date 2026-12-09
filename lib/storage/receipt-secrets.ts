import { shouldUseLocalStorage } from "@/lib/artifact-storage"
import { resolveStorageBackend } from "@/lib/storage/config"

/**
 * The key that signs private upload receipts (artifact HTML, workspace bundles). With Blob it falls back to the store token, as
 * it always did. With S3 there is no Blob token to fall back on, so `ARTIFACT_UPLOAD_RECEIPT_SECRET` must be set explicitly.
 * (Feedback receipts have their own secret: `feedbackUploadReceiptSecret` in `availability.ts`.)
 */
export function privateUploadReceiptSecret(): string | null {
  const explicit = process.env.ARTIFACT_UPLOAD_RECEIPT_SECRET?.trim()
  if (explicit) return explicit
  if (resolveStorageBackend() === "s3") return null
  const blobToken = process.env.ARTIFACT_BLOB_READ_WRITE_TOKEN?.trim()
  if (blobToken) return blobToken
  // Self-hosted local-disk deployments have no Blob token and no explicit secret; AUTH_SECRET is always set there.
  return shouldUseLocalStorage() ? process.env.AUTH_SECRET?.trim() || null : null
}
