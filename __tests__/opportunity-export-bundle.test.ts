import { createHash } from "node:crypto"
import { zipSync, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { ArtifactStorage } from "@/lib/artifact-storage"
import {
  OpportunityBundleError,
  SCOPED_BUNDLE_FORMAT_VERSION,
  SCOPED_BUNDLE_KIND,
  readBlobBounded,
  scopedBlobEntry,
  verifyScopedOpportunityBundle,
  type ScopedOpportunityBundleManifest,
} from "@/lib/workspace-export/opportunity-export-bundle"

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function makeMinimalValidBundle(blobBytes = new TextEncoder().encode("<!doctype html><p>v1</p>")): Uint8Array {
  const blobDigest = sha256(blobBytes)
  const oppRecord = JSON.stringify({ id: "00000000-0000-0000-0000-000000000001", title: "Test" }) + "\n"
  const recordName = "data/Opportunity.0000.ndjson"
  const recordsSha256 = createHash("sha256")
    .update(recordName)
    .update("\0")
    .update(oppRecord)
    .update("\0")
    .digest("hex")

  const blobs: ScopedOpportunityBundleManifest["blobs"] = [
    {
      blobRefId: "blob_0001",
      logicalKind: "ARTIFACT_HTML_REVISION",
      sourceEntityType: "ArtifactRevision",
      sourceEntityId: "00000000-0000-0000-0000-000000000010",
      parentEntityId: "00000000-0000-0000-0000-000000000009",
      originalFilename: "index.html",
      originalSlot: "blobPathname",
      visibility: "PRIVATE",
      status: "PACKED",
      sha256: blobDigest,
      byteLength: blobBytes.byteLength,
      mimeType: "text/html; charset=utf-8",
      archivePath: scopedBlobEntry(blobDigest),
    },
  ]

  const manifest: ScopedOpportunityBundleManifest = {
    formatVersion: SCOPED_BUNDLE_FORMAT_VERSION,
    bundleKind: SCOPED_BUNDLE_KIND,
    exportId: "00000000-0000-0000-0000-000000000099",
    exportedAt: "2026-12-04T00:00:00.000Z",
    source: {
      workspaceId: "00000000-0000-0000-0000-000000000002",
      organizationId: "00000000-0000-0000-0000-000000000003",
      slug: "src-ws",
      name: "Source WS",
      rootEntityType: "OPPORTUNITY",
      rootEntityId: "00000000-0000-0000-0000-000000000001",
      rootDisplayId: "OPP-1",
    },
    counts: { Opportunity: 1 },
    outOfScope: [],
    referencingTaskCount: 0,
    users: [],
    scoringModels: [],
    limits: {
      maxBlobBytesByKind: {
        ARTIFACT_HTML_REVISION: 2 * 1024 * 1024,
        ARTIFACT_THUMBNAIL: 10 * 1024 * 1024,
        DOC_IMAGE: 10 * 1024 * 1024,
      },
      maxTotalBlobBytes: 100 * 1024 * 1024,
    },
    blobs,
    integrity: {
      packedBlobCount: 1,
      uniqueBlobCount: 1,
      totalPackedBlobBytes: blobBytes.byteLength,
      recordsSha256,
      blobsIndexSha256: sha256(JSON.stringify(blobs)),
    },
    warnings: [],
  }

  return zipSync({
    [recordName]: new TextEncoder().encode(oppRecord),
    [scopedBlobEntry(blobDigest)]: blobBytes,
    "manifest.json": new TextEncoder().encode(JSON.stringify(manifest)),
  })
}

describe("verifyScopedOpportunityBundle", () => {
  it("accepts a valid content-addressed scoped bundle", () => {
    const zip = makeMinimalValidBundle()
    const verified = verifyScopedOpportunityBundle(zip)
    expect(verified.manifest.bundleKind).toBe(SCOPED_BUNDLE_KIND)
    expect(verified.uniqueBlobDigests).toHaveLength(1)
  })

  it("rejects a 1-byte tamper in a packed blob entry", () => {
    const zip = makeMinimalValidBundle()
    const files = unzipSync(zip)
    const blobPath = Object.keys(files).find((k) => k.startsWith("blobs/"))!
    const tampered = new Uint8Array(files[blobPath]!)
    tampered[0] = tampered[0]! ^ 0xff
    files[blobPath] = tampered

    let caught: unknown
    try {
      verifyScopedOpportunityBundle(zipSync(files))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(OpportunityBundleError)
    expect((caught as OpportunityBundleError).code).toBe("BLOB_INTEGRITY_MISMATCH")
  })

  it("rejects a tampered record NDJSON file", () => {
    const zip = makeMinimalValidBundle()
    const files = unzipSync(zip)
    files["data/Opportunity.0000.ndjson"] = new TextEncoder().encode('{"id":"tampered"}\n')

    expect(() => verifyScopedOpportunityBundle(zipSync(files))).toThrowError(OpportunityBundleError)
    try {
      verifyScopedOpportunityBundle(zipSync(files))
    } catch (e) {
      expect((e as OpportunityBundleError).code).toBe("BLOB_INTEGRITY_MISMATCH")
    }
  })

  it("rejects unreferenced orphan entries under blobs/", () => {
    const zip = makeMinimalValidBundle()
    const files = unzipSync(zip)
    files[`blobs/${"a".repeat(64)}`] = new Uint8Array([1, 2, 3])

    try {
      verifyScopedOpportunityBundle(zipSync(files))
      expect.unreachable("should throw")
    } catch (e) {
      expect(e).toBeInstanceOf(OpportunityBundleError)
      expect((e as OpportunityBundleError).code).toBe("BLOB_INTEGRITY_MISMATCH")
    }
  })

  it("rejects unsafe path-traversal entry names", () => {
    const zip = makeMinimalValidBundle()
    const files = unzipSync(zip)
    files["../escape.txt"] = new TextEncoder().encode("nope")

    try {
      verifyScopedOpportunityBundle(zipSync(files))
      expect.unreachable("should throw")
    } catch (e) {
      expect(e).toBeInstanceOf(OpportunityBundleError)
      expect((e as OpportunityBundleError).code).toBe("INVALID_BUNDLE")
    }
  })

  it("rejects a whole-workspace v1 manifest", () => {
    const v1Zip = zipSync({
      "manifest.json": new TextEncoder().encode(JSON.stringify({ formatVersion: 1, tier: "core" })),
    })
    try {
      verifyScopedOpportunityBundle(v1Zip)
      expect.unreachable("should throw")
    } catch (e) {
      expect(e).toBeInstanceOf(OpportunityBundleError)
      expect((e as OpportunityBundleError).code).toBe("INVALID_BUNDLE")
    }
  })
})

describe("readBlobBounded", () => {
  const meta = {
    logicalKind: "ARTIFACT_HTML_REVISION" as const,
    sourceEntityType: "ArtifactRevision",
    sourceEntityId: "rev-1",
  }

  it("aborts immediately before reading chunks when getStream reports size > maxBytes", async () => {
    let chunksPulled = 0
    let cancelled = false
    const storage: ArtifactStorage = {
      async put() {
        return { pathname: "" }
      },
      async get() {
        throw new Error("should use getStream")
      },
      async getStream() {
        return {
          size: 1024,
          stream: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                chunksPulled++
                controller.enqueue(new Uint8Array(512))
              },
              cancel() {
                cancelled = true
              },
            },
            { highWaterMark: 0 },
          ),
        }
      },
      async del() {},
    }

    await expect(readBlobBounded(storage, "artifacts/ws/a.html", 100, meta)).rejects.toMatchObject({
      code: "BLOB_OVERSIZED",
    })
    expect(chunksPulled).toBe(0)
    expect(cancelled).toBe(true)
  })

  it("aborts mid-stream when size is unknown (null) and streamed bytes exceed maxBytes", async () => {
    let pulls = 0
    let cancelled = false
    const storage: ArtifactStorage = {
      async put() {
        return { pathname: "" }
      },
      async get() {
        throw new Error("should use getStream")
      },
      async getStream() {
        return {
          size: null,
          stream: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulls++
                controller.enqueue(new Uint8Array(60))
              },
              cancel() {
                cancelled = true
              },
            },
            { highWaterMark: 0 },
          ),
        }
      },
      async del() {},
    }

    await expect(readBlobBounded(storage, "artifacts/ws/a.html", 100, meta)).rejects.toMatchObject({
      code: "BLOB_OVERSIZED",
    })
    expect(pulls).toBe(2)
    expect(cancelled).toBe(true)
  })

  it("classifies storage 403 / access-denied errors as BLOB_STORAGE_FORBIDDEN rather than missing", async () => {
    const storage: ArtifactStorage = {
      async put() {
        return { pathname: "" }
      },
      async get() {
        throw Object.assign(new Error("S3 get failed: access-denied (missing s3:GetObject)"), { code: "access-denied" })
      },
      async del() {},
    }

    await expect(readBlobBounded(storage, "artifacts/ws/a.html", 1024, meta)).rejects.toMatchObject({
      code: "BLOB_STORAGE_FORBIDDEN",
    })
  })
})
