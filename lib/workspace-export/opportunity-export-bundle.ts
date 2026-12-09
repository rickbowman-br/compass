/**
 * Scoped export, phase 2 (TASK-234): write and verify a portable, content-addressed zip bundle
 * for a single Opportunity's Phase 1 scope (`computeOpportunityExportScope`).
 *
 * Reuses `BundleWriter`/`BundleReader` (`lib/workspace-export/bundle.ts`), `encodeRow` (`codec.ts`),
 * `SECRET_COLUMNS` (`model-registry.ts`), `BlobAdapters` (`blobs.ts`), and `isSafeStoragePath`
 * (`path-confinement.ts`) rather than duplicating the whole-workspace machinery.
 *
 * Key differences from whole-workspace export (`export.ts`) that close ASM-13:
 *   1. Content-addressed blob packing: every packed blob is stored at `blobs/<sha256>` (deduplicated)
 *      with verified `sha256`, `byteLength`, and `mimeType` recorded in `manifest.json`.
 *   2. Zero storage-provider coupling: raw source `blobPathname` / `thumbnailPathname` values are
 *      scrubbed from exported `ArtifactRevision` rows and own-workspace doc image URLs are rewritten
 *      to portable `compass-blob://<sha256>` placeholders so Phase 3 can mint fresh destination keys
 *      under any storage backend (Vercel Blob, S3, or local disk).
 *   3. Strict failure semantics: storage 403/config errors always fail closed (`BLOB_STORAGE_FORBIDDEN`),
 *      missing blobs fail closed by default (`BLOB_MISSING`), per-kind and cumulative byte caps are
 *      enforced before buffering unbounded memory, DB digest/size mismatches fail closed, and
 *      cross-workspace blob references are never read.
 */
import { createHash, randomUUID } from "node:crypto"
import type { AppPrismaClient } from "@/lib/db"
import type { ArtifactStorage } from "@/lib/artifact-storage"
import { DOC_IMAGE_URL, docImagePathname, type BlobAdapters } from "@/lib/workspace-export/blobs"
import { BundleReader, BundleWriter, dataEntry, dataPrefix } from "@/lib/workspace-export/bundle"
import { encodeRow } from "@/lib/workspace-export/codec"
import { SECRET_COLUMNS } from "@/lib/workspace-export/model-registry"
import {
  computeOpportunityExportScope,
  type OpportunityExportScope,
  type OpportunityScopeClient,
  type OutOfScopeReference,
} from "@/lib/workspace-export/opportunity-export-scope"
import { isSafeStoragePath } from "@/lib/workspace-export/path-confinement"
import { delegateFor, modelHasId } from "@/lib/workspace-export/scope"
import { parseSelectOptions, resolveEffectiveOptions } from "@/lib/shared-field-options"
import type { SelectOption } from "@/lib/types"

export const SCOPED_BUNDLE_FORMAT_VERSION = 2
export const SCOPED_BUNDLE_KIND = "SCOPED_OPPORTUNITY" as const
export const SCOPED_MANIFEST_PATH = "manifest.json"
export const SCOPED_BLOB_PLACEHOLDER_PREFIX = "compass-blob://"

export type ScopedBlobLogicalKind = "ARTIFACT_HTML_REVISION" | "ARTIFACT_THUMBNAIL" | "DOC_IMAGE"

export type ScopedBlobStatus =
  | "PACKED"
  | "MISSING"
  | "SKIPPED_EXTERNAL"
  | "SKIPPED_CROSS_WORKSPACE"

export const DEFAULT_MAX_BLOB_BYTES_BY_KIND: Readonly<Record<ScopedBlobLogicalKind, number>> = {
  ARTIFACT_HTML_REVISION: 2 * 1024 * 1024, // 2 MiB (matches uploaded HTML Artifact limit)
  ARTIFACT_THUMBNAIL: 10 * 1024 * 1024, // 10 MiB
  DOC_IMAGE: 10 * 1024 * 1024, // 10 MiB (matches Doc screenshot upload limit)
}

export const DEFAULT_MAX_TOTAL_BLOB_BYTES = 100 * 1024 * 1024 // 100 MiB

export type OpportunityBundleErrorCode =
  | "WORKSPACE_NOT_FOUND"
  | "UNSUPPORTED_GEODE_DOC"
  | "BLOB_STORAGE_FORBIDDEN"
  | "BLOB_MISSING"
  | "BLOB_OVERSIZED"
  | "BUNDLE_SIZE_LIMIT_EXCEEDED"
  | "BLOB_INTEGRITY_MISMATCH"
  | "CROSS_WORKSPACE_BLOB_REF"
  | "INVALID_BUNDLE"

export class OpportunityBundleError extends Error {
  readonly code: OpportunityBundleErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: OpportunityBundleErrorCode, message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, options)
    this.name = "OpportunityBundleError"
    this.code = code
    this.details = details
  }
}

export type OpportunityBundleClient = OpportunityScopeClient &
  Pick<AppPrismaClient, "workspace" | "docVersion" | "artifactRevision" | "user" | "scoringModel">

export type ScopedBlobManifestEntry = {
  blobRefId: string
  logicalKind: ScopedBlobLogicalKind
  sourceEntityType: "ArtifactRevision" | "Doc" | "DocVersion"
  sourceEntityId: string
  parentEntityId?: string
  originalFilename: string | null
  originalSlot: string
  visibility: "PRIVATE"
  status: ScopedBlobStatus
  sha256: string | null
  byteLength: number | null
  mimeType: string | null
  archivePath: string | null
  externalUrl?: string | null
}

export type ScopedCustomFieldSchema = {
  id: string
  name: string
  objectType: string
  fieldType: string
  required: boolean
  order: number
  /** Effective picklist options (from sharedOptionSet when attached, else local options). */
  options: SelectOption[]
  sharedOptionSet: {
    id: string
    name: string
    options: SelectOption[]
  } | null
}

export type ScopedSquadSchema = {
  id: string
  name: string
  color: string
}

export type ScopedOpportunityBundleManifest = {
  formatVersion: typeof SCOPED_BUNDLE_FORMAT_VERSION
  bundleKind: typeof SCOPED_BUNDLE_KIND
  exportId: string
  exportedAt: string
  source: {
    workspaceId: string
    organizationId: string
    slug: string
    name: string
    rootEntityType: "OPPORTUNITY"
    rootEntityId: string
    rootDisplayId: string | null
  }
  counts: Record<string, number>
  outOfScope: OutOfScopeReference[]
  /** Schema descriptors for CustomFieldDefinitions referenced by included CustomFieldValues (ASM-12). */
  customFieldSchemas?: ScopedCustomFieldSchema[]
  /** Schema descriptors for Squads referenced by the included Opportunity (for map/create resolution). */
  squadSchemas?: ScopedSquadSchema[]
  referencingTaskCount: number
  users: { id: string; email: string; name: string | null }[]
  scoringModels: { id: string; organizationId: string }[]
  limits: {
    maxBlobBytesByKind: Record<ScopedBlobLogicalKind, number>
    maxTotalBlobBytes: number
  }
  blobs: ScopedBlobManifestEntry[]
  integrity: {
    packedBlobCount: number
    uniqueBlobCount: number
    totalPackedBlobBytes: number
    recordsSha256: string
    blobsIndexSha256: string
  }
  warnings: string[]
}

export type OpportunityBundleOptions = {
  /** Default "strict": fail closed when a referenced blob returns null (404). */
  missingBlobPolicy?: "strict" | "allow-missing"
  /** Default "strict": fail closed when a Doc embeds a private image URL from another workspace. */
  crossWorkspaceDocImagePolicy?: "strict" | "skip"
  maxBlobBytesByKind?: Partial<Record<ScopedBlobLogicalKind, number>>
  maxTotalBlobBytes?: number
}

export type VerifiedScopedOpportunityBundle = {
  manifest: ScopedOpportunityBundleManifest
  uniqueBlobDigests: string[]
}

type Row = Record<string, unknown>

const SHA256_HEX = /^[0-9a-f]{64}$/
const UUID_EXACT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PART_ROWS = 20_000
const PART_BYTES = 8 * 1024 * 1024

const MIME_BY_EXT: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  json: "application/json",
}

const IN_SCOPE_ENTITY_LINK_TYPES = new Set([
  "DOC_SPECIFIES_SCOPE",
  "ARTIFACT_ATTACHED_TO_SOLUTION",
  "ARTIFACT_ATTACHED_TO_EXPERIMENT",
])

export function scopedBlobEntry(sha256: string): string {
  return `blobs/${sha256}`
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function mimeForPath(pathname: string): string {
  const ext = pathname.split(".").pop()?.toLowerCase() ?? ""
  return MIME_BY_EXT[ext] ?? "application/octet-stream"
}

function filenameFromPath(pathname: string): string | null {
  const last = pathname.split("/").pop()
  return last && last.length > 0 ? last : null
}

function isConfinedArtifactPath(pathname: unknown, workspaceId: string): pathname is string {
  if (!isSafeStoragePath(pathname)) return false
  const segments = pathname.split("/")
  return (
    segments.length >= 3 &&
    segments[0] === "artifacts" &&
    segments[1]!.toLowerCase() === workspaceId.toLowerCase()
  )
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

function concatBytes(parts: Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/**
 * Reads a private blob enforcing `maxBytes` BEFORE buffering unbounded data when `getStream` is
 * available, and distinguishing storage access/config errors (thrown -> BLOB_STORAGE_FORBIDDEN)
 * from a missing object (null -> null).
 */
export async function readBlobBounded(
  storage: ArtifactStorage,
  pathname: string,
  maxBytes: number,
  entityMeta: { logicalKind: ScopedBlobLogicalKind; sourceEntityType: string; sourceEntityId: string },
): Promise<{ bytes: Uint8Array; sha256: string } | null> {
  if (storage.getStream) {
    let opened: { stream: ReadableStream<Uint8Array>; size: number | null } | null
    try {
      opened = await storage.getStream(pathname)
    } catch (error) {
      throw new OpportunityBundleError(
        "BLOB_STORAGE_FORBIDDEN",
        `Storage read refused for ${entityMeta.sourceEntityType} ${entityMeta.sourceEntityId}`,
        entityMeta,
        { cause: error },
      )
    }
    if (!opened) return null
    if (opened.size !== null && opened.size > maxBytes) {
      await opened.stream.cancel().catch(() => undefined)
      throw new OpportunityBundleError(
        "BLOB_OVERSIZED",
        `${entityMeta.logicalKind} on ${entityMeta.sourceEntityType} ${entityMeta.sourceEntityId} is ${opened.size} bytes (limit ${maxBytes})`,
        { ...entityMeta, byteLength: opened.size, limit: maxBytes },
      )
    }
    const reader = opened.stream.getReader()
    const hash = createHash("sha256")
    const parts: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        let next: ReadableStreamReadResult<Uint8Array>
        try {
          next = await reader.read()
        } catch (error) {
          throw new OpportunityBundleError(
            "BLOB_STORAGE_FORBIDDEN",
            `Storage stream failed for ${entityMeta.sourceEntityType} ${entityMeta.sourceEntityId}`,
            entityMeta,
            { cause: error },
          )
        }
        if (next.done) break
        const chunk = next.value
        total += chunk.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new OpportunityBundleError(
            "BLOB_OVERSIZED",
            `${entityMeta.logicalKind} on ${entityMeta.sourceEntityType} ${entityMeta.sourceEntityId} exceeds ${maxBytes} bytes`,
            { ...entityMeta, byteLength: total, limit: maxBytes },
          )
        }
        hash.update(chunk)
        parts.push(chunk)
      }
    } finally {
      reader.releaseLock()
    }
    if (opened.size !== null && opened.size !== total) {
      throw new OpportunityBundleError(
        "BLOB_INTEGRITY_MISMATCH",
        `Stored size (${opened.size}) disagreed with streamed bytes (${total}) for ${entityMeta.sourceEntityType} ${entityMeta.sourceEntityId}`,
        { ...entityMeta, expectedBytes: opened.size, actualBytes: total },
      )
    }
    return { bytes: concatBytes(parts, total), sha256: hash.digest("hex") }
  }

  let bytes: Uint8Array | null
  try {
    bytes = await storage.get(pathname)
  } catch (error) {
    throw new OpportunityBundleError(
      "BLOB_STORAGE_FORBIDDEN",
      `Storage read refused for ${entityMeta.sourceEntityType} ${entityMeta.sourceEntityId}`,
      entityMeta,
      { cause: error },
    )
  }
  if (!bytes) return null
  if (bytes.byteLength > maxBytes) {
    throw new OpportunityBundleError(
      "BLOB_OVERSIZED",
      `${entityMeta.logicalKind} on ${entityMeta.sourceEntityType} ${entityMeta.sourceEntityId} is ${bytes.byteLength} bytes (limit ${maxBytes})`,
      { ...entityMeta, byteLength: bytes.byteLength, limit: maxBytes },
    )
  }
  return { bytes, sha256: sha256Hex(bytes) }
}

async function fetchByIds(client: OpportunityBundleClient, model: string, ids: string[]): Promise<Row[]> {
  if (ids.length === 0) return []
  const delegate = delegateFor(client, model)
  const rows: Row[] = []
  for (const group of chunks(ids, 200)) {
    const page = await delegate.findMany({
      where: { id: { in: group } },
      orderBy: { id: "asc" },
    })
    rows.push(...page)
  }
  rows.sort((a, b) => String(a.id).localeCompare(String(b.id)))
  return rows
}

/**
 * Streams a portable, content-addressed zip bundle for a single Opportunity scope.
 * Throws `OpportunityNotFound` when the Opportunity does not exist in `workspaceId`,
 * or `OpportunityBundleError` on integrity, confinement, storage-permission, or size violations.
 */
export async function* exportOpportunityBundleChunks(
  client: OpportunityBundleClient,
  workspaceId: string,
  opportunityId: string,
  blobs: Pick<BlobAdapters, "artifact">,
  options: OpportunityBundleOptions = {},
): AsyncGenerator<Uint8Array> {
  const missingBlobPolicy = options.missingBlobPolicy ?? "strict"
  const crossWorkspaceDocImagePolicy = options.crossWorkspaceDocImagePolicy ?? "strict"
  const maxBlobBytesByKind: Record<ScopedBlobLogicalKind, number> = {
    ...DEFAULT_MAX_BLOB_BYTES_BY_KIND,
    ...options.maxBlobBytesByKind,
  }
  const maxTotalBlobBytes = options.maxTotalBlobBytes ?? DEFAULT_MAX_TOTAL_BLOB_BYTES

  const ws = await client.workspace.findFirst({
    where: { id: workspaceId },
    select: { id: true, organizationId: true, slug: true, name: true },
  })
  if (!ws) throw new OpportunityBundleError("WORKSPACE_NOT_FOUND", `Workspace not found: ${workspaceId}`)

  const scope: OpportunityExportScope = await computeOpportunityExportScope(client, workspaceId, opportunityId)

  // Fetch all in-scope model rows in deterministic order.
  const modelRows = new Map<string, Row[]>()
  const fetchPlan: Array<[string, string[]]> = [
    ["Opportunity", scope.included.opportunityIds],
    ["Solution", scope.included.solutionIds],
    ["Assumption", scope.included.assumptionIds],
    ["Experiment", scope.included.experimentIds],
    ["ExperimentResult", scope.included.experimentResultIds],
    ["Evidence", scope.included.evidenceIds],
    ["SolutionComment", scope.included.solutionCommentIds],
    ["OpportunityScore", scope.included.opportunityScoreIds],
    ["SolutionScore", scope.included.solutionScoreIds],
    ["Doc", scope.included.docIds],
    ["Artifact", scope.included.artifactIds],
    ["CustomFieldValue", scope.included.customFieldValueIds],
  ]

  for (const [model, ids] of fetchPlan) {
    modelRows.set(model, await fetchByIds(client, model, ids))
  }

  // Child rows for included Docs and Artifacts (history + blob-bearing revisions).
  const docVersions: Row[] = scope.included.docIds.length
    ? ((await client.docVersion.findMany({
        where: { docId: { in: scope.included.docIds } },
        orderBy: { id: "asc" },
      })) as unknown as Row[])
    : []
  const artifactRevisions: Row[] = scope.included.artifactIds.length
    ? ((await client.artifactRevision.findMany({
        where: { artifactId: { in: scope.included.artifactIds } },
        orderBy: { id: "asc" },
      })) as unknown as Row[])
    : []

  // Refuse Geode-hosted docs in scope (same rule as whole-workspace export).
  for (const doc of modelRows.get("Doc") ?? []) {
    if (doc.storageProvider === "GEODE") {
      throw new OpportunityBundleError(
        "UNSUPPORTED_GEODE_DOC",
        `Doc ${String(doc.id)} uses Geode content storage, which cannot be exported yet.`,
        { entityType: "Doc", entityId: String(doc.id) },
      )
    }
  }
  for (const ver of docVersions) {
    if (ver.storageProvider === "GEODE") {
      throw new OpportunityBundleError(
        "UNSUPPORTED_GEODE_DOC",
        `DocVersion ${String(ver.id)} uses Geode content storage, which cannot be exported yet.`,
        { entityType: "DocVersion", entityId: String(ver.id) },
      )
    }
  }

  // In-scope EntityLink rows connecting two included entities.
  const includedEntityIds = new Set<string>([
    ...scope.included.opportunityIds,
    ...scope.included.solutionIds,
    ...scope.included.assumptionIds,
    ...scope.included.experimentIds,
    ...scope.included.docIds,
    ...scope.included.artifactIds,
  ])
  const candidateLinks =
    scope.included.docIds.length || scope.included.artifactIds.length
      ? ((await client.entityLink.findMany({
          where: {
            workspaceId,
            linkType: { in: [...IN_SCOPE_ENTITY_LINK_TYPES] },
            fromId: { in: [...scope.included.docIds, ...scope.included.artifactIds] },
          },
          orderBy: { id: "asc" },
        })) as unknown as Row[])
      : []
  const inScopeEntityLinks = candidateLinks.filter(
    (link) => includedEntityIds.has(String(link.fromId)) && includedEntityIds.has(String(link.toId)),
  )

  modelRows.set("DocVersion", docVersions)
  modelRows.set("ArtifactRevision", artifactRevisions)
  modelRows.set("EntityLink", inScopeEntityLinks)

  // ---- Pack & verify blobs before emitting records so doc URLs and scrubbed revisions stay consistent ----
  const warnings = [...scope.warnings]
  const blobManifest: ScopedBlobManifestEntry[] = []
  const uniqueBlobs = new Map<string, { bytes: Uint8Array; mimeType: string }>()
  let totalPackedBlobBytes = 0
  let blobSeq = 0
  const nextBlobRefId = () => `blob_${String(++blobSeq).padStart(4, "0")}`

  const registerPackedBlob = (
    sha256: string,
    bytes: Uint8Array,
    mimeType: string,
    entityMeta: { logicalKind: ScopedBlobLogicalKind; sourceEntityType: string; sourceEntityId: string },
  ) => {
    if (!uniqueBlobs.has(sha256)) {
      if (totalPackedBlobBytes + bytes.byteLength > maxTotalBlobBytes) {
        throw new OpportunityBundleError(
          "BUNDLE_SIZE_LIMIT_EXCEEDED",
          `Total bundle blob size would exceed ${maxTotalBlobBytes} bytes at ${entityMeta.sourceEntityType} ${entityMeta.sourceEntityId}`,
          {
            ...entityMeta,
            currentTotalBytes: totalPackedBlobBytes,
            blobBytes: bytes.byteLength,
            limit: maxTotalBlobBytes,
          },
        )
      }
      uniqueBlobs.set(sha256, { bytes, mimeType })
      totalPackedBlobBytes += bytes.byteLength
    }
  }

  // 1. ArtifactRevision blobs (HTML payloads + captured thumbnails) and external metadata-only revisions.
  const scrubbedArtifactRevisions: Row[] = []
  for (const rev of artifactRevisions) {
    const revId = String(rev.id)
    const artifactId = String(rev.artifactId)
    const blobPathname = typeof rev.blobPathname === "string" && rev.blobPathname ? rev.blobPathname : null
    const thumbnailPathname = typeof rev.thumbnailPathname === "string" && rev.thumbnailPathname ? rev.thumbnailPathname : null
    const externalUrl = typeof rev.externalUrl === "string" && rev.externalUrl ? rev.externalUrl : null

    if (blobPathname) {
      if (!isConfinedArtifactPath(blobPathname, workspaceId)) {
        throw new OpportunityBundleError(
          "CROSS_WORKSPACE_BLOB_REF",
          `ArtifactRevision ${revId} references a storage path outside workspace ${workspaceId}`,
          { sourceEntityType: "ArtifactRevision", sourceEntityId: revId, slot: "blobPathname" },
        )
      }
      const meta = { logicalKind: "ARTIFACT_HTML_REVISION" as const, sourceEntityType: "ArtifactRevision", sourceEntityId: revId }
      const read = await readBlobBounded(blobs.artifact, blobPathname, maxBlobBytesByKind.ARTIFACT_HTML_REVISION, meta)
      if (!read) {
        if (missingBlobPolicy === "strict") {
          throw new OpportunityBundleError(
            "BLOB_MISSING",
            `Missing artifact blob for ArtifactRevision ${revId}`,
            { ...meta, slot: "blobPathname" },
          )
        }
        warnings.push(`Missing artifact blob for ArtifactRevision ${revId}`)
        blobManifest.push({
          blobRefId: nextBlobRefId(),
          logicalKind: "ARTIFACT_HTML_REVISION",
          sourceEntityType: "ArtifactRevision",
          sourceEntityId: revId,
          parentEntityId: artifactId,
          originalFilename: typeof rev.filename === "string" ? rev.filename : filenameFromPath(blobPathname),
          originalSlot: "blobPathname",
          visibility: "PRIVATE",
          status: "MISSING",
          sha256: null,
          byteLength: null,
          mimeType: typeof rev.mimeType === "string" ? rev.mimeType : mimeForPath(blobPathname),
          archivePath: null,
        })
      } else {
        if (typeof rev.sha256 === "string" && rev.sha256 && rev.sha256.toLowerCase() !== read.sha256) {
          throw new OpportunityBundleError(
            "BLOB_INTEGRITY_MISMATCH",
            `SHA-256 mismatch for ArtifactRevision ${revId}`,
            { ...meta, expectedSha256: rev.sha256.toLowerCase(), actualSha256: read.sha256 },
          )
        }
        if (typeof rev.byteSize === "number" && rev.byteSize !== read.bytes.byteLength) {
          throw new OpportunityBundleError(
            "BLOB_INTEGRITY_MISMATCH",
            `Byte size mismatch for ArtifactRevision ${revId}: DB=${rev.byteSize}, stored=${read.bytes.byteLength}`,
            { ...meta, expectedBytes: rev.byteSize, actualBytes: read.bytes.byteLength },
          )
        }
        const mimeType = typeof rev.mimeType === "string" && rev.mimeType ? rev.mimeType : mimeForPath(blobPathname)
        registerPackedBlob(read.sha256, read.bytes, mimeType, meta)
        blobManifest.push({
          blobRefId: nextBlobRefId(),
          logicalKind: "ARTIFACT_HTML_REVISION",
          sourceEntityType: "ArtifactRevision",
          sourceEntityId: revId,
          parentEntityId: artifactId,
          originalFilename: typeof rev.filename === "string" ? rev.filename : filenameFromPath(blobPathname),
          originalSlot: "blobPathname",
          visibility: "PRIVATE",
          status: "PACKED",
          sha256: read.sha256,
          byteLength: read.bytes.byteLength,
          mimeType,
          archivePath: scopedBlobEntry(read.sha256),
        })
      }
    } else if (externalUrl) {
      // External / Google Drive / v0 chat revisions carry URL metadata only — never fetched or proxied.
      blobManifest.push({
        blobRefId: nextBlobRefId(),
        logicalKind: "ARTIFACT_HTML_REVISION",
        sourceEntityType: "ArtifactRevision",
        sourceEntityId: revId,
        parentEntityId: artifactId,
        originalFilename: typeof rev.filename === "string" ? rev.filename : null,
        originalSlot: "externalUrl",
        visibility: "PRIVATE",
        status: "SKIPPED_EXTERNAL",
        sha256: null,
        byteLength: null,
        mimeType: null,
        archivePath: null,
        externalUrl,
      })
    }

    if (thumbnailPathname) {
      if (!isConfinedArtifactPath(thumbnailPathname, workspaceId)) {
        throw new OpportunityBundleError(
          "CROSS_WORKSPACE_BLOB_REF",
          `ArtifactRevision ${revId} references a thumbnail path outside workspace ${workspaceId}`,
          { sourceEntityType: "ArtifactRevision", sourceEntityId: revId, slot: "thumbnailPathname" },
        )
      }
      const meta = { logicalKind: "ARTIFACT_THUMBNAIL" as const, sourceEntityType: "ArtifactRevision", sourceEntityId: revId }
      const read = await readBlobBounded(blobs.artifact, thumbnailPathname, maxBlobBytesByKind.ARTIFACT_THUMBNAIL, meta)
      if (!read) {
        if (missingBlobPolicy === "strict") {
          throw new OpportunityBundleError(
            "BLOB_MISSING",
            `Missing thumbnail blob for ArtifactRevision ${revId}`,
            { ...meta, slot: "thumbnailPathname" },
          )
        }
        warnings.push(`Missing thumbnail blob for ArtifactRevision ${revId}`)
        blobManifest.push({
          blobRefId: nextBlobRefId(),
          logicalKind: "ARTIFACT_THUMBNAIL",
          sourceEntityType: "ArtifactRevision",
          sourceEntityId: revId,
          parentEntityId: artifactId,
          originalFilename: filenameFromPath(thumbnailPathname),
          originalSlot: "thumbnailPathname",
          visibility: "PRIVATE",
          status: "MISSING",
          sha256: null,
          byteLength: null,
          mimeType: typeof rev.thumbnailMimeType === "string" ? rev.thumbnailMimeType : mimeForPath(thumbnailPathname),
          archivePath: null,
        })
      } else {
        if (typeof rev.thumbnailByteSize === "number" && rev.thumbnailByteSize !== read.bytes.byteLength) {
          throw new OpportunityBundleError(
            "BLOB_INTEGRITY_MISMATCH",
            `Thumbnail byte size mismatch for ArtifactRevision ${revId}: DB=${rev.thumbnailByteSize}, stored=${read.bytes.byteLength}`,
            { ...meta, expectedBytes: rev.thumbnailByteSize, actualBytes: read.bytes.byteLength },
          )
        }
        const mimeType =
          typeof rev.thumbnailMimeType === "string" && rev.thumbnailMimeType
            ? rev.thumbnailMimeType
            : mimeForPath(thumbnailPathname)
        registerPackedBlob(read.sha256, read.bytes, mimeType, meta)
        blobManifest.push({
          blobRefId: nextBlobRefId(),
          logicalKind: "ARTIFACT_THUMBNAIL",
          sourceEntityType: "ArtifactRevision",
          sourceEntityId: revId,
          parentEntityId: artifactId,
          originalFilename: filenameFromPath(thumbnailPathname),
          originalSlot: "thumbnailPathname",
          visibility: "PRIVATE",
          status: "PACKED",
          sha256: read.sha256,
          byteLength: read.bytes.byteLength,
          mimeType,
          archivePath: scopedBlobEntry(read.sha256),
        })
      }
    }

    // Decouple exported revision records from source storage keys; Phase 3 re-binds via manifest.blobs[].
    scrubbedArtifactRevisions.push({
      ...rev,
      blobPathname: null,
      thumbnailPathname: null,
    })
  }
  modelRows.set("ArtifactRevision", scrubbedArtifactRevisions)

  // 2. Inline private Doc / DocVersion screenshots.
  const ownImageCache = new Map<string, { sha256: string; byteLength: number; mimeType: string } | null>()

  const rewriteDocContentImages = async (
    sourceEntityType: "Doc" | "DocVersion",
    row: Row,
    parentEntityId?: string,
  ): Promise<Row> => {
    if (typeof row.content !== "string" || !row.content) return row
    const entityId = String(row.id)
    const matches = [...row.content.matchAll(DOC_IMAGE_URL)]
    if (matches.length === 0) return row

    let rewritten = row.content
    const seenUrls = new Set<string>()
    for (const match of matches) {
      const fullUrl = match[0]
      const urlWsId = match[1]!
      const imageName = match[2]!
      if (seenUrls.has(fullUrl)) continue
      seenUrls.add(fullUrl)

      if (urlWsId.toLowerCase() !== workspaceId.toLowerCase()) {
        if (crossWorkspaceDocImagePolicy === "strict") {
          throw new OpportunityBundleError(
            "CROSS_WORKSPACE_BLOB_REF",
            `${sourceEntityType} ${entityId} embeds an image URL belonging to another workspace`,
            { sourceEntityType, sourceEntityId: entityId, imageName },
          )
        }
        warnings.push(`Skipped cross-workspace doc image on ${sourceEntityType} ${entityId}`)
        blobManifest.push({
          blobRefId: nextBlobRefId(),
          logicalKind: "DOC_IMAGE",
          sourceEntityType,
          sourceEntityId: entityId,
          ...(parentEntityId ? { parentEntityId } : {}),
          originalFilename: imageName,
          originalSlot: fullUrl,
          visibility: "PRIVATE",
          status: "SKIPPED_CROSS_WORKSPACE",
          sha256: null,
          byteLength: null,
          mimeType: null,
          archivePath: null,
        })
        continue
      }

      const pathname = docImagePathname(workspaceId, imageName)
      if (!isSafeStoragePath(pathname)) {
        throw new OpportunityBundleError(
          "CROSS_WORKSPACE_BLOB_REF",
          `${sourceEntityType} ${entityId} contains an unsafe image filename`,
          { sourceEntityType, sourceEntityId: entityId },
        )
      }

      const meta = { logicalKind: "DOC_IMAGE" as const, sourceEntityType, sourceEntityId: entityId }
      let resolved = ownImageCache.get(pathname)
      if (resolved === undefined) {
        const read = await readBlobBounded(blobs.artifact, pathname, maxBlobBytesByKind.DOC_IMAGE, meta)
        if (!read) {
          resolved = null
        } else {
          const mimeType = mimeForPath(imageName)
          registerPackedBlob(read.sha256, read.bytes, mimeType, meta)
          resolved = { sha256: read.sha256, byteLength: read.bytes.byteLength, mimeType }
        }
        ownImageCache.set(pathname, resolved)
      }

      if (!resolved) {
        if (missingBlobPolicy === "strict") {
          throw new OpportunityBundleError(
            "BLOB_MISSING",
            `Missing doc image ${imageName} referenced by ${sourceEntityType} ${entityId}`,
            { ...meta, imageName },
          )
        }
        warnings.push(`Missing doc image ${imageName} referenced by ${sourceEntityType} ${entityId}`)
        blobManifest.push({
          blobRefId: nextBlobRefId(),
          logicalKind: "DOC_IMAGE",
          sourceEntityType,
          sourceEntityId: entityId,
          ...(parentEntityId ? { parentEntityId } : {}),
          originalFilename: imageName,
          originalSlot: fullUrl,
          visibility: "PRIVATE",
          status: "MISSING",
          sha256: null,
          byteLength: null,
          mimeType: mimeForPath(imageName),
          archivePath: null,
        })
        continue
      }

      const placeholder = `${SCOPED_BLOB_PLACEHOLDER_PREFIX}${resolved.sha256}`
      rewritten = rewritten.split(fullUrl).join(placeholder)
      blobManifest.push({
        blobRefId: nextBlobRefId(),
        logicalKind: "DOC_IMAGE",
        sourceEntityType,
        sourceEntityId: entityId,
        ...(parentEntityId ? { parentEntityId } : {}),
        originalFilename: imageName,
        originalSlot: placeholder,
        visibility: "PRIVATE",
        status: "PACKED",
        sha256: resolved.sha256,
        byteLength: resolved.byteLength,
        mimeType: resolved.mimeType,
        archivePath: scopedBlobEntry(resolved.sha256),
      })
    }

    return rewritten === row.content ? row : { ...row, content: rewritten }
  }

  const rewrittenDocs: Row[] = []
  for (const doc of modelRows.get("Doc") ?? []) {
    rewrittenDocs.push(await rewriteDocContentImages("Doc", doc))
  }
  modelRows.set("Doc", rewrittenDocs)

  const rewrittenDocVersions: Row[] = []
  for (const ver of docVersions) {
    rewrittenDocVersions.push(await rewriteDocContentImages("DocVersion", ver, String(ver.docId)))
  }
  modelRows.set("DocVersion", rewrittenDocVersions)

  // ---- Write NDJSON records deterministically and compute integrity hashes ----
  const writer = new BundleWriter()
  const exportedIds = new Set<string>([workspaceId.toLowerCase()])
  const referencedIds = new Set<string>()
  const counts: Record<string, number> = {}
  const recordEntriesForDigest: Array<{ name: string; content: string }> = []

  const orderedModels = [
    "Opportunity",
    "Solution",
    "Assumption",
    "Experiment",
    "ExperimentResult",
    "Evidence",
    "SolutionComment",
    "OpportunityScore",
    "SolutionScore",
    "Doc",
    "DocVersion",
    "Artifact",
    "ArtifactRevision",
    "CustomFieldValue",
    "EntityLink",
  ]

  for (const model of orderedModels) {
    const rows = modelRows.get(model) ?? []
    counts[model] = rows.length
    if (rows.length === 0) continue

    let part = 0
    let lines: string[] = []
    let bytes = 0
    const flush = function* () {
      if (lines.length === 0) return
      const name = dataEntry(model, part++)
      const text = lines.join("\n") + "\n"
      recordEntriesForDigest.push({ name, content: text })
      writer.addText(name, text)
      lines = []
      bytes = 0
      yield* writer.drain()
    }

    for (const raw of rows) {
      const encoded = encodeRow(model, raw)
      for (const col of SECRET_COLUMNS[model] ?? []) {
        if (col in encoded) encoded[col] = null
      }
      if (modelHasId(model) && typeof encoded.id === "string") {
        exportedIds.add(encoded.id.toLowerCase())
      }
      for (const [k, v] of Object.entries(encoded)) {
        if (typeof v === "string" && k !== "id" && UUID_EXACT.test(v)) {
          referencedIds.add(v.toLowerCase())
        }
      }
      const line = JSON.stringify(encoded)
      lines.push(line)
      bytes += line.length
      if (lines.length >= PART_ROWS || bytes >= PART_BYTES) yield* flush()
    }
    yield* flush()
  }

  // Write deduplicated content-addressed blobs in deterministic digest order.
  for (const sha256 of [...uniqueBlobs.keys()].sort()) {
    const entry = uniqueBlobs.get(sha256)!
    const compress = entry.mimeType.startsWith("text/") || entry.mimeType.includes("json")
    writer.add(scopedBlobEntry(sha256), entry.bytes, compress)
    yield* writer.drain()
  }

  // Describe referenced Users and org ScoringModels (same pattern as whole-workspace export).
  const unresolvedIds = [...referencedIds].filter((id) => !exportedIds.has(id)).sort()
  const users: ScopedOpportunityBundleManifest["users"] = []
  const scoringModels: ScopedOpportunityBundleManifest["scoringModels"] = []
  for (const group of chunks(unresolvedIds, 500)) {
    const foundUsers = await client.user.findMany({
      where: { id: { in: group } },
      select: { id: true, email: true, name: true },
      orderBy: { id: "asc" },
    })
    for (const u of foundUsers) {
      if (typeof u.email === "string") users.push({ id: u.id, email: u.email, name: u.name ?? null })
    }
    const foundModels = await client.scoringModel.findMany({
      where: { id: { in: group } },
      select: { id: true, organizationId: true },
      orderBy: { id: "asc" },
    })
    for (const s of foundModels) {
      scoringModels.push({ id: s.id, organizationId: s.organizationId })
    }
  }

  const rootRow = (modelRows.get("Opportunity") ?? [])[0]
  const rootDisplayId =
    rootRow && typeof rootRow.seqPrefix === "string" && typeof rootRow.seqNumber === "number"
      ? `${rootRow.seqPrefix}-${rootRow.seqNumber}`
      : null

  const recordsHash = createHash("sha256")
  for (const entry of recordEntriesForDigest.sort((a, b) => a.name.localeCompare(b.name))) {
    recordsHash.update(entry.name)
    recordsHash.update("\0")
    recordsHash.update(entry.content)
    recordsHash.update("\0")
  }
  const recordsSha256 = recordsHash.digest("hex")
  const blobsIndexSha256 = sha256Hex(JSON.stringify(blobManifest))
  const packedBlobCount = blobManifest.filter((b) => b.status === "PACKED").length

  // Describe out-of-scope CustomFieldDefinitions (+ SharedFieldOptionSets) and Squads so Phase 3
  // import can validate type/option-set compatibility (ASM-12) and support create/map resolutions.
  const outOfScopeFieldIds = [
    ...new Set(scope.outOfScope.filter((r) => r.model === "CustomFieldDefinition").map((r) => r.id)),
  ].sort()
  const customFieldSchemas: ScopedCustomFieldSchema[] = []
  if (outOfScopeFieldIds.length > 0) {
    const defs = await client.customFieldDefinition.findMany({
      where: { id: { in: outOfScopeFieldIds }, workspaceId },
      include: { sharedOptionSet: true },
      orderBy: { id: "asc" },
    })
    for (const def of defs) {
      customFieldSchemas.push({
        id: def.id,
        name: def.name,
        objectType: def.objectType,
        fieldType: def.fieldType,
        required: def.required,
        order: def.order,
        options: resolveEffectiveOptions(def),
        sharedOptionSet: def.sharedOptionSet
          ? {
              id: def.sharedOptionSet.id,
              name: def.sharedOptionSet.name,
              options: parseSelectOptions(def.sharedOptionSet.options),
            }
          : null,
      })
    }
  }

  const outOfScopeSquadIds = [
    ...new Set(scope.outOfScope.filter((r) => r.model === "Squad").map((r) => r.id)),
  ].sort()
  const squadSchemas: ScopedSquadSchema[] = []
  if (outOfScopeSquadIds.length > 0) {
    const squads = await client.squad.findMany({
      where: { id: { in: outOfScopeSquadIds }, workspaceId },
      orderBy: { id: "asc" },
    })
    for (const sq of squads) {
      squadSchemas.push({ id: sq.id, name: sq.name, color: sq.color })
    }
  }

  const manifest: ScopedOpportunityBundleManifest = {
    formatVersion: SCOPED_BUNDLE_FORMAT_VERSION,
    bundleKind: SCOPED_BUNDLE_KIND,
    exportId: randomUUID(),
    exportedAt: new Date().toISOString(),
    source: {
      workspaceId: ws.id,
      organizationId: ws.organizationId,
      slug: ws.slug,
      name: ws.name,
      rootEntityType: "OPPORTUNITY",
      rootEntityId: opportunityId,
      rootDisplayId,
    },
    counts,
    outOfScope: scope.outOfScope,
    customFieldSchemas,
    squadSchemas,
    referencingTaskCount: scope.referencingTaskCount,
    users,
    scoringModels,
    limits: {
      maxBlobBytesByKind,
      maxTotalBlobBytes,
    },
    blobs: blobManifest,
    integrity: {
      packedBlobCount,
      uniqueBlobCount: uniqueBlobs.size,
      totalPackedBlobBytes,
      recordsSha256,
      blobsIndexSha256,
    },
    warnings,
  }

  writer.addText(SCOPED_MANIFEST_PATH, JSON.stringify(manifest, null, 2))
  yield* writer.end()
}

export async function exportOpportunityBundleToBuffer(
  client: OpportunityBundleClient,
  workspaceId: string,
  opportunityId: string,
  blobs: Pick<BlobAdapters, "artifact">,
  options: OpportunityBundleOptions = {},
): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let total = 0
  for await (const chunk of exportOpportunityBundleChunks(client, workspaceId, opportunityId, blobs, options)) {
    parts.push(chunk)
    total += chunk.byteLength
  }
  return concatBytes(parts, total)
}

/**
 * Verifies a scoped Opportunity bundle archive before Phase 3 import or cross-org blob staging:
 *   - rejects unsafe ZIP entry paths (traversal, absolute, backslash, control chars)
 *   - validates `formatVersion`, `bundleKind`, `recordsSha256`, and `blobsIndexSha256`
 *   - verifies every `PACKED` manifest entry against `blobs/<sha256>` (exact byteLength + SHA-256)
 *   - rejects any unreferenced or malformed entry under `blobs/`
 */
export function verifyScopedOpportunityBundle(bundleBytes: Uint8Array): VerifiedScopedOpportunityBundle {
  let reader: BundleReader
  try {
    reader = new BundleReader(bundleBytes)
  } catch (error) {
    throw new OpportunityBundleError("INVALID_BUNDLE", "Archive is not a valid zip bundle", undefined, { cause: error })
  }

  const allEntries = reader.list("")
  for (const name of allEntries) {
    if (!isSafeStoragePath(name)) {
      throw new OpportunityBundleError("INVALID_BUNDLE", `Bundle contains unsafe entry path: ${name}`, { name })
    }
  }

  const rawManifest = reader.readText(SCOPED_MANIFEST_PATH)
  if (!rawManifest) {
    throw new OpportunityBundleError("INVALID_BUNDLE", "Scoped bundle is missing manifest.json")
  }

  let manifest: ScopedOpportunityBundleManifest
  try {
    manifest = JSON.parse(rawManifest) as ScopedOpportunityBundleManifest
  } catch (error) {
    throw new OpportunityBundleError("INVALID_BUNDLE", "manifest.json is not valid JSON", undefined, { cause: error })
  }

  if (manifest.formatVersion !== SCOPED_BUNDLE_FORMAT_VERSION || manifest.bundleKind !== SCOPED_BUNDLE_KIND) {
    throw new OpportunityBundleError(
      "INVALID_BUNDLE",
      `Unsupported scoped bundle header (formatVersion=${String(manifest.formatVersion)}, bundleKind=${String(manifest.bundleKind)})`,
      { formatVersion: manifest.formatVersion, bundleKind: manifest.bundleKind },
    )
  }

  if (!Array.isArray(manifest.blobs) || !manifest.integrity) {
    throw new OpportunityBundleError("INVALID_BUNDLE", "manifest.json is missing blobs or integrity sections")
  }

  // 1. Verify records digest across all data/* files.
  const dataEntries = reader.list("data/").sort((a, b) => a.localeCompare(b))
  const recordsHash = createHash("sha256")
  for (const name of dataEntries) {
    const content = reader.readText(name)
    if (content === null) {
      throw new OpportunityBundleError("BLOB_INTEGRITY_MISMATCH", `Unable to read record entry ${name}`, { name })
    }
    recordsHash.update(name)
    recordsHash.update("\0")
    recordsHash.update(content)
    recordsHash.update("\0")
  }
  const actualRecordsSha256 = recordsHash.digest("hex")
  if (actualRecordsSha256 !== manifest.integrity.recordsSha256) {
    throw new OpportunityBundleError(
      "BLOB_INTEGRITY_MISMATCH",
      "Records digest does not match manifest.integrity.recordsSha256",
      { expected: manifest.integrity.recordsSha256, actual: actualRecordsSha256 },
    )
  }

  // 2. Verify manifest.blobs[] index digest.
  const actualBlobsIndexSha256 = sha256Hex(JSON.stringify(manifest.blobs))
  if (actualBlobsIndexSha256 !== manifest.integrity.blobsIndexSha256) {
    throw new OpportunityBundleError(
      "BLOB_INTEGRITY_MISMATCH",
      "Blob index digest does not match manifest.integrity.blobsIndexSha256",
      { expected: manifest.integrity.blobsIndexSha256, actual: actualBlobsIndexSha256 },
    )
  }

  // 3. Verify every PACKED blob entry and ensure no unreferenced blobs/* entries exist.
  const expectedBlobPaths = new Set<string>()
  const uniqueDigests = new Map<string, number>()
  let packedCount = 0

  for (const entry of manifest.blobs) {
    if (entry.status !== "PACKED") continue
    packedCount++
    if (!entry.sha256 || !SHA256_HEX.test(entry.sha256)) {
      throw new OpportunityBundleError("BLOB_INTEGRITY_MISMATCH", `Invalid sha256 on ${entry.blobRefId}`, {
        blobRefId: entry.blobRefId,
      })
    }
    const expectedPath = scopedBlobEntry(entry.sha256)
    if (entry.archivePath !== expectedPath) {
      throw new OpportunityBundleError("BLOB_INTEGRITY_MISMATCH", `Archive path mismatch on ${entry.blobRefId}`, {
        blobRefId: entry.blobRefId,
        expectedPath,
        actualPath: entry.archivePath,
      })
    }
    expectedBlobPaths.add(expectedPath)

    const bytes = reader.read(expectedPath)
    if (!bytes) {
      throw new OpportunityBundleError("BLOB_INTEGRITY_MISMATCH", `Missing packed blob entry ${expectedPath}`, {
        blobRefId: entry.blobRefId,
        archivePath: expectedPath,
      })
    }
    if (entry.byteLength === null || bytes.byteLength !== entry.byteLength) {
      throw new OpportunityBundleError(
        "BLOB_INTEGRITY_MISMATCH",
        `Byte length mismatch for ${expectedPath}: expected ${String(entry.byteLength)}, got ${bytes.byteLength}`,
        { blobRefId: entry.blobRefId, expectedBytes: entry.byteLength, actualBytes: bytes.byteLength },
      )
    }
    const actualSha = sha256Hex(bytes)
    if (actualSha !== entry.sha256) {
      throw new OpportunityBundleError(
        "BLOB_INTEGRITY_MISMATCH",
        `SHA-256 mismatch for ${expectedPath}: expected ${entry.sha256}, got ${actualSha}`,
        { blobRefId: entry.blobRefId, expectedSha256: entry.sha256, actualSha256: actualSha },
      )
    }
    uniqueDigests.set(entry.sha256, bytes.byteLength)
  }

  const actualBlobEntries = reader.list("blobs/")
  for (const path of actualBlobEntries) {
    if (!expectedBlobPaths.has(path)) {
      throw new OpportunityBundleError("BLOB_INTEGRITY_MISMATCH", `Unreferenced blob entry in archive: ${path}`, {
        archivePath: path,
      })
    }
  }

  const totalUniqueBytes = [...uniqueDigests.values()].reduce((sum, n) => sum + n, 0)
  if (
    packedCount !== manifest.integrity.packedBlobCount ||
    uniqueDigests.size !== manifest.integrity.uniqueBlobCount ||
    totalUniqueBytes !== manifest.integrity.totalPackedBlobBytes
  ) {
    throw new OpportunityBundleError("BLOB_INTEGRITY_MISMATCH", "Manifest integrity summary counts do not match archive", {
      expected: {
        packedBlobCount: manifest.integrity.packedBlobCount,
        uniqueBlobCount: manifest.integrity.uniqueBlobCount,
        totalPackedBlobBytes: manifest.integrity.totalPackedBlobBytes,
      },
      actual: {
        packedBlobCount: packedCount,
        uniqueBlobCount: uniqueDigests.size,
        totalPackedBlobBytes: totalUniqueBytes,
      },
    })
  }

  return {
    manifest,
    uniqueBlobDigests: [...uniqueDigests.keys()].sort(),
  }
}

/** Reads every row for `model` from a verified scoped bundle. */
export function readScopedBundleRows(bundleBytes: Uint8Array, model: string): Record<string, unknown>[] {
  const reader = new BundleReader(bundleBytes)
  const out: Record<string, unknown>[] = []
  for (const name of reader.list(dataPrefix(model)).sort()) {
    const text = reader.readText(name)
    if (!text) continue
    for (const line of text.split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>)
    }
  }
  return out
}
