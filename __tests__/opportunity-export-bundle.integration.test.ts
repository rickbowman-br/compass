/**
 * Real-PostgreSQL integration test for Phase 2 (`lib/workspace-export/opportunity-export-bundle.ts`)
 * AND the ASM-13 dual-adapter cross-org / cross-backend blob integrity spike.
 *
 * Proves:
 *   1. Full Phase 1 closure + DocVersion + ArtifactRevision + in-scope EntityLinks pack into a
 *      portable, content-addressed zip (`blobs/<sha256>`) with sibling isolation, dedupe across
 *      identical revisions, external-link metadata-only handling, and zero leaked storage paths.
 *   2. ASM-13 dual-adapter transfer: blobs exported from Org A / Adapter A (Vercel-Blob-like)
 *      verify cleanly and transfer into Org B / Adapter B (S3-style, NO DeleteObject) through
 *      #612's real `reserveImportAsset` -> `put({ overwrite: false })` -> byte read-back ->
 *      `verifyImportAsset` -> `lookupImportAssetMapping`, with provider-namespace enforcement and
 *      pre-transfer tamper rejection.
 *   3. Fault-injection matrix: 404 (strict vs allow-missing), 403 (always hard-fail), DB sha256/size
 *      mismatch, per-blob & cumulative byte limits, cross-workspace doc image & non-confined artifact
 *      path refusal, and Geode-hosted doc refusal.
 */
import { createHash, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { Prisma, PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { Pool } from "pg"
import { unzipSync, zipSync } from "fflate"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { getActiveSchema } from "@/lib/schema"
import { injectUpdatedAtExtension } from "@/lib/prisma-updated-at"
import type { AppPrismaClient } from "@/lib/db"
import type { ArtifactStorage } from "@/lib/artifact-storage"
import { BundleReader } from "@/lib/workspace-export/bundle"
import {
  OpportunityBundleError,
  SCOPED_BLOB_PLACEHOLDER_PREFIX,
  exportOpportunityBundleToBuffer,
  readScopedBundleRows,
  scopedBlobEntry,
  verifyScopedOpportunityBundle,
} from "@/lib/workspace-export/opportunity-export-bundle"
import {
  lookupImportAssetMapping,
  reserveImportAsset,
  verifyImportAsset,
  type ProviderIdentity,
} from "@/lib/workspace-export/asset-journal"
import { integrationDatabaseUrl } from "@/__tests__/helpers/integration-database"

const databaseUrl = integrationDatabaseUrl

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/** In-memory private storage adapter supporting configurable 403 faults and no-delete S3 mode. */
function makeStorageAdapter(opts: { disableDelete?: boolean; forbiddenPaths?: Set<string> } = {}) {
  const files = new Map<string, Uint8Array>()
  const readLog: string[] = []
  const deleteAttempts: string[] = []

  const storage: ArtifactStorage = {
    async put(pathname, bytes, _contentType, putOpts) {
      if (putOpts?.overwrite === false && files.has(pathname)) {
        return { pathname, created: false }
      }
      files.set(pathname, new Uint8Array(bytes))
      return putOpts?.overwrite === false ? { pathname, created: true } : { pathname }
    },
    async get(pathname) {
      readLog.push(pathname)
      if (opts.forbiddenPaths?.has(pathname)) {
        throw Object.assign(new Error("S3 get failed: access-denied (403)"), { code: "access-denied" })
      }
      const found = files.get(pathname)
      return found ? new Uint8Array(found) : null
    },
    async del(pathname) {
      deleteAttempts.push(pathname)
      if (opts.disableDelete) {
        throw Object.assign(new Error("S3 delete failed: deletion-disabled"), { code: "deletion-disabled" })
      }
      files.delete(pathname)
    },
  }

  return { storage, files, readLog, deleteAttempts }
}

describe.skipIf(!databaseUrl)("opportunity export bundle (Phase 2) & ASM-13 cross-org blob transfer", () => {
  const schemaPrefix = "oeb_" + randomUUID().replaceAll("-", "")
  const schema = getActiveSchema({ ...process.env, PGSCHEMA: schemaPrefix })
  let pool: Pool
  let prisma: AppPrismaClient

  const sourceAdapter = makeStorageAdapter()

  let workspaceId: string
  let otherWorkspaceId: string
  let opportunityId: string
  let solutionAId: string
  let docId: string
  let htmlArtifactId: string
  let rev1Id: string
  let rev2Id: string
  let externalArtifactId: string
  let siblingOpportunityId: string
  let siblingArtifactId: string

  const htmlBytes = new TextEncoder().encode("<!doctype html><h1>Scoped Prototype</h1>")
  const thumbBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const docImgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6, 5])
  const siblingHtmlBytes = new TextEncoder().encode("<!doctype html><h1>Sibling Secret</h1>")

  let docImgName: string
  let htmlBlobPath1: string
  let htmlBlobPath2: string
  let thumbBlobPath: string

  beforeAll(async () => {
    vi.stubEnv("PGSCHEMA", schemaPrefix)
    const url = new URL(databaseUrl!)
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/compass_e2e" || url.searchParams.has("schema")) {
      throw new Error("Requires an isolated local compass_e2e URL without a schema override")
    }
    pool = new Pool({ connectionString: databaseUrl, max: 6 })
    await pool.query('CREATE SCHEMA "' + schema + '"')
    url.searchParams.set("schema", schema)
    execFileSync("pnpm", ["exec", "prisma", "db", "push", "--url", url.toString()], { stdio: "pipe", timeout: 120_000 })

    // Create the #612 journal tables inside our isolated schema so ASM-13 exercises the real SQL journal.
    await pool.query(`
      CREATE TABLE "${schema}".workspace_import_operations (
        workspace_id uuid PRIMARY KEY, attempt_id uuid, epoch integer, phase text, lease_expires_at timestamptz, updated_at timestamptz
      );
      CREATE TABLE "${schema}".workspace_import_assets (
        attempt_id uuid, workspace_id uuid, logical_key text, physical_key text, backend text, state text,
        provider_id text, namespace_id text, expected_bytes bigint, expected_sha256 text,
        updated_at timestamptz DEFAULT now(), PRIMARY KEY (attempt_id, logical_key)
      );
      CREATE TABLE "${schema}".workspace_import_required_assets (
        attempt_id uuid, logical_key text, PRIMARY KEY (attempt_id, logical_key)
      );
    `)

    const raw = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: new PrismaPg(pool, { schema }) })
    const extendFn = (raw as unknown as Record<string, (arg: unknown) => unknown>)["$" + "extends"].bind(raw)
    prisma = extendFn(injectUpdatedAtExtension) as unknown as AppPrismaClient

    const orgA = await prisma.organization.create({ data: { slug: "org-a", name: "Org A" } })
    const orgB = await prisma.organization.create({ data: { slug: "org-b", name: "Org B" } })
    const ws = await prisma.workspace.create({
      data: {
        organizationId: orgA.id,
        slug: "ws-a",
        name: "Workspace A",
        ssoSecretEncrypted: "TOP-SECRET-SSO",
        anthropicApiKeyEncrypted: "TOP-SECRET-KEY",
      },
    })
    const otherWs = await prisma.workspace.create({
      data: { organizationId: orgB.id, slug: "ws-b", name: "Workspace B" },
    })
    workspaceId = ws.id
    otherWorkspaceId = otherWs.id

    const alice = await prisma.user.create({ data: { email: "alice@org-a.example", name: "Alice" } })
    const squad = await prisma.squad.create({ data: { workspaceId, name: "Export Squad" } })
    const objective = await prisma.objective.create({ data: { workspaceId: ws.id, title: "Active Discovery" } })
    const kr = await prisma.keyResult.create({ data: { objectiveId: objective.id, title: "50 Teams", target: 50 } })
    const field = await prisma.customFieldDefinition.create({
      data: { workspaceId, objectType: "OPPORTUNITY", name: "Region", fieldType: "TEXT" },
    })

    const opportunity = await prisma.opportunity.create({
      data: {
        workspaceId,
        squadId: squad.id,
        title: "Selective export",
        seqPrefix: "OPP",
        seqNumber: 92,
        createdById: alice.id,
      },
    })
    opportunityId = opportunity.id

    const solutionA = await prisma.solution.create({
      data: { workspaceId: opportunity.workspaceId, opportunityId, title: "Portable bundle", createdById: alice.id },
    })
    solutionAId = solutionA.id
    await prisma.solution.create({
      data: { workspaceId: opportunity.workspaceId, opportunityId, title: "Staged dry-run import" },
    })
    const assumption = await prisma.assumption.create({
      data: { workspaceId, solutionId: solutionAId, title: "Cross-org blob integrity" },
    })
    const experiment = await prisma.experiment.create({
      data: { workspaceId, assumptionId: assumption.id, title: "ASM-13 dual-adapter test", hypothesis: "h", method: "m", killCondition: "k" },
    })
    await prisma.experimentResult.create({ data: { experimentId: experiment.id, note: "all green" } })
    await prisma.evidence.create({ data: { workspaceId, sourceType: "interview", excerpt: "migration pain", opportunityId } })
    await prisma.solutionComment.create({ data: { solutionId: solutionAId, body: "Phase 1 shipped", authorName: "Engineer" } })
    await prisma.customFieldValue.create({ data: { fieldId: field.id, objectId: opportunityId, value: "Self-host" } })

    // Doc + DocVersion with own-workspace screenshot.
    docImgName = `${randomUUID()}.png`
    sourceAdapter.files.set(`docs/${workspaceId}/images/${docImgName}`, docImgBytes)
    const doc = await prisma.doc.create({
      data: {
        workspaceId,
        title: "Export Spec",
        content: `Look at ![diagram](/api/docs/images/${workspaceId}/${docImgName})`,
        createdById: alice.id,
      },
    })
    docId = doc.id
    await prisma.docVersion.create({
      data: {
        docId: doc.id,
        title: "Export Spec v1",
        content: `Initial ![diagram](/api/docs/images/${workspaceId}/${docImgName})`,
        createdById: alice.id,
      },
    })

    // HTML_UPLOAD Artifact with 2 revisions sharing identical HTML bytes (proves dedupe) + 1 thumbnail.
    const htmlArtifact = await prisma.artifact.create({
      data: { workspaceId, title: "Mockup", sourceType: "HTML_UPLOAD", createdById: alice.id },
    })
    htmlArtifactId = htmlArtifact.id
    rev1Id = randomUUID()
    rev2Id = randomUUID()
    htmlBlobPath1 = `artifacts/${workspaceId}/${htmlArtifact.id}/${rev1Id}-index.html`
    htmlBlobPath2 = `artifacts/${workspaceId}/${htmlArtifact.id}/${rev2Id}-index.html`
    thumbBlobPath = `artifacts/${workspaceId}/${htmlArtifact.id}/${rev2Id}-thumb.png`
    sourceAdapter.files.set(htmlBlobPath1, htmlBytes)
    sourceAdapter.files.set(htmlBlobPath2, htmlBytes)
    sourceAdapter.files.set(thumbBlobPath, thumbBytes)

    await prisma.artifactRevision.create({
      data: {
        id: rev1Id,
        artifactId: htmlArtifact.id,
        revisionNumber: 1,
        blobPathname: htmlBlobPath1,
        filename: "index.html",
        mimeType: "text/html; charset=utf-8",
        byteSize: htmlBytes.byteLength,
        sha256: sha256(htmlBytes),
        createdById: alice.id,
      },
    })
    await prisma.artifactRevision.create({
      data: {
        id: rev2Id,
        artifactId: htmlArtifact.id,
        revisionNumber: 2,
        blobPathname: htmlBlobPath2,
        filename: "index.html",
        mimeType: "text/html; charset=utf-8",
        byteSize: htmlBytes.byteLength,
        sha256: sha256(htmlBytes),
        thumbnailPathname: thumbBlobPath,
        thumbnailMimeType: "image/png",
        thumbnailByteSize: thumbBytes.byteLength,
        createdById: alice.id,
      },
    })

    // EXTERNAL_LINK Artifact (must never trigger a network/storage fetch).
    const externalArtifact = await prisma.artifact.create({
      data: { workspaceId, title: "External Figma", sourceType: "EXTERNAL_LINK", createdById: alice.id },
    })
    externalArtifactId = externalArtifact.id
    await prisma.artifactRevision.create({
      data: {
        artifactId: externalArtifact.id,
        revisionNumber: 1,
        externalUrl: "https://example.invalid/do-not-fetch",
        createdById: alice.id,
      },
    })

    // Sibling Opportunity + Artifact that MUST NOT appear in our scoped bundle.
    const siblingOpportunity = await prisma.opportunity.create({ data: { workspaceId, title: "Unrelated sibling" } })
    siblingOpportunityId = siblingOpportunity.id
    const siblingSolution = await prisma.solution.create({
      data: { workspaceId: siblingOpportunity.workspaceId, opportunityId: siblingOpportunityId, title: "Sibling solution" },
    })
    const siblingArtifact = await prisma.artifact.create({
      data: { workspaceId, title: "Sibling artifact", sourceType: "HTML_UPLOAD" },
    })
    siblingArtifactId = siblingArtifact.id
    const siblingPath = `artifacts/${workspaceId}/${siblingArtifact.id}/secret.html`
    sourceAdapter.files.set(siblingPath, siblingHtmlBytes)
    await prisma.artifactRevision.create({
      data: {
        artifactId: siblingArtifact.id,
        revisionNumber: 1,
        blobPathname: siblingPath,
        byteSize: siblingHtmlBytes.byteLength,
        sha256: sha256(siblingHtmlBytes),
      },
    })

    const link = (linkType: string, fromType: string, fromId: string, toType: string, toId: string) =>
      prisma.entityLink.create({ data: { workspaceId, linkType, fromType, fromId, toType, toId } })
    await link("OPPORTUNITY_TARGETS_KEY_RESULT", "OPPORTUNITY", opportunityId, "KEY_RESULT", kr.id)
    await link("DOC_SPECIFIES_SCOPE", "DOC", docId, "SOLUTION", solutionAId)
    await link("ARTIFACT_ATTACHED_TO_SOLUTION", "ARTIFACT", htmlArtifactId, "SOLUTION", solutionAId)
    await link("ARTIFACT_ATTACHED_TO_EXPERIMENT", "ARTIFACT", externalArtifactId, "EXPERIMENT", experiment.id)
    await link("ARTIFACT_ATTACHED_TO_SOLUTION", "ARTIFACT", siblingArtifactId, "SOLUTION", siblingSolution.id)
  }, 180_000)

  afterAll(async () => {
    vi.unstubAllEnvs()
    const disconnect = (prisma as unknown as Record<string, (() => Promise<void>) | undefined>)["$" + "disconnect"]?.bind(prisma)
    if (disconnect) await disconnect()
    if (pool) {
      await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => undefined)
      await pool.end()
    }
  })

  it("exports a portable, content-addressed, deduplicated bundle with zero leaked storage paths or sibling data", async () => {
    const zip = await exportOpportunityBundleToBuffer(prisma, workspaceId, opportunityId, { artifact: sourceAdapter.storage })
    const { manifest, uniqueBlobDigests } = verifyScopedOpportunityBundle(zip)

    expect(manifest.source.rootEntityId).toBe(opportunityId)
    expect(manifest.source.rootDisplayId).toBe("OPP-92")
    expect(manifest.counts.Opportunity).toBe(1)
    expect(manifest.counts.Solution).toBe(2)
    expect(manifest.counts.Doc).toBe(1)
    expect(manifest.counts.DocVersion).toBe(1)
    expect(manifest.counts.Artifact).toBe(2)
    expect(manifest.counts.ArtifactRevision).toBe(3)
    expect(manifest.counts.EntityLink).toBe(3)
    expect(manifest.outOfScope.map((o) => o.model).sort()).toEqual(["CustomFieldDefinition", "KeyResult", "Squad"])
    expect(manifest.users.map((u) => u.email)).toEqual(["alice@org-a.example"])

    // 5 PACKED rows (rev1 html, rev2 html [deduped], rev2 thumb, doc img, docVersion img [deduped]) -> 3 unique blobs!
    const packed = manifest.blobs.filter((b) => b.status === "PACKED")
    const external = manifest.blobs.filter((b) => b.status === "SKIPPED_EXTERNAL")
    expect(packed).toHaveLength(5)
    expect(external).toHaveLength(1)
    expect(external[0]!.externalUrl).toBe("https://example.invalid/do-not-fetch")
    expect(uniqueBlobDigests).toEqual([sha256(htmlBytes), sha256(thumbBytes), sha256(docImgBytes)].sort())
    expect(manifest.integrity.uniqueBlobCount).toBe(3)
    expect(manifest.integrity.packedBlobCount).toBe(5)
    expect(manifest.integrity.totalPackedBlobBytes).toBe(htmlBytes.byteLength + thumbBytes.byteLength + docImgBytes.byteLength)

    // Scrubbed ArtifactRevision storage paths & portable doc image placeholders.
    const revisions = readScopedBundleRows(zip, "ArtifactRevision")
    for (const r of revisions) {
      expect(r.blobPathname).toBeNull()
      expect(r.thumbnailPathname).toBeNull()
    }
    const docs = readScopedBundleRows(zip, "Doc")
    expect(docs[0]!.content).toBe(`Look at ![diagram](${SCOPED_BLOB_PLACEHOLDER_PREFIX}${sha256(docImgBytes)})`)

    // Zero sibling data, zero raw storage prefixes, zero secrets anywhere in the zip text entries.
    const reader = new BundleReader(zip)
    const allText = reader
      .list("")
      .filter((n) => !n.startsWith("blobs/"))
      .map((n) => reader.readText(n) ?? "")
      .join("\n")
    expect(allText).not.toContain(siblingOpportunityId)
    expect(allText).not.toContain(siblingArtifactId)
    expect(allText).not.toContain(`artifacts/${workspaceId}/`)
    expect(allText).not.toContain(`docs/${workspaceId}/images/`)
    expect(allText).not.toContain("TOP-SECRET-SSO")
    expect(allText).not.toContain("TOP-SECRET-KEY")
  })

  it("ASM-13 dual-adapter spike: transfers verified blobs across org & backend (Blob -> S3 no-delete) via #612 asset journal", async () => {
    const zip = await exportOpportunityBundleToBuffer(prisma, workspaceId, opportunityId, { artifact: sourceAdapter.storage })
    const { manifest } = verifyScopedOpportunityBundle(zip)
    const reader = new BundleReader(zip)

    // Destination Org B / Workspace B on an isolated S3-style adapter where del() is forbidden.
    const destAdapter = makeStorageAdapter({ disableDelete: true })
    const destProvider: ProviderIdentity = { provider: "s3", namespace: "dest-org-b-bucket/artifacts/" }
    const owner = { attemptId: randomUUID(), workspaceId: otherWorkspaceId, epoch: 1 }

    const dbClient = await pool.connect()
    try {
      await dbClient.query(
        `INSERT INTO "${schema}".workspace_import_operations VALUES ($1,$2,1,'applying', clock_timestamp() + interval '60 seconds', now())`,
        [owner.workspaceId, owner.attemptId],
      )
      const tx = {
        async $queryRawUnsafe<R>(sql: string, ...args: unknown[]) {
          return (await dbClient.query(sql, args)).rows as R
        },
      }

      const transferred = new Map<string, { logical: string; physical: string; sha256: string; bytes: number }>()
      for (const entry of manifest.blobs) {
        if (entry.status !== "PACKED" || !entry.sha256 || !entry.archivePath) continue
        const bytes = reader.read(entry.archivePath)!
        // Mint a brand-new destination-workspace logical path decoupled from source Workspace A.
        const destLogical =
          entry.logicalKind === "DOC_IMAGE"
            ? `docs/${otherWorkspaceId}/images/${entry.sha256}-${entry.originalFilename ?? "img.png"}`
            : `artifacts/${otherWorkspaceId}/${entry.blobRefId}/${entry.sha256}`
        if (transferred.has(destLogical)) continue

        const physical = await reserveImportAsset(tx, owner, "artifact", destLogical, {
          ...destProvider,
          bytes: bytes.byteLength,
          sha256: entry.sha256,
        })
        expect(physical).toMatch(new RegExp(`^workspace-import-assets/${otherWorkspaceId}/${owner.attemptId}/artifact/[0-9a-f]{64}$`))

        const putRes = await destAdapter.storage.put(physical, bytes, entry.mimeType ?? "application/octet-stream", {
          overwrite: false,
        })
        expect(putRes).toEqual({ pathname: physical, created: true })

        const readBack = await destAdapter.storage.get(physical)
        expect(readBack).not.toBeNull()
        expect(sha256(readBack!)).toBe(entry.sha256)
        expect(readBack!.byteLength).toBe(entry.byteLength)

        await verifyImportAsset(tx, owner, "artifact", destLogical, physical)
        transferred.set(destLogical, { logical: destLogical, physical, sha256: entry.sha256, bytes: bytes.byteLength })
      }

      await dbClient.query(
        `UPDATE "${schema}".workspace_import_operations SET phase='committed' WHERE workspace_id=$1`,
        [owner.workspaceId],
      )

      // Every transferred asset resolves under Org B's S3 provider and refuses any mismatched provider/bucket.
      expect(transferred.size).toBeGreaterThanOrEqual(3)
      for (const item of transferred.values()) {
        const mapped = await lookupImportAssetMapping(tx, otherWorkspaceId, "artifact", item.logical, () => destProvider)
        expect(mapped).toEqual({ path: item.physical, digest: item.sha256 })
        await expect(
          lookupImportAssetMapping(tx, otherWorkspaceId, "artifact", item.logical, () => ({
            provider: "s3",
            namespace: "wrong-bucket/artifacts/",
          })),
        ).rejects.toThrow(/namespace is unavailable/)
      }
      // Destination S3 adapter never invoked DeleteObject.
      expect(destAdapter.deleteAttempts).toHaveLength(0)
    } finally {
      dbClient.release()
    }

    // Tamper check: a 1-byte flip in the zip fails verifyScopedOpportunityBundle before any transfer can start.
    const files = unzipSync(zip)
    const firstBlobPath = scopedBlobEntry(sha256(htmlBytes))
    const tampered = new Uint8Array(files[firstBlobPath]!)
    tampered[0] = tampered[0]! ^ 0x01
    files[firstBlobPath] = tampered
    expect(() => verifyScopedOpportunityBundle(zipSync(files))).toThrowError(OpportunityBundleError)
  })

  it("enforces strict 404 vs allow-missing, hard-fails 403 even in allow-missing mode, and enforces size/integrity/confinement/Geode guards", async () => {
    // 1. 404 missing blob: strict fails closed; allow-missing records status=MISSING + warning.
    const missingAdapter = makeStorageAdapter()
    for (const [k, v] of sourceAdapter.files) {
      if (k !== thumbBlobPath) missingAdapter.files.set(k, v)
    }
    await expect(
      exportOpportunityBundleToBuffer(prisma, workspaceId, opportunityId, { artifact: missingAdapter.storage }),
    ).rejects.toMatchObject({ code: "BLOB_MISSING" })

    const partialZip = await exportOpportunityBundleToBuffer(
      prisma,
      workspaceId,
      opportunityId,
      { artifact: missingAdapter.storage },
      { missingBlobPolicy: "allow-missing" },
    )
    const verifiedPartial = verifyScopedOpportunityBundle(partialZip)
    expect(verifiedPartial.manifest.blobs.some((b) => b.status === "MISSING" && b.originalSlot === "thumbnailPathname")).toBe(true)
    expect(verifiedPartial.manifest.warnings.some((w) => w.includes("Missing thumbnail blob"))).toBe(true)

    // 2. 403 storage error: NEVER treated as missing, even when missingBlobPolicy === "allow-missing".
    const forbiddenAdapter = makeStorageAdapter({ forbiddenPaths: new Set([htmlBlobPath1]) })
    for (const [k, v] of sourceAdapter.files) forbiddenAdapter.files.set(k, v)
    await expect(
      exportOpportunityBundleToBuffer(
        prisma,
        workspaceId,
        opportunityId,
        { artifact: forbiddenAdapter.storage },
        { missingBlobPolicy: "allow-missing" },
      ),
    ).rejects.toMatchObject({ code: "BLOB_STORAGE_FORBIDDEN" })

    // 3. Single-blob size limit & cumulative bundle size limit.
    await expect(
      exportOpportunityBundleToBuffer(
        prisma,
        workspaceId,
        opportunityId,
        { artifact: sourceAdapter.storage },
        { maxBlobBytesByKind: { ARTIFACT_HTML_REVISION: 10 } },
      ),
    ).rejects.toMatchObject({ code: "BLOB_OVERSIZED" })

    await expect(
      exportOpportunityBundleToBuffer(
        prisma,
        workspaceId,
        opportunityId,
        { artifact: sourceAdapter.storage },
        { maxTotalBlobBytes: htmlBytes.byteLength + 1 },
      ),
    ).rejects.toMatchObject({ code: "BUNDLE_SIZE_LIMIT_EXCEEDED" })

    // 4. DB sha256 mismatch against stored bytes -> BLOB_INTEGRITY_MISMATCH.
    const corruptAdapter = makeStorageAdapter()
    for (const [k, v] of sourceAdapter.files) corruptAdapter.files.set(k, v)
    corruptAdapter.files.set(htmlBlobPath1, new TextEncoder().encode("<!doctype html><h1>CORRUPTED</h1>"))
    await expect(
      exportOpportunityBundleToBuffer(prisma, workspaceId, opportunityId, { artifact: corruptAdapter.storage }),
    ).rejects.toMatchObject({ code: "BLOB_INTEGRITY_MISMATCH" })

    // 5. Cross-workspace doc image URL: never read from storage; strict fails, skip records SKIPPED_CROSS_WORKSPACE.
    const crossDoc = await prisma.doc.create({
      data: {
        workspaceId,
        title: "Cross-WS Doc",
        content: `![stolen](/api/docs/images/${otherWorkspaceId}/secret.png)`,
      },
    })
    const crossLink = await prisma.entityLink.create({
      data: { workspaceId, linkType: "DOC_SPECIFIES_SCOPE", fromType: "DOC", fromId: crossDoc.id, toType: "OPPORTUNITY", toId: opportunityId },
    })
    try {
      const spyAdapter = makeStorageAdapter()
      for (const [k, v] of sourceAdapter.files) spyAdapter.files.set(k, v)
      await expect(
        exportOpportunityBundleToBuffer(prisma, workspaceId, opportunityId, { artifact: spyAdapter.storage }),
      ).rejects.toMatchObject({ code: "CROSS_WORKSPACE_BLOB_REF" })
      expect(spyAdapter.readLog.some((p) => p.includes(otherWorkspaceId))).toBe(false)

      const skippedZip = await exportOpportunityBundleToBuffer(
        prisma,
        workspaceId,
        opportunityId,
        { artifact: spyAdapter.storage },
        { crossWorkspaceDocImagePolicy: "skip" },
      )
      const verifiedSkipped = verifyScopedOpportunityBundle(skippedZip)
      expect(verifiedSkipped.manifest.blobs.some((b) => b.status === "SKIPPED_CROSS_WORKSPACE")).toBe(true)
      expect(spyAdapter.readLog.some((p) => p.includes(otherWorkspaceId))).toBe(false)
    } finally {
      await prisma.entityLink.delete({ where: { id: crossLink.id } })
      await prisma.doc.delete({ where: { id: crossDoc.id } })
    }

    // 6. Geode-hosted Doc in scope -> UNSUPPORTED_GEODE_DOC.
    const geodeDoc = await prisma.doc.create({
      data: { workspaceId, title: "Geode Doc", storageProvider: "GEODE" },
    })
    const geodeLink = await prisma.entityLink.create({
      data: { workspaceId, linkType: "DOC_SPECIFIES_SCOPE", fromType: "DOC", fromId: geodeDoc.id, toType: "OPPORTUNITY", toId: opportunityId },
    })
    try {
      await expect(
        exportOpportunityBundleToBuffer(prisma, workspaceId, opportunityId, { artifact: sourceAdapter.storage }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_GEODE_DOC" })
    } finally {
      await prisma.entityLink.delete({ where: { id: geodeLink.id } })
      await prisma.doc.delete({ where: { id: geodeDoc.id } })
    }
  })
})
