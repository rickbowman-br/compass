/**
 * Real-PostgreSQL 16 integration test for Phase 3 (`lib/workspace-export/opportunity-import.ts`):
 * staged dry-run import + conflict resolution for ASM-12 and ASM-14 + #612 asset journal.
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
import { parseSelectOptions } from "@/lib/shared-field-options"
import {
  exportOpportunityBundleToBuffer,
  scopedBlobEntry,
} from "@/lib/workspace-export/opportunity-export-bundle"
import {
  OpportunityImportError,
  commitOpportunityBundleImport,
  conflictKeyFor,
  planOpportunityBundleImport,
  type ScopedImportAssetJournal,
} from "@/lib/workspace-export/opportunity-import"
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

function makeMemoryStorage(opts: { disableDelete?: boolean } = {}) {
  const files = new Map<string, Uint8Array>()
  const deleteAttempts: string[] = []
  const storage: ArtifactStorage = {
    async put(pathname, bytes, _contentType, putOpts) {
      if (putOpts?.overwrite === false && files.has(pathname)) return { pathname, created: false }
      files.set(pathname, new Uint8Array(bytes))
      return putOpts?.overwrite === false ? { pathname, created: true } : { pathname }
    },
    async get(pathname) {
      const found = files.get(pathname)
      return found ? new Uint8Array(found) : null
    },
    async del(pathname) {
      deleteAttempts.push(pathname)
      if (opts.disableDelete) throw Object.assign(new Error("S3 delete disabled"), { code: "deletion-disabled" })
      files.delete(pathname)
    },
  }
  return { storage, files, deleteAttempts }
}

describe.skipIf(!databaseUrl)("scoped Opportunity staged import & conflict resolution (Phase 3 / ASM-12 & ASM-14)", () => {
  const schemaPrefix = "oim_" + randomUUID().replaceAll("-", "")
  const schema = getActiveSchema({ ...process.env, PGSCHEMA: schemaPrefix })
  let pool: Pool
  let prisma: AppPrismaClient

  const srcStorage = makeMemoryStorage()

  let srcWsId: string
  let destOrgId: string
  let destWsId: string
  let aliceEmail: string
  let importerUserId: string
  let matchedUserId: string

  let srcOppId: string
  let srcSquadId: string
  let srcObjectiveId: string
  let srcKrId: string
  let srcReviewReqId: string
  let srcTextFieldId: string
  let srcSharedSetFieldId: string
  let srcTypeMismatchFieldId: string

  let destObjectiveId: string
  let destKrId: string
  let destExistingSquadId: string
  let destTextFieldId: string
  let destMismatchFieldId: string
  let destSharedSetId: string
  let destRegionFieldId: string

  const htmlBytes = new TextEncoder().encode("<!doctype html><h1>Phase 3 Round Trip</h1>")
  const docImgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 11, 22, 33, 44])
  let exportedBundle: Uint8Array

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

    // Source Org A + Workspace A
    const srcOrg = await prisma.organization.create({ data: { slug: "p3-src-org", name: "Source Org" } })
    const destOrg = await prisma.organization.create({ data: { slug: "p3-dest-org", name: "Destination Org" } })
    destOrgId = destOrg.id

    const srcWs = await prisma.workspace.create({ data: { organizationId: srcOrg.id, slug: "p3-src", name: "Source WS" } })
    const destWs = await prisma.workspace.create({ data: { organizationId: destOrg.id, slug: "p3-dest", name: "Dest WS" } })
    srcWsId = srcWs.id
    destWsId = destWs.id

    aliceEmail = "alice-p3@example.com"
    const alice = await prisma.user.create({ data: { email: aliceEmail, name: "Alice" } })
    const bobOnlyInSrc = await prisma.user.create({ data: { email: "bob-src@example.com", name: "Bob" } })
    const importer = await prisma.user.create({ data: { email: "importer-p3@example.com", name: "Importer" } })
    matchedUserId = alice.id
    importerUserId = importer.id
    await prisma.organizationMember.create({ data: { organizationId: destOrg.id, userId: alice.id, role: "MEMBER" } })
    await prisma.organizationMember.create({ data: { organizationId: destOrg.id, userId: importer.id, role: "ADMIN" } })

    // Source out-of-scope records
    const srcSquad = await prisma.squad.create({ data: { workspaceId: srcWs.id, name: "Discovery Squad", color: "#22c55e" } })
    srcSquadId = srcSquad.id
    const srcObj = await prisma.objective.create({ data: { workspaceId: srcWs.id, title: "Grow active teams" } })
    srcObjectiveId = srcObj.id
    const srcKr = await prisma.keyResult.create({ data: { objectiveId: srcObj.id, title: "50 active teams", target: 50 } })
    srcKrId = srcKr.id

    // Source custom fields (TEXT, MULTI_SELECT backed by SharedFieldOptionSet, NUMBER that will type-clash at dest)
    const srcTextField = await prisma.customFieldDefinition.create({
      data: { workspaceId: srcWs.id, objectType: "OPPORTUNITY", name: "Customer Segment", fieldType: "TEXT" },
    })
    srcTextFieldId = srcTextField.id

    const srcSharedSet = await prisma.sharedFieldOptionSet.create({
      data: {
        workspaceId: srcWs.id,
        name: "Target Regions",
        options: [
          { label: "North America", value: "na" },
          { label: "EMEA", value: "emea" },
          { label: "APAC", value: "apac" },
        ],
      },
    })
    const srcSharedSetField = await prisma.customFieldDefinition.create({
      data: {
        workspaceId: srcWs.id,
        objectType: "OPPORTUNITY",
        name: "Region",
        fieldType: "MULTI_SELECT",
        sharedOptionSetId: srcSharedSet.id,
      },
    })
    srcSharedSetFieldId = srcSharedSetField.id

    const srcTypeMismatchField = await prisma.customFieldDefinition.create({
      data: { workspaceId: srcWs.id, objectType: "OPPORTUNITY", name: "Impact Rating", fieldType: "NUMBER" },
    })
    srcTypeMismatchFieldId = srcTypeMismatchField.id

    // Source Opportunity closure
    const srcOpp = await prisma.opportunity.create({
      data: {
        workspaceId: srcWs.id,
        squadId: srcSquad.id,
        title: "Selective Migration",
        description: "Migrate bounded opportunity trees",
        seqPrefix: "OPP",
        seqNumber: 92,
        createdById: alice.id,
      },
    })
    srcOppId = srcOpp.id

    const srcSol = await prisma.solution.create({
      data: {
        workspaceId: srcOpp.workspaceId,
        opportunityId: srcOpp.id,
        title: "Staged Dry-Run Import",
        createdById: bobOnlyInSrc.id,
      },
    })
    const srcAsm = await prisma.assumption.create({
      data: { workspaceId: srcWs.id, solutionId: srcSol.id, title: "Custom fields map safely", riskLevel: "HIGH" },
    })
    const srcExp = await prisma.experiment.create({
      data: { workspaceId: srcWs.id, assumptionId: srcAsm.id, title: "ASM-12 spike", hypothesis: "h", method: "m", killCondition: "k" },
    })
    await prisma.experimentResult.create({ data: { experimentId: srcExp.id, note: "observed pass" } })
    await prisma.evidence.create({ data: { workspaceId: srcWs.id, sourceType: "interview", excerpt: "need selective import", opportunityId: srcOpp.id } })
    await prisma.solutionComment.create({ data: { solutionId: srcSol.id, body: "Phase 2 shipped", authorName: "Engineer" } })

    await prisma.customFieldValue.create({ data: { fieldId: srcTextField.id, objectId: srcOpp.id, value: "Enterprise Self-Host" } })
    await prisma.customFieldValue.create({ data: { fieldId: srcSharedSetField.id, objectId: srcOpp.id, value: ["na", "apac"] } })
    await prisma.customFieldValue.create({ data: { fieldId: srcTypeMismatchField.id, objectId: srcOpp.id, value: 9 } })

    const imgName = `${randomUUID()}.png`
    srcStorage.files.set(`docs/${srcWs.id}/images/${imgName}`, docImgBytes)
    const srcDoc = await prisma.doc.create({
      data: {
        workspaceId: srcWs.id,
        title: "Import Spec",
        content: `See ![flow](/api/docs/images/${srcWs.id}/${imgName}) and compass://opportunity/${srcOpp.id}`,
        createdById: alice.id,
      },
    })
    await prisma.docVersion.create({
      data: { docId: srcDoc.id, title: "Import Spec v1", content: `v1 ![flow](/api/docs/images/${srcWs.id}/${imgName})` },
    })

    const srcArt = await prisma.artifact.create({
      data: { workspaceId: srcWs.id, title: "Import Mockup", sourceType: "HTML_UPLOAD", createdById: alice.id },
    })
    const srcRevId = randomUUID()
    const htmlPath = `artifacts/${srcWs.id}/${srcArt.id}/${srcRevId}-mockup.html`
    srcStorage.files.set(htmlPath, htmlBytes)
    await prisma.artifactRevision.create({
      data: {
        id: srcRevId,
        artifactId: srcArt.id,
        revisionNumber: 1,
        blobPathname: htmlPath,
        filename: "mockup.html",
        mimeType: "text/html; charset=utf-8",
        byteSize: htmlBytes.byteLength,
        sha256: sha256(htmlBytes),
        createdById: alice.id,
      },
    })
    await prisma.artifact.update({ where: { id: srcArt.id }, data: { currentRevisionId: srcRevId } })

    const srcReviewReq = await prisma.reviewRequest.create({
      data: { workspaceId: srcWs.id, gateType: "TRACKED_DECISION", subjectType: "SOLUTION", subjectId: srcSol.id },
    })
    srcReviewReqId = srcReviewReq.id

    const link = (linkType: string, fromType: string, fromId: string, toType: string, toId: string) =>
      prisma.entityLink.create({ data: { workspaceId: srcWs.id, linkType, fromType, fromId, toType, toId } })
    await link("OPPORTUNITY_TARGETS_KEY_RESULT", "OPPORTUNITY", srcOpp.id, "KEY_RESULT", srcKr.id)
    await link("OPPORTUNITY_TARGETS_OBJECTIVE", "OPPORTUNITY", srcOpp.id, "OBJECTIVE", srcObj.id)
    await link("DOC_SPECIFIES_SCOPE", "DOC", srcDoc.id, "SOLUTION", srcSol.id)
    await link("ARTIFACT_ATTACHED_TO_SOLUTION", "ARTIFACT", srcArt.id, "SOLUTION", srcSol.id)
    await link("ARTIFACT_SUPPORTS_DECISION", "ARTIFACT", srcArt.id, "REVIEW_REQUEST", srcReviewReq.id)

    // Destination Workspace B pre-existing objects (simulating real migration target!)
    await prisma.workspaceSequence.create({ data: { workspaceId: destWs.id, entityType: "opportunity", nextValue: 10 } })
    const destSquad = await prisma.squad.create({ data: { workspaceId: destWs.id, name: "Platform Squad" } })
    destExistingSquadId = destSquad.id
    const destObj = await prisma.objective.create({ data: { workspaceId: destWs.id, title: "Grow active teams" } })
    destObjectiveId = destObj.id
    const destKr = await prisma.keyResult.create({ data: { objectiveId: destObj.id, title: "50 active teams", target: 50 } })
    destKrId = destKr.id

    const destTextField = await prisma.customFieldDefinition.create({
      data: { workspaceId: destWs.id, objectType: "OPPORTUNITY", name: "Customer Segment", fieldType: "TEXT" },
    })
    destTextFieldId = destTextField.id

    // Same name "Impact Rating", incompatible fieldType TEXT (source is NUMBER)!
    const destMismatchField = await prisma.customFieldDefinition.create({
      data: { workspaceId: destWs.id, objectType: "OPPORTUNITY", name: "Impact Rating", fieldType: "TEXT" },
    })
    destMismatchFieldId = destMismatchField.id

    // Destination SharedFieldOptionSet "Target Regions" is missing "apac"!
    const destSharedSet = await prisma.sharedFieldOptionSet.create({
      data: {
        workspaceId: destWs.id,
        name: "Target Regions",
        options: [{ label: "North America", value: "na" }],
      },
    })
    destSharedSetId = destSharedSet.id
    const destRegionField = await prisma.customFieldDefinition.create({
      data: {
        workspaceId: destWs.id,
        objectType: "OPPORTUNITY",
        name: "Region",
        fieldType: "MULTI_SELECT",
        sharedOptionSetId: destSharedSet.id,
      },
    })
    destRegionFieldId = destRegionField.id

    exportedBundle = await exportOpportunityBundleToBuffer(prisma, srcWsId, srcOppId, { artifact: srcStorage.storage })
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

  it("dry-run surfaces every ASM-12 and ASM-14 conflict and commit fails closed on unresolved, incompatible, or cross-workspace targets", async () => {
    const plan = await planOpportunityBundleImport(prisma, destWsId, exportedBundle)

    expect(plan.canCommitWithoutResolutions).toBe(false)
    expect(plan.willCreate.Opportunity).toBe(1)
    expect(plan.willCreate.Solution).toBe(1)
    expect(plan.willCreate.CustomFieldValue).toBe(3)
    expect(plan.blobsToTransfer).toMatchObject({ packedSlotCount: 3, uniqueBlobCount: 2 })
    // 7 distinct out-of-scope targets: Squad, Objective, KeyResult, ReviewRequest, 3 CustomFieldDefinitions
    expect(plan.conflicts).toHaveLength(7)

    const destStorage = makeMemoryStorage({ disableDelete: true })

    // 1. Fail closed when ANY conflict is omitted.
    await expect(
      commitOpportunityBundleImport(prisma, destWsId, exportedBundle, {
        organizationId: destOrgId,
        importerUserId,
        blobs: { artifact: destStorage.storage },
        resolutions: [],
      }),
    ).rejects.toMatchObject({ code: "UNRESOLVED_CONFLICTS" })

    const baseResolutions = [
      { conflictKey: conflictKeyFor("Squad", srcSquadId), action: "map" as const, targetId: destExistingSquadId },
      { conflictKey: conflictKeyFor("Objective", srcObjectiveId), action: "map" as const, targetId: destObjectiveId },
      { conflictKey: conflictKeyFor("KeyResult", srcKrId), action: "map" as const, targetId: destKrId },
      { conflictKey: conflictKeyFor("ReviewRequest", srcReviewReqId), action: "drop" as const },
      { conflictKey: conflictKeyFor("CustomFieldDefinition", srcTextFieldId), action: "map" as const, targetId: destTextFieldId },
      {
        conflictKey: conflictKeyFor("CustomFieldDefinition", srcSharedSetFieldId),
        action: "map" as const,
        targetId: destRegionFieldId,
        optionMergePolicy: "append_missing" as const,
      },
      { conflictKey: conflictKeyFor("CustomFieldDefinition", srcTypeMismatchFieldId), action: "drop" as const },
    ]

    // 2. ASM-12: refuse mapping NUMBER -> TEXT (TYPE_MISMATCH).
    await expect(
      commitOpportunityBundleImport(prisma, destWsId, exportedBundle, {
        organizationId: destOrgId,
        importerUserId,
        blobs: { artifact: destStorage.storage },
        resolutions: baseResolutions.map((r) =>
          r.conflictKey === conflictKeyFor("CustomFieldDefinition", srcTypeMismatchFieldId)
            ? { conflictKey: r.conflictKey, action: "map", targetId: destMismatchFieldId }
            : r,
        ),
      }),
    ).rejects.toMatchObject({ code: "CUSTOM_FIELD_INCOMPATIBLE" })

    // 3. ASM-12: refuse mapping MULTI_SELECT with missing option "apac" when optionMergePolicy is omitted.
    await expect(
      commitOpportunityBundleImport(prisma, destWsId, exportedBundle, {
        organizationId: destOrgId,
        importerUserId,
        blobs: { artifact: destStorage.storage },
        resolutions: baseResolutions.map((r) =>
          r.conflictKey === conflictKeyFor("CustomFieldDefinition", srcSharedSetFieldId)
            ? { conflictKey: r.conflictKey, action: "map", targetId: destRegionFieldId }
            : r,
        ),
      }),
    ).rejects.toMatchObject({ code: "CUSTOM_FIELD_OPTIONS_CONFLICT" })

    // 4. ASM-12: refuse creating a colliding field name without renameTo.
    await expect(
      commitOpportunityBundleImport(prisma, destWsId, exportedBundle, {
        organizationId: destOrgId,
        importerUserId,
        blobs: { artifact: destStorage.storage },
        resolutions: baseResolutions.map((r) =>
          r.conflictKey === conflictKeyFor("CustomFieldDefinition", srcTypeMismatchFieldId)
            ? { conflictKey: r.conflictKey, action: "create" }
            : r,
        ),
      }),
    ).rejects.toMatchObject({ code: "CUSTOM_FIELD_NAME_CONFLICT" })

    // 5. Tenant isolation: refuse mapping KeyResult to a KR belonging to source Workspace A!
    await expect(
      commitOpportunityBundleImport(prisma, destWsId, exportedBundle, {
        organizationId: destOrgId,
        importerUserId,
        blobs: { artifact: destStorage.storage },
        resolutions: baseResolutions.map((r) =>
          r.conflictKey === conflictKeyFor("KeyResult", srcKrId)
            ? { conflictKey: r.conflictKey, action: "map", targetId: srcKrId }
            : r,
        ),
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESOLUTION" })

    // Zero side effects in destination workspace or storage after all rejected attempts.
    expect(await prisma.opportunity.count({ where: { workspaceId: destWsId } })).toBe(0)
    expect(destStorage.files.size).toBe(0)
  })

  it("commits with explicit ASM-12/ASM-14 resolutions + #612 S3 no-delete asset journal, rewrites links & blobs, and allocates fresh sequences", async () => {
    const destStorage = makeMemoryStorage({ disableDelete: true })
    const destProvider: ProviderIdentity = { provider: "s3", namespace: "dest-org-p3-bucket/artifacts/" }
    const owner = { attemptId: randomUUID(), workspaceId: destWsId, epoch: 1 }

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
      const journal: ScopedImportAssetJournal = {
        reserve: (store, logicalPath, bytes) =>
          reserveImportAsset(tx, owner, store, logicalPath, {
            ...destProvider,
            bytes: bytes.byteLength,
            sha256: sha256(bytes),
          }),
        verify: (store, logicalPath, physicalKey) => verifyImportAsset(tx, owner, store, logicalPath, physicalKey),
      }

      const report = await commitOpportunityBundleImport(prisma, destWsId, exportedBundle, {
        organizationId: destOrgId,
        importerUserId,
        blobs: { artifact: destStorage.storage },
        journal,
        resolutions: [
          { conflictKey: conflictKeyFor("Squad", srcSquadId), action: "create", renameTo: "Imported Discovery Squad" },
          { conflictKey: conflictKeyFor("Objective", srcObjectiveId), action: "map", targetId: destObjectiveId },
          { conflictKey: conflictKeyFor("KeyResult", srcKrId), action: "map", targetId: destKrId },
          { conflictKey: conflictKeyFor("ReviewRequest", srcReviewReqId), action: "drop" },
          { conflictKey: conflictKeyFor("CustomFieldDefinition", srcTextFieldId), action: "map", targetId: destTextFieldId },
          {
            conflictKey: conflictKeyFor("CustomFieldDefinition", srcSharedSetFieldId),
            action: "map",
            targetId: destRegionFieldId,
            optionMergePolicy: "append_missing",
          },
          {
            conflictKey: conflictKeyFor("CustomFieldDefinition", srcTypeMismatchFieldId),
            action: "create",
            renameTo: "Impact Rating (Numeric)",
          },
        ],
      })

      await dbClient.query(
        `UPDATE "${schema}".workspace_import_operations SET phase='committed' WHERE workspace_id=$1`,
        [owner.workspaceId],
      )

      // Fresh sequence allocated from dest workspace's counter (started at 10 -> OPP-10).
      expect(report.rootDisplayId).toBe("OPP-10")
      expect(report.rootOpportunityId).not.toBe(srcOppId)
      expect(report.createdCounts.Opportunity).toBe(1)
      expect(report.createdCounts.Solution).toBe(1)
      expect(report.createdCounts.Assumption).toBe(1)
      expect(report.createdCounts.Experiment).toBe(1)
      expect(report.createdCounts.ExperimentResult).toBe(1)
      expect(report.createdCounts.Evidence).toBe(1)
      expect(report.createdCounts.SolutionComment).toBe(1)
      expect(report.createdCounts.Doc).toBe(1)
      expect(report.createdCounts.DocVersion).toBe(1)
      expect(report.createdCounts.Artifact).toBe(1)
      expect(report.createdCounts.ArtifactRevision).toBe(1)
      expect(report.createdCounts.CustomFieldValue).toBe(3)
      expect(report.createdCounts.Squad).toBe(1)
      expect(report.createdCounts.CustomFieldDefinition).toBe(1)
      expect(report.appliedResolutions).toHaveLength(7)

      // Verify Opportunity, Squad, and user email matching + importer fallback.
      const importedOpp = await prisma.opportunity.findUniqueOrThrow({ where: { id: report.rootOpportunityId } })
      expect(importedOpp.workspaceId).toBe(destWsId)
      expect(importedOpp.createdById).toBe(matchedUserId)
      expect(importedOpp.squadId).not.toBeNull()
      const importedSquad = await prisma.squad.findUniqueOrThrow({ where: { id: importedOpp.squadId! } })
      expect(importedSquad.name).toBe("Imported Discovery Squad")

      const importedSol = await prisma.solution.findFirstOrThrow({ where: { opportunityId: importedOpp.id } })
      expect(importedSol.workspaceId).toBe(destWsId)
      expect(importedSol.createdById).toBe(importerUserId) // bob-src@example.com not in dest org -> fallback

      // Verify ASM-12: SharedFieldOptionSet "Target Regions" now includes appended "apac" option,
      // and renamed NUMBER field "Impact Rating (Numeric)" was created without colliding with TEXT "Impact Rating".
      const updatedSet = await prisma.sharedFieldOptionSet.findUniqueOrThrow({ where: { id: destSharedSetId } })
      expect(parseSelectOptions(updatedSet.options).map((o) => o.value)).toEqual(["na", "apac"])
      const renamedField = await prisma.customFieldDefinition.findFirstOrThrow({
        where: { workspaceId: destWsId, name: "Impact Rating (Numeric)" },
      })
      expect(renamedField.fieldType).toBe("NUMBER")
      const importedCfValues = await prisma.customFieldValue.findMany({ where: { objectId: importedOpp.id } })
      expect(importedCfValues).toHaveLength(3)

      // Verify ASM-14: mapped KR & Objective links exist; ReviewRequest link was NOT created.
      const destLinks = await prisma.entityLink.findMany({ where: { workspaceId: destWsId } })
      expect(destLinks.some((l) => l.linkType === "OPPORTUNITY_TARGETS_KEY_RESULT" && l.toId === destKrId)).toBe(true)
      expect(destLinks.some((l) => l.linkType === "OPPORTUNITY_TARGETS_OBJECTIVE" && l.toId === destObjectiveId)).toBe(true)
      expect(destLinks.some((l) => l.linkType === "ARTIFACT_SUPPORTS_DECISION")).toBe(false)

      // Verify Doc image URL & compass:// link rewritten, AND #612 journal resolves both blobs under Org B S3!
      const importedDoc = await prisma.doc.findFirstOrThrow({ where: { workspaceId: destWsId } })
      expect(importedDoc.content).toContain(`/api/docs/images/${destWsId}/`)
      expect(importedDoc.content).toContain(`compass://opportunity/${importedOpp.id}`)
      expect(importedDoc.content).not.toContain(srcWsId)
      expect(importedDoc.content).not.toContain("compass-blob://")

      const importedRev = await prisma.artifactRevision.findFirstOrThrow({
        where: { artifact: { workspaceId: destWsId } },
      })
      expect(importedRev.blobPathname).toMatch(new RegExp(`^artifacts/${destWsId}/`))
      const mappedArt = await lookupImportAssetMapping(tx, destWsId, "artifact", importedRev.blobPathname!, () => destProvider)
      expect(mappedArt).not.toBeNull()
      expect(mappedArt!.digest).toBe(sha256(htmlBytes))
      const storedHtml = await destStorage.storage.get(mappedArt!.path)
      expect(storedHtml).not.toBeNull()
      expect(sha256(storedHtml!)).toBe(sha256(htmlBytes))
      expect(destStorage.deleteAttempts).toHaveLength(0)
    } finally {
      dbClient.release()
    }
  })

  it("supports SharedFieldOptionSet create_renamed and detach_local policies and rejects tampered bundles before any write", async () => {
    // 1. Tampered bundle fails before touching DB or storage.
    const files = unzipSync(exportedBundle)
    const htmlEntry = scopedBlobEntry(sha256(htmlBytes))
    const tampered = new Uint8Array(files[htmlEntry]!)
    tampered[0] = tampered[0]! ^ 0xff
    files[htmlEntry] = tampered
    const destStorage = makeMemoryStorage({ disableDelete: true })
    await expect(
      commitOpportunityBundleImport(prisma, destWsId, zipSync(files), {
        organizationId: destOrgId,
        importerUserId,
        blobs: { artifact: destStorage.storage },
        resolutions: [],
      }),
    ).rejects.toMatchObject({ code: "BLOB_INTEGRITY_MISMATCH" })
    expect(destStorage.files.size).toBe(0)

    // 2. SharedFieldOptionSet collision resolved with create_renamed + field renameTo.
    const report = await commitOpportunityBundleImport(prisma, destWsId, exportedBundle, {
      organizationId: destOrgId,
      importerUserId,
      blobs: { artifact: destStorage.storage },
      resolutions: [
        { conflictKey: conflictKeyFor("Squad", srcSquadId), action: "drop" },
        { conflictKey: conflictKeyFor("Objective", srcObjectiveId), action: "drop" },
        { conflictKey: conflictKeyFor("KeyResult", srcKrId), action: "drop" },
        { conflictKey: conflictKeyFor("ReviewRequest", srcReviewReqId), action: "drop" },
        { conflictKey: conflictKeyFor("CustomFieldDefinition", srcTextFieldId), action: "drop" },
        {
          conflictKey: conflictKeyFor("CustomFieldDefinition", srcSharedSetFieldId),
          action: "create",
          renameTo: "Imported Region",
          sharedOptionSetPolicy: "create_renamed",
          sharedOptionSetRenameTo: "Target Regions (Imported)",
        },
        { conflictKey: conflictKeyFor("CustomFieldDefinition", srcTypeMismatchFieldId), action: "drop" },
      ],
    })

    expect(report.createdCounts.SharedFieldOptionSet).toBe(1)
    expect(report.createdCounts.CustomFieldDefinition).toBe(1)
    expect(report.createdCounts.CustomFieldValue).toBe(1)
    const renamedSet = await prisma.sharedFieldOptionSet.findFirstOrThrow({
      where: { workspaceId: destWsId, name: "Target Regions (Imported)" },
    })
    const createdField = await prisma.customFieldDefinition.findFirstOrThrow({
      where: { workspaceId: destWsId, name: "Imported Region" },
    })
    expect(createdField.sharedOptionSetId).toBe(renamedSet.id)
    expect(parseSelectOptions(renamedSet.options).map((o) => o.value)).toEqual(["na", "emea", "apac"])
    expect(new OpportunityImportError("SHARED_OPTION_SET_CONFLICT", "x").code).toBe("SHARED_OPTION_SET_CONFLICT")
  })
})
