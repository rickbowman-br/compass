import { createHash, randomUUID } from "node:crypto"
import { zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import {
  SCOPED_BUNDLE_FORMAT_VERSION,
  SCOPED_BUNDLE_KIND,
  type ScopedCustomFieldSchema,
  type ScopedOpportunityBundleManifest,
} from "@/lib/workspace-export/opportunity-export-bundle"
import {
  OpportunityImportError,
  conflictKeyFor,
  planOpportunityBundleImport,
  type OpportunityImportPlanClient,
} from "@/lib/workspace-export/opportunity-import"

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

function makeScopedZip(opts: {
  outOfScope: ScopedOpportunityBundleManifest["outOfScope"]
  customFieldSchemas?: ScopedCustomFieldSchema[]
  customFieldValues?: Array<{ id: string; fieldId: string; objectId: string; value: unknown }>
  squadSchemas?: Array<{ id: string; name: string; color: string }>
}): Uint8Array {
  const oppId = "00000000-0000-0000-0000-000000000010"
  const files: Record<string, string> = {
    "data/Opportunity.0000.ndjson": JSON.stringify({ id: oppId, title: "Test Opp" }) + "\n",
  }
  if (opts.customFieldValues && opts.customFieldValues.length > 0) {
    files["data/CustomFieldValue.0000.ndjson"] =
      opts.customFieldValues.map((v) => JSON.stringify(v)).join("\n") + "\n"
  }

  const recordsHash = createHash("sha256")
  for (const name of Object.keys(files).sort()) {
    recordsHash.update(name).update("\0").update(files[name]!).update("\0")
  }

  const manifest: ScopedOpportunityBundleManifest = {
    formatVersion: SCOPED_BUNDLE_FORMAT_VERSION,
    bundleKind: SCOPED_BUNDLE_KIND,
    exportId: randomUUID(),
    exportedAt: "2026-12-09T00:00:00.000Z",
    source: {
      workspaceId: "00000000-0000-0000-0000-000000000001",
      organizationId: "00000000-0000-0000-0000-000000000002",
      slug: "src",
      name: "Src",
      rootEntityType: "OPPORTUNITY",
      rootEntityId: oppId,
      rootDisplayId: "OPP-1",
    },
    counts: {
      Opportunity: 1,
      CustomFieldValue: opts.customFieldValues?.length ?? 0,
    },
    outOfScope: opts.outOfScope,
    ...(opts.customFieldSchemas ? { customFieldSchemas: opts.customFieldSchemas } : {}),
    ...(opts.squadSchemas ? { squadSchemas: opts.squadSchemas } : {}),
    referencingTaskCount: 2,
    users: [],
    scoringModels: [],
    limits: {
      maxBlobBytesByKind: { ARTIFACT_HTML_REVISION: 2_097_152, ARTIFACT_THUMBNAIL: 10_485_760, DOC_IMAGE: 10_485_760 },
      maxTotalBlobBytes: 104_857_600,
    },
    blobs: [],
    integrity: {
      packedBlobCount: 0,
      uniqueBlobCount: 0,
      totalPackedBlobBytes: 0,
      recordsSha256: recordsHash.digest("hex"),
      blobsIndexSha256: sha256("[]"),
    },
    warnings: [],
  }

  const encoded: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(files)) encoded[k] = new TextEncoder().encode(v)
  encoded["manifest.json"] = new TextEncoder().encode(JSON.stringify(manifest))
  return zipSync(encoded)
}

function makeMockPlanClient(dest: {
  workspaceId: string
  squads?: Array<{ id: string; name: string; color: string }>
  objectives?: Array<{ id: string; title: string; status: string }>
  keyResults?: Array<{ id: string; title: string; objective: { title: string } }>
  fields?: Array<{
    id: string
    name: string
    objectType: string
    fieldType: string
    options: unknown
    sharedOptionSetId: string | null
    sharedOptionSet: { id: string; name: string; options: unknown } | null
  }>
  optionSets?: Array<{ id: string; name: string; options: unknown }>
}): OpportunityImportPlanClient {
  return {
    workspace: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        where.id === dest.workspaceId ? { id: dest.workspaceId, organizationId: "org-dest" } : null,
    },
    squad: { findMany: async () => dest.squads ?? [] },
    objective: { findMany: async () => dest.objectives ?? [] },
    keyResult: { findMany: async () => dest.keyResults ?? [] },
    customFieldDefinition: { findMany: async () => dest.fields ?? [] },
    sharedFieldOptionSet: { findMany: async () => dest.optionSets ?? [] },
  } as unknown as OpportunityImportPlanClient
}

describe("planOpportunityBundleImport (ASM-12 & ASM-14 unit tests)", () => {
  const destWsId = "00000000-0000-0000-0000-000000000099"

  it("throws DESTINATION_WORKSPACE_NOT_FOUND when destination workspace does not exist", async () => {
    const zip = makeScopedZip({ outOfScope: [] })
    const client = makeMockPlanClient({ workspaceId: "different-id" })
    await expect(planOpportunityBundleImport(client, destWsId, zip)).rejects.toMatchObject({
      code: "DESTINATION_WORKSPACE_NOT_FOUND",
    })
  })

  it("ASM-14: surfaces every out-of-scope reference with exact allowed actions and never auto-suggests ambiguous matches", async () => {
    const krId = randomUUID()
    const objId = randomUUID()
    const sqId = randomUUID()
    const revReqId = randomUUID()
    const zip = makeScopedZip({
      outOfScope: [
        { model: "KeyResult", id: krId, title: "Grow teams", via: "OPPORTUNITY_TARGETS_KEY_RESULT" },
        { model: "KeyResult", id: krId, title: "Grow teams", via: "SOLUTION_TARGETS_KEY_RESULT" },
        { model: "Objective", id: objId, title: "Adoption", via: "OPPORTUNITY_TARGETS_OBJECTIVE" },
        { model: "Squad", id: sqId, title: "Core", via: "Opportunity.squadId" },
        { model: "ReviewRequest", id: revReqId, title: null, via: "ARTIFACT_SUPPORTS_DECISION" },
      ],
      squadSchemas: [{ id: sqId, name: "Core", color: "#10b981" }],
    })

    const client = makeMockPlanClient({
      workspaceId: destWsId,
      // Two KRs with the exact same title -> ambiguous, so suggestedResolution MUST be null!
      keyResults: [
        { id: "kr-1", title: "Grow teams", objective: { title: "Q3" } },
        { id: "kr-2", title: "Grow teams", objective: { title: "Q4" } },
      ],
      objectives: [{ id: "obj-1", title: "Adoption", status: "ON_TRACK" }],
      squads: [{ id: "sq-1", name: "Core", color: "#6366f1" }],
    })

    const plan = await planOpportunityBundleImport(client, destWsId, zip)
    expect(plan.canCommitWithoutResolutions).toBe(false)
    expect(plan.referencingTaskCount).toBe(2)
    expect(plan.conflicts).toHaveLength(4)

    const krConflict = plan.conflicts.find((c) => c.conflictKey === conflictKeyFor("KeyResult", krId))!
    expect(krConflict.vias).toEqual(["OPPORTUNITY_TARGETS_KEY_RESULT", "SOLUTION_TARGETS_KEY_RESULT"])
    expect(krConflict.allowedActions).toEqual(["map", "drop"])
    expect(krConflict.suggestedResolution).toBeNull()

    const objConflict = plan.conflicts.find((c) => c.conflictKey === conflictKeyFor("Objective", objId))!
    expect(objConflict.suggestedResolution).toEqual({
      conflictKey: conflictKeyFor("Objective", objId),
      action: "map",
      targetId: "obj-1",
    })

    const sqConflict = plan.conflicts.find((c) => c.conflictKey === conflictKeyFor("Squad", sqId))!
    expect(sqConflict.allowedActions).toEqual(["map", "create", "drop"])
    expect(sqConflict.suggestedResolution).toEqual({
      conflictKey: conflictKeyFor("Squad", sqId),
      action: "map",
      targetId: "sq-1",
    })

    const revConflict = plan.conflicts.find((c) => c.conflictKey === conflictKeyFor("ReviewRequest", revReqId))!
    expect(revConflict.allowedActions).toEqual(["drop"])
  })

  it("ASM-12: classifies TYPE_MISMATCH, MISSING_OPTIONS, and SharedFieldOptionSet collisions without ambiguity", async () => {
    const fieldMismatchId = randomUUID()
    const fieldMissingOptId = randomUUID()
    const setId = randomUUID()

    const zip = makeScopedZip({
      outOfScope: [
        { model: "CustomFieldDefinition", id: fieldMismatchId, title: "Priority Score", via: "CustomFieldValue.fieldId" },
        { model: "CustomFieldDefinition", id: fieldMissingOptId, title: "Region", via: "CustomFieldValue.fieldId" },
      ],
      customFieldSchemas: [
        {
          id: fieldMismatchId,
          name: "Priority Score",
          objectType: "OPPORTUNITY",
          fieldType: "NUMBER",
          required: false,
          order: 0,
          options: [],
          sharedOptionSet: null,
        },
        {
          id: fieldMissingOptId,
          name: "Region",
          objectType: "OPPORTUNITY",
          fieldType: "MULTI_SELECT",
          required: false,
          order: 1,
          options: [
            { label: "EMEA", value: "emea" },
            { label: "APAC", value: "apac" },
          ],
          sharedOptionSet: {
            id: setId,
            name: "Regions",
            options: [
              { label: "EMEA", value: "emea" },
              { label: "APAC", value: "apac" },
            ],
          },
        },
      ],
      customFieldValues: [
        { id: randomUUID(), fieldId: fieldMismatchId, objectId: "00000000-0000-0000-0000-000000000010", value: 42 },
        {
          id: randomUUID(),
          fieldId: fieldMissingOptId,
          objectId: "00000000-0000-0000-0000-000000000010",
          value: ["emea", "apac"],
        },
      ],
    })

    const destSharedSet = { id: "dest-set-1", name: "Regions", options: [{ label: "EMEA", value: "emea" }] }
    const client = makeMockPlanClient({
      workspaceId: destWsId,
      optionSets: [destSharedSet],
      fields: [
        {
          id: "dest-f-text",
          name: "Priority Score",
          objectType: "OPPORTUNITY",
          fieldType: "TEXT",
          options: null,
          sharedOptionSetId: null,
          sharedOptionSet: null,
        },
        {
          id: "dest-f-region",
          name: "Region",
          objectType: "OPPORTUNITY",
          fieldType: "MULTI_SELECT",
          options: null,
          sharedOptionSetId: destSharedSet.id,
          sharedOptionSet: destSharedSet,
        },
      ],
    })

    const plan = await planOpportunityBundleImport(client, destWsId, zip)

    const mismatch = plan.conflicts.find((c) => c.sourceId === fieldMismatchId)!
    const mismatchCand = mismatch.candidates.find((c) => c.id === "dest-f-text")!
    expect(mismatchCand.customFieldCompatibility).toMatchObject({
      status: "TYPE_MISMATCH",
      canMap: false,
      expectedFieldType: "NUMBER",
      actualFieldType: "TEXT",
    })
    expect(mismatch.suggestedResolution).toBeNull()

    const missingOpt = plan.conflicts.find((c) => c.sourceId === fieldMissingOptId)!
    const regionCand = missingOpt.candidates.find((c) => c.id === "dest-f-region")!
    expect(regionCand.customFieldCompatibility).toMatchObject({
      status: "MISSING_OPTIONS",
      canMap: true,
      missingOptionValues: ["apac"],
      destinationUsesSharedOptionSet: true,
      requiresOptionMergePolicy: true,
    })
    expect(missingOpt.customFieldAnalysis?.sharedOptionSetCollision).toEqual({
      sourceSetId: setId,
      sourceSetName: "Regions",
      existingSetId: "dest-set-1",
      existingSetName: "Regions",
      missingOptionValues: ["apac"],
      requiresPolicy: true,
      allowedPolicies: ["reuse_and_append", "create_renamed", "detach_local"],
    })
    // Must not auto-suggest because destination has MISSING_OPTIONS + SharedFieldOptionSet collision!
    expect(missingOpt.suggestedResolution).toBeNull()
  })

  it("restricts legacy Phase 2 bundles without customFieldSchemas to map/drop only", async () => {
    const fieldId = randomUUID()
    const zip = makeScopedZip({
      outOfScope: [{ model: "CustomFieldDefinition", id: fieldId, title: "Legacy Field", via: "CustomFieldValue.fieldId" }],
      customFieldValues: [{ id: randomUUID(), fieldId, objectId: "00000000-0000-0000-0000-000000000010", value: "hello" }],
    })
    const client = makeMockPlanClient({ workspaceId: destWsId })
    const plan = await planOpportunityBundleImport(client, destWsId, zip)
    const conflict = plan.conflicts[0]!
    expect(conflict.allowedActions).toEqual(["map", "drop"])
    expect(plan.warnings.some((w) => w.includes("no schema descriptor"))).toBe(true)
    expect(new OpportunityImportError("UNRESOLVED_CONFLICTS", "x").code).toBe("UNRESOLVED_CONFLICTS")
  })
})
