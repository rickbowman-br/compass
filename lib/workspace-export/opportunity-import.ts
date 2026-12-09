/**
 * Scoped export/import, phase 3 (TASK-252): staged dry-run analysis and conflict-resolved commit
 * for a scoped Opportunity bundle (`formatVersion: 2`, `bundleKind: "SCOPED_OPPORTUNITY"`).
 *
 * Addresses the two HIGH-risk assumptions for `SOL-154` / `SOL-156` under `OPP-92`:
 *   - ASM-12: `CustomFieldDefinition` and `SharedFieldOptionSet` references are checked for
 *     objectType, fieldType, picklist option coverage, and workspace-unique option-set names
 *     during dry-run. Ambiguous or incompatible mappings are surfaced explicitly and refused
 *     on commit unless resolved with an explicit policy.
 *   - ASM-14: Every `outOfScope` reference (Squad, KeyResult, Objective, CustomFieldDefinition,
 *     ReviewRequest) is surfaced as an explicit conflict resolution item (`map` / `create` /
 *     `drop`). Commit fails closed if any conflict is unresolved — nothing is silently dropped.
 *
 * Blobs are verified via `verifyScopedOpportunityBundle` and staged to destination storage
 * (integrating with #612's `reserveImportAsset` / `verifyImportAsset` journal) before any
 * database row is written. No HTTP/MCP routes or UI wiring live here (Phase 4).
 */
import { createHash, randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import type { AppPrismaClient, AppTransactionClient } from "@/lib/db"
import type { SelectOption } from "@/lib/types"
import {
  normalizeSelectOptions,
  parseSelectOptions,
  resolveEffectiveOptions,
  supportsSharedOptionSet,
  toStoredOptionValues,
} from "@/lib/shared-field-options"
import { allocateOneSeq, withSequenceTransaction } from "@/lib/work-item-sequence"
import { docImagePathname, type BlobAdapters } from "@/lib/workspace-export/blobs"
import { BundleReader } from "@/lib/workspace-export/bundle"
import { decodeRow } from "@/lib/workspace-export/codec"
import {
  SCOPED_BLOB_PLACEHOLDER_PREFIX,
  readScopedBundleRows,
  verifyScopedOpportunityBundle,
  type ScopedBlobManifestEntry,
  type ScopedCustomFieldSchema,
  type ScopedOpportunityBundleManifest,
} from "@/lib/workspace-export/opportunity-export-bundle"
import type { OutOfScopeReference } from "@/lib/workspace-export/opportunity-export-scope"

export type OpportunityImportErrorCode =
  | "DESTINATION_WORKSPACE_NOT_FOUND"
  | "UNRESOLVED_CONFLICTS"
  | "INVALID_RESOLUTION"
  | "CUSTOM_FIELD_INCOMPATIBLE"
  | "CUSTOM_FIELD_OPTIONS_CONFLICT"
  | "CUSTOM_FIELD_NAME_CONFLICT"
  | "CUSTOM_FIELD_SCHEMA_MISSING"
  | "SHARED_OPTION_SET_CONFLICT"
  | "BLOB_VERIFICATION_FAILED"

export class OpportunityImportError extends Error {
  readonly code: OpportunityImportErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: OpportunityImportErrorCode, message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, options)
    this.name = "OpportunityImportError"
    this.code = code
    this.details = details
  }
}

export type OpportunityImportAction = "map" | "create" | "drop"

export type CustomFieldOptionMergePolicy = "append_missing" | "keep_as_stale"

export type SharedOptionSetCreatePolicy =
  | "reuse_existing"
  | "reuse_and_append"
  | "create_renamed"
  | "detach_local"

export type CustomFieldCandidateCompatibility =
  | {
      status: "COMPATIBLE"
      canMap: true
      missingOptionValues: []
      destinationUsesSharedOptionSet: boolean
    }
  | {
      status: "MISSING_OPTIONS"
      canMap: true
      missingOptionValues: string[]
      destinationUsesSharedOptionSet: boolean
      requiresOptionMergePolicy: true
    }
  | {
      status: "TYPE_MISMATCH"
      canMap: false
      expectedFieldType: string
      actualFieldType: string
      missingOptionValues: []
      destinationUsesSharedOptionSet: boolean
    }

export type ConflictCandidate = {
  id: string
  label: string
  secondaryLabel?: string | null
  exactNameMatch: boolean
  customFieldCompatibility?: CustomFieldCandidateCompatibility
}

export type SharedOptionSetCollisionAnalysis = {
  sourceSetId: string
  sourceSetName: string
  existingSetId: string | null
  existingSetName: string | null
  missingOptionValues: string[]
  requiresPolicy: boolean
  allowedPolicies: SharedOptionSetCreatePolicy[]
}

export type CustomFieldConflictAnalysis = {
  sourceSchema: ScopedCustomFieldSchema | null
  valueCount: number
  usedOptionValues: string[]
  nameCollisionFieldId: string | null
  sharedOptionSetCollision: SharedOptionSetCollisionAnalysis | null
}

export type OpportunityImportResolution = {
  /** Matches `conflict.conflictKey`, formatted as `${model}:${sourceId}`. */
  conflictKey: string
  action: OpportunityImportAction
  /** Required when `action === "map"`. Must belong to destinationWorkspaceId. */
  targetId?: string
  /** Optional rename when `action === "create"` (required if destination already has same name). */
  renameTo?: string
  /** Required when mapping a SELECT/MULTI_SELECT field whose destination lacks bundle option values. */
  optionMergePolicy?: CustomFieldOptionMergePolicy
  /** Required when creating a field whose SharedFieldOptionSet name already exists at destination. */
  sharedOptionSetPolicy?: SharedOptionSetCreatePolicy
  /** Required when `sharedOptionSetPolicy === "create_renamed"`. */
  sharedOptionSetRenameTo?: string
}

export type OpportunityImportConflict = {
  conflictKey: string
  model: OutOfScopeReference["model"]
  sourceId: string
  sourceTitle: string | null
  vias: string[]
  allowedActions: OpportunityImportAction[]
  candidates: ConflictCandidate[]
  customFieldAnalysis?: CustomFieldConflictAnalysis
  suggestedResolution: OpportunityImportResolution | null
}

export type OpportunityImportPlan = {
  destinationWorkspaceId: string
  source: ScopedOpportunityBundleManifest["source"]
  willCreate: Record<string, number>
  blobsToTransfer: {
    packedSlotCount: number
    uniqueBlobCount: number
    totalBytes: number
    missingSlotCount: number
    skippedExternalCount: number
  }
  conflicts: OpportunityImportConflict[]
  canCommitWithoutResolutions: boolean
  referencingTaskCount: number
  warnings: string[]
}

/** Compatible with #612's `reserveImportAsset` / `verifyImportAsset` journal seam. */
export type ScopedImportAssetJournal = {
  reserve(store: "artifact", logicalPath: string, bytes: Uint8Array): Promise<string>
  verify(store: "artifact", logicalPath: string, physicalKey: string): Promise<void>
}

export type CommitOpportunityImportOptions = {
  organizationId: string
  importerUserId: string
  blobs: Pick<BlobAdapters, "artifact">
  resolutions: readonly OpportunityImportResolution[]
  journal?: ScopedImportAssetJournal
}

export type AppliedResolutionRecord = {
  conflictKey: string
  model: OutOfScopeReference["model"]
  sourceId: string
  action: OpportunityImportAction
  destinationId: string | null
  detail: string
}

export type OpportunityImportReport = {
  destinationWorkspaceId: string
  rootOpportunityId: string
  rootDisplayId: string
  createdCounts: Record<string, number>
  idMap: Record<string, string>
  blobsTransferred: {
    slotCount: number
    uniqueBlobCount: number
    totalBytes: number
  }
  appliedResolutions: AppliedResolutionRecord[]
  warnings: string[]
}

export type OpportunityImportPlanClient = Pick<
  AppPrismaClient,
  "workspace" | "squad" | "keyResult" | "objective" | "customFieldDefinition" | "sharedFieldOptionSet"
>

export function conflictKeyFor(model: OutOfScopeReference["model"], sourceId: string): string {
  return `${model}:${sourceId}`
}

function normalizeName(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase()
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function safeFileExtension(filename: string | null | undefined, fallback = "bin"): string {
  const ext = (filename ?? "").split(".").pop()?.toLowerCase() ?? ""
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : fallback
}

function safeBaseFilename(filename: string | null | undefined, fallback: string): string {
  const cleaned = (filename ?? "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "")
  return cleaned.length > 0 && cleaned.length <= 120 ? cleaned : fallback
}

function toJsonInput(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  return value === null || value === undefined ? Prisma.JsonNull : (value as Prisma.InputJsonValue)
}

function toNullableJsonInput(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined {
  if (value === undefined) return undefined
  return value === null ? Prisma.JsonNull : (value as Prisma.InputJsonValue)
}

function mergeMissingOptions(
  existing: readonly SelectOption[],
  sourceOptions: readonly SelectOption[],
  missingValues: readonly string[],
): SelectOption[] {
  const sourceByValue = new Map(sourceOptions.map((o) => [o.value, o]))
  const additions: SelectOption[] = []
  for (const val of missingValues) {
    const fromSource = sourceByValue.get(val)
    additions.push(fromSource ?? { label: val, value: val })
  }
  return normalizeSelectOptions([...existing, ...additions])
}

/**
 * Pure read-only dry-run: verifies bundle integrity and computes every entity to be created
 * plus every out-of-scope conflict (`ASM-14`) and custom-field / option-set schema conflict
 * (`ASM-12`) against `destinationWorkspaceId`. Writes nothing to DB or storage.
 */
export async function planOpportunityBundleImport(
  client: OpportunityImportPlanClient,
  destinationWorkspaceId: string,
  bundleBytes: Uint8Array,
): Promise<OpportunityImportPlan> {
  const { manifest } = verifyScopedOpportunityBundle(bundleBytes)

  const destWs = await client.workspace.findFirst({
    where: { id: destinationWorkspaceId },
    select: { id: true, organizationId: true },
  })
  if (!destWs) {
    throw new OpportunityImportError(
      "DESTINATION_WORKSPACE_NOT_FOUND",
      `Destination workspace not found: ${destinationWorkspaceId}`,
    )
  }

  // Group outOfScope references by (model, id) so each target is resolved once while keeping all vias.
  const grouped = new Map<
    string,
    { model: OutOfScopeReference["model"]; sourceId: string; sourceTitle: string | null; vias: string[] }
  >()
  for (const ref of manifest.outOfScope) {
    const key = conflictKeyFor(ref.model, ref.id)
    const existing = grouped.get(key)
    if (existing) {
      if (!existing.vias.includes(ref.via)) existing.vias.push(ref.via)
      if (!existing.sourceTitle && ref.title) existing.sourceTitle = ref.title
    } else {
      grouped.set(key, {
        model: ref.model,
        sourceId: ref.id,
        sourceTitle: ref.title,
        vias: [ref.via],
      })
    }
  }

  const fieldSchemaById = new Map((manifest.customFieldSchemas ?? []).map((s) => [s.id, s]))
  const squadSchemaById = new Map((manifest.squadSchemas ?? []).map((s) => [s.id, s]))

  // Collect CustomFieldValues in the bundle grouped by fieldId so ASM-12 checks real used option values.
  const bundleFieldValues = readScopedBundleRows(bundleBytes, "CustomFieldValue")
  const valuesByFieldId = new Map<string, unknown[]>()
  for (const row of bundleFieldValues) {
    const fieldId = String(row.fieldId)
    const list = valuesByFieldId.get(fieldId) ?? []
    list.push(row.value)
    valuesByFieldId.set(fieldId, list)
  }

  // Read destination workspace catalogs for conflict matching.
  const [destSquads, destObjectives, destKeyResults, destFields, destOptionSets] = await Promise.all([
    client.squad.findMany({ where: { workspaceId: destinationWorkspaceId }, orderBy: { name: "asc" } }),
    client.objective.findMany({ where: { workspaceId: destinationWorkspaceId }, orderBy: { title: "asc" } }),
    client.keyResult.findMany({
      where: { objective: { workspaceId: destinationWorkspaceId } },
      include: { objective: { select: { title: true } } },
      orderBy: { title: "asc" },
    }),
    client.customFieldDefinition.findMany({
      where: { workspaceId: destinationWorkspaceId },
      include: { sharedOptionSet: true },
      orderBy: { name: "asc" },
    }),
    client.sharedFieldOptionSet.findMany({
      where: { workspaceId: destinationWorkspaceId },
      orderBy: { name: "asc" },
    }),
  ])

  const destOptionSetByNormName = new Map(destOptionSets.map((s) => [normalizeName(s.name), s]))

  const conflicts: OpportunityImportConflict[] = []
  const warnings = [...manifest.warnings]

  for (const [conflictKey, item] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (item.model === "Squad") {
      const squadSchema = squadSchemaById.get(item.sourceId)
      const sourceName = squadSchema?.name ?? item.sourceTitle
      const normSource = normalizeName(sourceName)
      const candidates: ConflictCandidate[] = destSquads.map((sq) => ({
        id: sq.id,
        label: sq.name,
        secondaryLabel: sq.color,
        exactNameMatch: Boolean(normSource) && normalizeName(sq.name) === normSource,
      }))
      const exactMatches = candidates.filter((c) => c.exactNameMatch)
      const canCreate = Boolean(sourceName && sourceName.trim().length > 0)
      const allowedActions: OpportunityImportAction[] = canCreate ? ["map", "create", "drop"] : ["map", "drop"]
      const suggestedResolution: OpportunityImportResolution | null =
        exactMatches.length === 1
          ? { conflictKey, action: "map", targetId: exactMatches[0]!.id }
          : canCreate && exactMatches.length === 0
            ? { conflictKey, action: "create" }
            : null

      conflicts.push({
        conflictKey,
        model: "Squad",
        sourceId: item.sourceId,
        sourceTitle: sourceName,
        vias: item.vias,
        allowedActions,
        candidates,
        suggestedResolution,
      })
      continue
    }

    if (item.model === "KeyResult") {
      const normSource = normalizeName(item.sourceTitle)
      const candidates: ConflictCandidate[] = destKeyResults.map((kr) => ({
        id: kr.id,
        label: kr.title,
        secondaryLabel: kr.objective?.title ?? null,
        exactNameMatch: Boolean(normSource) && normalizeName(kr.title) === normSource,
      }))
      const exactMatches = candidates.filter((c) => c.exactNameMatch)
      conflicts.push({
        conflictKey,
        model: "KeyResult",
        sourceId: item.sourceId,
        sourceTitle: item.sourceTitle,
        vias: item.vias,
        allowedActions: ["map", "drop"],
        candidates,
        suggestedResolution:
          exactMatches.length === 1 ? { conflictKey, action: "map", targetId: exactMatches[0]!.id } : null,
      })
      continue
    }

    if (item.model === "Objective") {
      const normSource = normalizeName(item.sourceTitle)
      const candidates: ConflictCandidate[] = destObjectives.map((obj) => ({
        id: obj.id,
        label: obj.title,
        secondaryLabel: obj.status,
        exactNameMatch: Boolean(normSource) && normalizeName(obj.title) === normSource,
      }))
      const exactMatches = candidates.filter((c) => c.exactNameMatch)
      conflicts.push({
        conflictKey,
        model: "Objective",
        sourceId: item.sourceId,
        sourceTitle: item.sourceTitle,
        vias: item.vias,
        allowedActions: ["map", "drop"],
        candidates,
        suggestedResolution:
          exactMatches.length === 1 ? { conflictKey, action: "map", targetId: exactMatches[0]!.id } : null,
      })
      continue
    }

    if (item.model === "ReviewRequest") {
      conflicts.push({
        conflictKey,
        model: "ReviewRequest",
        sourceId: item.sourceId,
        sourceTitle: item.sourceTitle,
        vias: item.vias,
        allowedActions: ["drop"],
        candidates: [],
        suggestedResolution: { conflictKey, action: "drop" },
      })
      continue
    }

    if (item.model === "CustomFieldDefinition") {
      const sourceSchema = fieldSchemaById.get(item.sourceId) ?? null
      const fieldValues = valuesByFieldId.get(item.sourceId) ?? []
      const usedSet = new Set<string>()
      for (const val of fieldValues) {
        for (const opt of toStoredOptionValues(val)) usedSet.add(opt)
      }
      const usedOptionValues = [...usedSet].sort()

      const sourceName = sourceSchema?.name ?? item.sourceTitle
      const normSourceName = normalizeName(sourceName)
      const sameObjectTypeDest = sourceSchema
        ? destFields.filter((f) => f.objectType === sourceSchema.objectType)
        : destFields

      let nameCollisionFieldId: string | null = null
      const candidates: ConflictCandidate[] = []

      for (const destField of sameObjectTypeDest) {
        const exactNameMatch = Boolean(normSourceName) && normalizeName(destField.name) === normSourceName
        if (exactNameMatch && !nameCollisionFieldId) nameCollisionFieldId = destField.id

        const destUsesShared = Boolean(destField.sharedOptionSetId)
        let compatibility: CustomFieldCandidateCompatibility

        if (sourceSchema && destField.fieldType !== sourceSchema.fieldType) {
          compatibility = {
            status: "TYPE_MISMATCH",
            canMap: false,
            expectedFieldType: sourceSchema.fieldType,
            actualFieldType: destField.fieldType,
            missingOptionValues: [],
            destinationUsesSharedOptionSet: destUsesShared,
          }
        } else if (supportsSharedOptionSet(destField.fieldType)) {
          const destEffective = resolveEffectiveOptions(destField)
          const offered = new Set(destEffective.map((o) => o.value))
          const missing = usedOptionValues.filter((v) => !offered.has(v))
          if (missing.length > 0) {
            compatibility = {
              status: "MISSING_OPTIONS",
              canMap: true,
              missingOptionValues: missing,
              destinationUsesSharedOptionSet: destUsesShared,
              requiresOptionMergePolicy: true,
            }
          } else {
            compatibility = {
              status: "COMPATIBLE",
              canMap: true,
              missingOptionValues: [],
              destinationUsesSharedOptionSet: destUsesShared,
            }
          }
        } else {
          compatibility = {
            status: "COMPATIBLE",
            canMap: true,
            missingOptionValues: [],
            destinationUsesSharedOptionSet: destUsesShared,
          }
        }

        candidates.push({
          id: destField.id,
          label: destField.name,
          secondaryLabel: `${destField.objectType} · ${destField.fieldType}${destField.sharedOptionSet ? ` (${destField.sharedOptionSet.name})` : ""}`,
          exactNameMatch,
          customFieldCompatibility: compatibility,
        })
      }

      // Check SharedFieldOptionSet name collision when source field uses a shared option set.
      let sharedOptionSetCollision: SharedOptionSetCollisionAnalysis | null = null
      if (sourceSchema?.sharedOptionSet) {
        const srcSet = sourceSchema.sharedOptionSet
        const existingSet = destOptionSetByNormName.get(normalizeName(srcSet.name)) ?? null
        if (existingSet) {
          const existingOpts = parseSelectOptions(existingSet.options)
          const offered = new Set(existingOpts.map((o) => o.value))
          const missingFromSet = usedOptionValues.filter((v) => !offered.has(v))
          const allowedPolicies: SharedOptionSetCreatePolicy[] =
            missingFromSet.length === 0
              ? ["reuse_existing", "create_renamed", "detach_local"]
              : ["reuse_and_append", "create_renamed", "detach_local"]
          sharedOptionSetCollision = {
            sourceSetId: srcSet.id,
            sourceSetName: srcSet.name,
            existingSetId: existingSet.id,
            existingSetName: existingSet.name,
            missingOptionValues: missingFromSet,
            requiresPolicy: true,
            allowedPolicies,
          }
        }
      }

      const allowedActions: OpportunityImportAction[] = sourceSchema ? ["map", "create", "drop"] : ["map", "drop"]
      if (!sourceSchema) {
        warnings.push(
          `CustomFieldDefinition ${item.sourceId} has no schema descriptor in bundle manifest; only map or drop is allowed.`,
        )
      }

      // Only auto-suggest when unambiguous AND fully compatible (never on TYPE_MISMATCH or MISSING_OPTIONS).
      const exactCompatible = candidates.filter(
        (c) => c.exactNameMatch && c.customFieldCompatibility?.status === "COMPATIBLE",
      )
      const suggestedResolution: OpportunityImportResolution | null =
        exactCompatible.length === 1
          ? { conflictKey, action: "map", targetId: exactCompatible[0]!.id }
          : sourceSchema && !nameCollisionFieldId && !sharedOptionSetCollision
            ? { conflictKey, action: "create" }
            : null

      conflicts.push({
        conflictKey,
        model: "CustomFieldDefinition",
        sourceId: item.sourceId,
        sourceTitle: sourceName,
        vias: item.vias,
        allowedActions,
        candidates,
        customFieldAnalysis: {
          sourceSchema,
          valueCount: fieldValues.length,
          usedOptionValues,
          nameCollisionFieldId,
          sharedOptionSetCollision,
        },
        suggestedResolution,
      })
    }
  }

  const missingSlotCount = manifest.blobs.filter((b) => b.status === "MISSING").length
  const skippedExternalCount = manifest.blobs.filter((b) => b.status === "SKIPPED_EXTERNAL").length

  return {
    destinationWorkspaceId,
    source: manifest.source,
    willCreate: { ...manifest.counts },
    blobsToTransfer: {
      packedSlotCount: manifest.integrity.packedBlobCount,
      uniqueBlobCount: manifest.integrity.uniqueBlobCount,
      totalBytes: manifest.integrity.totalPackedBlobBytes,
      missingSlotCount,
      skippedExternalCount,
    },
    conflicts,
    canCommitWithoutResolutions: conflicts.length === 0,
    referencingTaskCount: manifest.referencingTaskCount,
    warnings,
  }
}

/**
 * Commits a verified scoped Opportunity bundle into an existing destination workspace after
 * verifying that EVERY out-of-scope and custom-field conflict has an explicit, valid resolution.
 *
 * Blobs are staged and byte-verified before the DB transaction so any storage failure leaves
 * zero partial rows in Postgres.
 */
export async function commitOpportunityBundleImport(
  prisma: AppPrismaClient,
  destinationWorkspaceId: string,
  bundleBytes: Uint8Array,
  options: CommitOpportunityImportOptions,
): Promise<OpportunityImportReport> {
  const { manifest } = verifyScopedOpportunityBundle(bundleBytes)
  const plan = await planOpportunityBundleImport(prisma, destinationWorkspaceId, bundleBytes)

  const destWorkspace = await prisma.workspace.findFirst({
    where: { id: destinationWorkspaceId, organizationId: options.organizationId },
    select: { id: true, organizationId: true },
  })
  if (!destWorkspace) {
    throw new OpportunityImportError(
      "DESTINATION_WORKSPACE_NOT_FOUND",
      `Destination workspace ${destinationWorkspaceId} not found in organization ${options.organizationId}`,
    )
  }

  // ---- 1. Fail-closed validation of EVERY required conflict resolution ----
  const resolutionByKey = new Map<string, OpportunityImportResolution>()
  for (const res of options.resolutions) {
    if (resolutionByKey.has(res.conflictKey)) {
      throw new OpportunityImportError("INVALID_RESOLUTION", `Duplicate resolution supplied for ${res.conflictKey}`, {
        conflictKey: res.conflictKey,
      })
    }
    resolutionByKey.set(res.conflictKey, res)
  }

  const missingKeys: string[] = []
  for (const conflict of plan.conflicts) {
    if (!resolutionByKey.has(conflict.conflictKey)) missingKeys.push(conflict.conflictKey)
  }
  if (missingKeys.length > 0) {
    throw new OpportunityImportError(
      "UNRESOLVED_CONFLICTS",
      `Cannot commit import with ${missingKeys.length} unresolved conflict(s): ${missingKeys.join(", ")}`,
      { missingConflictKeys: missingKeys },
    )
  }

  for (const conflict of plan.conflicts) {
    const res = resolutionByKey.get(conflict.conflictKey)!
    if (!conflict.allowedActions.includes(res.action)) {
      throw new OpportunityImportError(
        "INVALID_RESOLUTION",
        `Action "${res.action}" is not allowed for ${conflict.conflictKey} (allowed: ${conflict.allowedActions.join(", ")})`,
        { conflictKey: conflict.conflictKey, action: res.action, allowedActions: conflict.allowedActions },
      )
    }

    if (res.action === "map") {
      if (!res.targetId) {
        throw new OpportunityImportError("INVALID_RESOLUTION", `Resolution for ${conflict.conflictKey} requires targetId`, {
          conflictKey: conflict.conflictKey,
        })
      }
      const candidate = conflict.candidates.find((c) => c.id === res.targetId)
      if (!candidate) {
        throw new OpportunityImportError(
          "INVALID_RESOLUTION",
          `Target ${res.targetId} for ${conflict.conflictKey} does not exist in destination workspace`,
          { conflictKey: conflict.conflictKey, targetId: res.targetId },
        )
      }
      if (conflict.model === "CustomFieldDefinition" && candidate.customFieldCompatibility) {
        const compat = candidate.customFieldCompatibility
        if (!compat.canMap) {
          throw new OpportunityImportError(
            "CUSTOM_FIELD_INCOMPATIBLE",
            `Cannot map ${conflict.conflictKey} (${compat.expectedFieldType}) to ${candidate.id} (${compat.actualFieldType})`,
            { conflictKey: conflict.conflictKey, targetId: candidate.id, compatibility: compat },
          )
        }
        if (compat.status === "MISSING_OPTIONS" && !res.optionMergePolicy) {
          throw new OpportunityImportError(
            "CUSTOM_FIELD_OPTIONS_CONFLICT",
            `Mapping ${conflict.conflictKey} to ${candidate.id} requires optionMergePolicy ("append_missing" or "keep_as_stale") for missing option values: ${compat.missingOptionValues.join(", ")}`,
            { conflictKey: conflict.conflictKey, targetId: candidate.id, missingOptionValues: compat.missingOptionValues },
          )
        }
      }
    }

    if (res.action === "create" && conflict.model === "CustomFieldDefinition") {
      const analysis = conflict.customFieldAnalysis
      if (!analysis?.sourceSchema) {
        throw new OpportunityImportError(
          "CUSTOM_FIELD_SCHEMA_MISSING",
          `Cannot create ${conflict.conflictKey}: bundle manifest does not include its schema descriptor`,
          { conflictKey: conflict.conflictKey },
        )
      }
      const desiredName = (res.renameTo ?? analysis.sourceSchema.name).trim()
      if (!desiredName) {
        throw new OpportunityImportError("INVALID_RESOLUTION", `Field name cannot be blank for ${conflict.conflictKey}`, {
          conflictKey: conflict.conflictKey,
        })
      }
      const collidesWithExisting = conflict.candidates.some((c) => normalizeName(c.label) === normalizeName(desiredName))
      if (collidesWithExisting) {
        throw new OpportunityImportError(
          "CUSTOM_FIELD_NAME_CONFLICT",
          `Destination workspace already has a ${analysis.sourceSchema.objectType} field named "${desiredName}"; map to it or supply renameTo`,
          { conflictKey: conflict.conflictKey, name: desiredName },
        )
      }
      const setCollision = analysis.sharedOptionSetCollision
      if (setCollision) {
        if (!res.sharedOptionSetPolicy || !setCollision.allowedPolicies.includes(res.sharedOptionSetPolicy)) {
          throw new OpportunityImportError(
            "SHARED_OPTION_SET_CONFLICT",
            `SharedFieldOptionSet "${setCollision.sourceSetName}" already exists at destination; specify sharedOptionSetPolicy (${setCollision.allowedPolicies.join(" | ")})`,
            { conflictKey: conflict.conflictKey, setCollision },
          )
        }
        if (res.sharedOptionSetPolicy === "create_renamed") {
          const renamed = (res.sharedOptionSetRenameTo ?? "").trim()
          if (!renamed || normalizeName(renamed) === normalizeName(setCollision.existingSetName)) {
            throw new OpportunityImportError(
              "SHARED_OPTION_SET_CONFLICT",
              `sharedOptionSetPolicy "create_renamed" requires a distinct sharedOptionSetRenameTo for ${conflict.conflictKey}`,
              { conflictKey: conflict.conflictKey },
            )
          }
        }
      }
    }
  }

  // ---- 2. Pre-generate fresh destination UUIDs for every imported entity ----
  const sourceModels = [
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
  ] as const

  const rowsByModel = new Map<string, Record<string, unknown>[]>()
  const idMap = new Map<string, string>()
  for (const model of sourceModels) {
    const rawRows = readScopedBundleRows(bundleBytes, model)
    const decoded = rawRows.map((r) => decodeRow(model, r))
    rowsByModel.set(model, decoded)
    for (const row of decoded) {
      if (typeof row.id === "string" && !idMap.has(row.id)) {
        idMap.set(row.id, randomUUID())
      }
    }
  }

  const oppRows = rowsByModel.get("Opportunity") ?? []
  if (oppRows.length !== 1) {
    throw new OpportunityImportError(
      "INVALID_RESOLUTION",
      `Scoped Opportunity bundle must contain exactly 1 Opportunity row (found ${oppRows.length})`,
    )
  }

  // ---- 3. Stage & verify all PACKED blobs into destination storage BEFORE writing DB rows ----
  const reader = new BundleReader(bundleBytes)
  const revisionBlobPathMap = new Map<string, { blobPathname?: string; thumbnailPathname?: string }>()
  const docImageUrlBySha = new Map<string, string>()
  const uploadedWithoutJournal: string[] = []
  let transferredSlotCount = 0
  const transferredDigests = new Set<string>()

  const stageOneBlob = async (entry: ScopedBlobManifestEntry, destLogical: string) => {
    if (!entry.archivePath || !entry.sha256) return
    const bytes = reader.read(entry.archivePath)
    if (!bytes || sha256Hex(bytes) !== entry.sha256) {
      throw new OpportunityImportError("BLOB_VERIFICATION_FAILED", `Packed blob ${entry.blobRefId} failed verification`)
    }
    const contentType = entry.mimeType ?? "application/octet-stream"
    if (options.journal) {
      const physical = await options.journal.reserve("artifact", destLogical, bytes)
      const put = await options.blobs.artifact.put(physical, bytes, contentType, { overwrite: false })
      const readBack = await options.blobs.artifact.get(physical)
      if (put.pathname !== physical || !readBack || !Buffer.from(bytes).equals(readBack)) {
        throw new OpportunityImportError(
          "BLOB_VERIFICATION_FAILED",
          `Destination storage verification failed for ${entry.blobRefId}`,
          { blobRefId: entry.blobRefId },
        )
      }
      await options.journal.verify("artifact", destLogical, physical)
    } else {
      const put = await options.blobs.artifact.put(destLogical, bytes, contentType, { overwrite: false })
      const readBack = await options.blobs.artifact.get(destLogical)
      if (!readBack || !Buffer.from(bytes).equals(readBack)) {
        throw new OpportunityImportError(
          "BLOB_VERIFICATION_FAILED",
          `Destination storage verification failed for ${entry.blobRefId}`,
          { blobRefId: entry.blobRefId },
        )
      }
      if (put.created !== false) uploadedWithoutJournal.push(destLogical)
    }
    transferredSlotCount++
    transferredDigests.add(entry.sha256)
  }

  try {
    for (const entry of manifest.blobs) {
      if (entry.status !== "PACKED" || !entry.sha256) continue

      if (entry.sourceEntityType === "ArtifactRevision") {
        const newRevId = idMap.get(entry.sourceEntityId)
        const newArtifactId = entry.parentEntityId ? idMap.get(entry.parentEntityId) : undefined
        if (!newRevId || !newArtifactId) continue
        const filename = safeBaseFilename(
          entry.originalFilename,
          entry.logicalKind === "ARTIFACT_THUMBNAIL" ? "thumbnail.png" : "index.html",
        )
        const destLogical = `artifacts/${destWorkspace.id}/${newArtifactId}/${newRevId}-${filename}`
        await stageOneBlob(entry, destLogical)
        const slots = revisionBlobPathMap.get(entry.sourceEntityId) ?? {}
        if (entry.originalSlot === "thumbnailPathname") slots.thumbnailPathname = destLogical
        else slots.blobPathname = destLogical
        revisionBlobPathMap.set(entry.sourceEntityId, slots)
      } else if (entry.logicalKind === "DOC_IMAGE") {
        let destUrl = docImageUrlBySha.get(entry.sha256)
        if (!destUrl) {
          const ext = safeFileExtension(entry.originalFilename, "png")
          const destImageName = `${randomUUID()}.${ext}`
          const destLogical = docImagePathname(destWorkspace.id, destImageName)
          await stageOneBlob(entry, destLogical)
          destUrl = `/api/docs/images/${destWorkspace.id}/${destImageName}`
          docImageUrlBySha.set(entry.sha256, destUrl)
        }
      }
    }
  } catch (error) {
    for (const path of uploadedWithoutJournal) {
      await options.blobs.artifact.del(path).catch(() => undefined)
    }
    throw error
  }

  const rewritePortableText = (text: string | null | undefined): string | null => {
    if (text === null || text === undefined) return null
    let out = text
    for (const [digest, destUrl] of docImageUrlBySha) {
      out = out.split(`${SCOPED_BLOB_PLACEHOLDER_PREFIX}${digest}`).join(destUrl)
    }
    for (const [oldId, newId] of idMap) {
      if (out.includes(oldId)) out = out.split(oldId).join(newId)
    }
    return out
  }

  // ---- 4. Transactional DB commit with fresh IDs, work-item sequences, and explicit resolutions ----
  const warnings = [...plan.warnings]
  const appliedResolutions: AppliedResolutionRecord[] = []
  const createdCounts: Record<string, number> = {}

  const { rootOpportunityId, rootDisplayId } = await withSequenceTransaction(prisma, async (tx: AppTransactionClient) => {
    const authWorkspace = await tx.workspace.findFirst({
      where: { id: destinationWorkspaceId, organizationId: options.organizationId },
      select: { id: true, organizationId: true },
    })
    if (!authWorkspace) {
      throw new OpportunityImportError(
        "DESTINATION_WORKSPACE_NOT_FOUND",
        `Destination workspace ${destinationWorkspaceId} not found in organization ${options.organizationId}`,
      )
    }

    // Match bundle users by email inside destination organization; fall back to importerUserId.
    const userMap = new Map<string, string>()
    if (manifest.users.length > 0) {
      const emails = [...new Set(manifest.users.map((u) => u.email.toLowerCase()))]
      const orgMembers = await tx.organizationMember.findMany({
        where: { organizationId: authWorkspace.organizationId },
        include: { user: { select: { id: true, email: true } } },
      })
      const memberByEmail = new Map(orgMembers.map((m) => [m.user.email.toLowerCase(), m.user.id]))
      for (const u of manifest.users) {
        const matched = memberByEmail.get(u.email.toLowerCase())
        if (matched && emails.includes(u.email.toLowerCase())) userMap.set(u.id, matched)
      }
    }
    const remapUserId = (oldUserId: unknown): string | null => {
      if (typeof oldUserId !== "string" || !oldUserId) return null
      return userMap.get(oldUserId) ?? options.importerUserId
    }

    // Org-level ScoringModel eligibility: only retain models belonging to destination org.
    const validScoringModelIds = new Set<string>()
    const sameOrgModelIds = manifest.scoringModels
      .filter((m) => m.organizationId === authWorkspace.organizationId)
      .map((m) => m.id)
    if (sameOrgModelIds.length > 0) {
      const found = await tx.scoringModel.findMany({
        where: { id: { in: sameOrgModelIds }, organizationId: authWorkspace.organizationId },
        select: { id: true },
      })
      for (const m of found) validScoringModelIds.add(m.id)
    }

    // Apply out-of-scope resolutions for Squad, CustomFieldDefinition (+ SharedFieldOptionSet), KR, Objective, ReviewRequest.
    const squadIdMap = new Map<string, string | null>()
    const fieldIdMap = new Map<string, string | null>()
    const keyResultIdMap = new Map<string, string | null>()
    const objectiveIdMap = new Map<string, string | null>()

    for (const conflict of plan.conflicts) {
      const res = resolutionByKey.get(conflict.conflictKey)!

      if (conflict.model === "Squad") {
        if (res.action === "drop") {
          squadIdMap.set(conflict.sourceId, null)
          appliedResolutions.push({
            conflictKey: conflict.conflictKey,
            model: "Squad",
            sourceId: conflict.sourceId,
            action: "drop",
            destinationId: null,
            detail: "Dropped source Squad assignment",
          })
        } else if (res.action === "map") {
          squadIdMap.set(conflict.sourceId, res.targetId!)
          appliedResolutions.push({
            conflictKey: conflict.conflictKey,
            model: "Squad",
            sourceId: conflict.sourceId,
            action: "map",
            destinationId: res.targetId!,
            detail: "Mapped to existing destination Squad",
          })
        } else {
          const squadSchema = (manifest.squadSchemas ?? []).find((s) => s.id === conflict.sourceId)
          const createdSquad = await tx.squad.create({
            data: {
              workspaceId: authWorkspace.id,
              name: (res.renameTo ?? squadSchema?.name ?? conflict.sourceTitle ?? "Imported Squad").trim(),
              color: squadSchema?.color ?? "#6366f1",
              createdById: options.importerUserId,
              updatedById: options.importerUserId,
              source: "UI",
            },
          })
          squadIdMap.set(conflict.sourceId, createdSquad.id)
          createdCounts.Squad = (createdCounts.Squad ?? 0) + 1
          appliedResolutions.push({
            conflictKey: conflict.conflictKey,
            model: "Squad",
            sourceId: conflict.sourceId,
            action: "create",
            destinationId: createdSquad.id,
            detail: `Created destination Squad "${createdSquad.name}"`,
          })
        }
        continue
      }

      if (conflict.model === "KeyResult") {
        const destId = res.action === "map" ? res.targetId! : null
        keyResultIdMap.set(conflict.sourceId, destId)
        appliedResolutions.push({
          conflictKey: conflict.conflictKey,
          model: "KeyResult",
          sourceId: conflict.sourceId,
          action: res.action,
          destinationId: destId,
          detail: destId ? "Mapped to existing destination KeyResult" : "Dropped out-of-scope KeyResult link",
        })
        continue
      }

      if (conflict.model === "Objective") {
        const destId = res.action === "map" ? res.targetId! : null
        objectiveIdMap.set(conflict.sourceId, destId)
        appliedResolutions.push({
          conflictKey: conflict.conflictKey,
          model: "Objective",
          sourceId: conflict.sourceId,
          action: res.action,
          destinationId: destId,
          detail: destId ? "Mapped to existing destination Objective" : "Dropped out-of-scope Objective link",
        })
        continue
      }

      if (conflict.model === "ReviewRequest") {
        appliedResolutions.push({
          conflictKey: conflict.conflictKey,
          model: "ReviewRequest",
          sourceId: conflict.sourceId,
          action: "drop",
          destinationId: null,
          detail: "Acknowledged drop of source-workspace Decision link",
        })
        continue
      }

      if (conflict.model === "CustomFieldDefinition") {
        const analysis = conflict.customFieldAnalysis!
        if (res.action === "drop") {
          fieldIdMap.set(conflict.sourceId, null)
          appliedResolutions.push({
            conflictKey: conflict.conflictKey,
            model: "CustomFieldDefinition",
            sourceId: conflict.sourceId,
            action: "drop",
            destinationId: null,
            detail: `Dropped ${analysis.valueCount} custom field value(s)`,
          })
          continue
        }

        if (res.action === "map") {
          const targetField = await tx.customFieldDefinition.findFirst({
            where: { id: res.targetId!, workspaceId: authWorkspace.id },
            include: { sharedOptionSet: true },
          })
          if (!targetField) {
            throw new OpportunityImportError("INVALID_RESOLUTION", `Target custom field ${res.targetId} not found`)
          }
          const candidate = conflict.candidates.find((c) => c.id === res.targetId!)
          const compat = candidate?.customFieldCompatibility
          let detail = `Mapped to destination field "${targetField.name}"`

          if (compat?.status === "MISSING_OPTIONS" && res.optionMergePolicy === "append_missing") {
            const sourceOpts = analysis.sourceSchema?.options ?? []
            if (targetField.sharedOptionSet) {
              const merged = mergeMissingOptions(
                parseSelectOptions(targetField.sharedOptionSet.options),
                sourceOpts,
                compat.missingOptionValues,
              )
              await tx.sharedFieldOptionSet.update({
                where: { id: targetField.sharedOptionSet.id },
                data: {
                  options: merged as unknown as Prisma.InputJsonValue,
                  updatedAt: new Date(),
                  updatedById: options.importerUserId,
                },
              })
              detail += ` (appended ${compat.missingOptionValues.length} missing option(s) to SharedFieldOptionSet "${targetField.sharedOptionSet.name}")`
            } else {
              const merged = mergeMissingOptions(
                parseSelectOptions(targetField.options),
                sourceOpts,
                compat.missingOptionValues,
              )
              await tx.customFieldDefinition.update({
                where: { id: targetField.id },
                data: {
                  options: merged as unknown as Prisma.InputJsonValue,
                  updatedById: options.importerUserId,
                },
              })
              detail += ` (appended ${compat.missingOptionValues.length} missing option(s) to field)`
            }
          } else if (compat?.status === "MISSING_OPTIONS" && res.optionMergePolicy === "keep_as_stale") {
            detail += ` (kept ${compat.missingOptionValues.length} unoffered value(s) as stale picker options)`
          }

          fieldIdMap.set(conflict.sourceId, targetField.id)
          appliedResolutions.push({
            conflictKey: conflict.conflictKey,
            model: "CustomFieldDefinition",
            sourceId: conflict.sourceId,
            action: "map",
            destinationId: targetField.id,
            detail,
          })
          continue
        }

        // action === "create"
        const schema = analysis.sourceSchema!
        const fieldName = (res.renameTo ?? schema.name).trim()
        let destSharedSetId: string | null = null
        let localOptions: Prisma.InputJsonValue | typeof Prisma.JsonNull = Prisma.JsonNull

        if (supportsSharedOptionSet(schema.fieldType)) {
          if (schema.sharedOptionSet) {
            const collision = analysis.sharedOptionSetCollision
            if (!collision) {
              const createdSet = await tx.sharedFieldOptionSet.create({
                data: {
                  workspaceId: authWorkspace.id,
                  name: schema.sharedOptionSet.name,
                  options: normalizeSelectOptions(schema.sharedOptionSet.options) as unknown as Prisma.InputJsonValue,
                  updatedAt: new Date(),
                  createdById: options.importerUserId,
                  updatedById: options.importerUserId,
                  source: "UI",
                },
              })
              destSharedSetId = createdSet.id
              createdCounts.SharedFieldOptionSet = (createdCounts.SharedFieldOptionSet ?? 0) + 1
            } else if (res.sharedOptionSetPolicy === "reuse_existing") {
              destSharedSetId = collision.existingSetId!
            } else if (res.sharedOptionSetPolicy === "reuse_and_append") {
              const existingSet = await tx.sharedFieldOptionSet.findFirst({
                where: { id: collision.existingSetId!, workspaceId: authWorkspace.id },
              })
              if (!existingSet) {
                throw new OpportunityImportError("SHARED_OPTION_SET_CONFLICT", "Destination SharedFieldOptionSet vanished")
              }
              const merged = mergeMissingOptions(
                parseSelectOptions(existingSet.options),
                schema.sharedOptionSet.options,
                collision.missingOptionValues,
              )
              await tx.sharedFieldOptionSet.update({
                where: { id: existingSet.id },
                data: {
                  options: merged as unknown as Prisma.InputJsonValue,
                  updatedAt: new Date(),
                  updatedById: options.importerUserId,
                },
              })
              destSharedSetId = existingSet.id
            } else if (res.sharedOptionSetPolicy === "create_renamed") {
              const renamedSet = await tx.sharedFieldOptionSet.create({
                data: {
                  workspaceId: authWorkspace.id,
                  name: res.sharedOptionSetRenameTo!.trim(),
                  options: normalizeSelectOptions(schema.sharedOptionSet.options) as unknown as Prisma.InputJsonValue,
                  updatedAt: new Date(),
                  createdById: options.importerUserId,
                  updatedById: options.importerUserId,
                  source: "UI",
                },
              })
              destSharedSetId = renamedSet.id
              createdCounts.SharedFieldOptionSet = (createdCounts.SharedFieldOptionSet ?? 0) + 1
            } else {
              // detach_local
              localOptions = normalizeSelectOptions(schema.options) as unknown as Prisma.InputJsonValue
            }
          } else {
            localOptions = normalizeSelectOptions(schema.options) as unknown as Prisma.InputJsonValue
          }
        }

        const createdField = await tx.customFieldDefinition.create({
          data: {
            workspaceId: authWorkspace.id,
            objectType: schema.objectType,
            name: fieldName,
            fieldType: schema.fieldType,
            options: destSharedSetId ? Prisma.JsonNull : localOptions,
            sharedOptionSetId: destSharedSetId,
            required: schema.required,
            order: schema.order,
            createdById: options.importerUserId,
            updatedById: options.importerUserId,
            source: "UI",
          },
        })
        fieldIdMap.set(conflict.sourceId, createdField.id)
        createdCounts.CustomFieldDefinition = (createdCounts.CustomFieldDefinition ?? 0) + 1
        appliedResolutions.push({
          conflictKey: conflict.conflictKey,
          model: "CustomFieldDefinition",
          sourceId: conflict.sourceId,
          action: "create",
          destinationId: createdField.id,
          detail: `Created destination field "${createdField.name}" (${createdField.fieldType})`,
        })
      }
    }

    // Allocate fresh destination work-item numbers inline per create inside the transaction.
    const solRows = rowsByModel.get("Solution") ?? []
    const asmRows = rowsByModel.get("Assumption") ?? []
    const expRows = rowsByModel.get("Experiment") ?? []
    const docRows = rowsByModel.get("Doc") ?? []
    const artRows = rowsByModel.get("Artifact") ?? []

    // 1. Opportunity
    const srcOpp = oppRows[0]!
    const newOppId = idMap.get(String(srcOpp.id))!
    const destSquadId = typeof srcOpp.squadId === "string" ? (squadIdMap.get(srcOpp.squadId) ?? null) : null
    const createdOpportunity = await tx.opportunity.create({
      data: {
        id: newOppId,
        workspaceId: authWorkspace.id,
        squadId: destSquadId,
        title: String(srcOpp.title),
        description: rewritePortableText(srcOpp.description as string | null | undefined),
        customerSegment: (srcOpp.customerSegment as string | null | undefined) ?? null,
        status: typeof srcOpp.status === "string" ? srcOpp.status : "EXPLORING",
        sortOrder: typeof srcOpp.sortOrder === "number" ? srcOpp.sortOrder : 0,
        createdById: remapUserId(srcOpp.createdById),
        updatedById: remapUserId(srcOpp.updatedById),
        source: typeof srcOpp.source === "string" ? srcOpp.source : "UI",
        ...(await allocateOneSeq(tx, authWorkspace.id, "opportunity")),
      },
    })
    createdCounts.Opportunity = 1

    // 2. Solutions (explicit literal data with workspaceId derived from createdOpportunity.workspaceId)
    for (const row of solRows) {
      const newId = idMap.get(String(row.id))!
      await tx.solution.create({
        data: {
          id: newId,
          workspaceId: createdOpportunity.workspaceId,
          opportunityId: createdOpportunity.id,
          title: String(row.title),
          description: rewritePortableText(row.description as string | null | undefined),
          status: typeof row.status === "string" ? row.status : "IDEA",
          sortOrder: typeof row.sortOrder === "number" ? row.sortOrder : 0,
          createdById: remapUserId(row.createdById),
          updatedById: remapUserId(row.updatedById),
          source: typeof row.source === "string" ? row.source : "UI",
          ...(await allocateOneSeq(tx, authWorkspace.id, "solution")),
        },
      })
    }
    createdCounts.Solution = solRows.length

    // 3. Assumptions
    for (const row of asmRows) {
      await tx.assumption.create({
        data: {
          id: idMap.get(String(row.id))!,
          workspaceId: authWorkspace.id,
          solutionId: idMap.get(String(row.solutionId))!,
          title: String(row.title),
          description: rewritePortableText(row.description as string | null | undefined),
          riskLevel: typeof row.riskLevel === "string" ? row.riskLevel : "MEDIUM",
          status: typeof row.status === "string" ? row.status : "UNTESTED",
          createdById: remapUserId(row.createdById),
          updatedById: remapUserId(row.updatedById),
          source: typeof row.source === "string" ? row.source : "UI",
          ...(await allocateOneSeq(tx, authWorkspace.id, "assumption")),
        },
      })
    }
    createdCounts.Assumption = asmRows.length

    // 4. Experiments
    for (const row of expRows) {
      await tx.experiment.create({
        data: {
          id: idMap.get(String(row.id))!,
          workspaceId: authWorkspace.id,
          assumptionId: row.assumptionId ? (idMap.get(String(row.assumptionId)) ?? null) : null,
          squadId: null,
          title: String(row.title),
          hypothesis: String(row.hypothesis),
          method: String(row.method),
          killCondition: String(row.killCondition),
          status: typeof row.status === "string" ? row.status : "DESIGNING",
          conclusion: (row.conclusion as string | null | undefined) ?? null,
          conclusionReason: (row.conclusionReason as string | null | undefined) ?? null,
          startDate: row.startDate instanceof Date ? row.startDate : null,
          endDate: row.endDate instanceof Date ? row.endDate : null,
          createdById: remapUserId(row.createdById),
          updatedById: remapUserId(row.updatedById),
          source: typeof row.source === "string" ? row.source : "UI",
          ...(await allocateOneSeq(tx, authWorkspace.id, "experiment")),
        },
      })
    }
    createdCounts.Experiment = expRows.length

    // 5. ExperimentResults
    const expResultRows = rowsByModel.get("ExperimentResult") ?? []
    for (const row of expResultRows) {
      await tx.experimentResult.create({
        data: {
          id: idMap.get(String(row.id))!,
          experimentId: idMap.get(String(row.experimentId))!,
          note: String(row.note),
          metric: (row.metric as string | null | undefined) ?? null,
          value: typeof row.value === "number" ? row.value : null,
        },
      })
    }
    createdCounts.ExperimentResult = expResultRows.length

    // 6. Evidence
    const evidenceRows = rowsByModel.get("Evidence") ?? []
    for (const row of evidenceRows) {
      await tx.evidence.create({
        data: {
          id: idMap.get(String(row.id))!,
          workspaceId: authWorkspace.id,
          sourceType: String(row.sourceType),
          excerpt: String(row.excerpt),
          sourceUrl: (row.sourceUrl as string | null | undefined) ?? null,
          confidence: typeof row.confidence === "string" ? row.confidence : "medium",
          opportunityId: row.opportunityId ? (idMap.get(String(row.opportunityId)) ?? null) : null,
          solutionId: row.solutionId ? (idMap.get(String(row.solutionId)) ?? null) : null,
          assumptionId: row.assumptionId ? (idMap.get(String(row.assumptionId)) ?? null) : null,
        },
      })
    }
    createdCounts.Evidence = evidenceRows.length

    // 7. SolutionComments
    const commentRows = rowsByModel.get("SolutionComment") ?? []
    for (const row of commentRows) {
      await tx.solutionComment.create({
        data: {
          id: idMap.get(String(row.id))!,
          solutionId: idMap.get(String(row.solutionId))!,
          commentType: typeof row.commentType === "string" ? row.commentType : "COMMENT",
          body: rewritePortableText(String(row.body)) ?? "",
          authorName: String(row.authorName),
          authorType: typeof row.authorType === "string" ? row.authorType : "HUMAN",
          source: typeof row.source === "string" ? row.source : "UI",
          planStatus: typeof row.planStatus === "string" ? row.planStatus : "PENDING",
        },
      })
    }
    createdCounts.SolutionComment = commentRows.length

    // 8. OpportunityScore & SolutionScore (only kept when ScoringModel belongs to destination org)
    let oppScoreCreated = 0
    for (const row of rowsByModel.get("OpportunityScore") ?? []) {
      const modelId = String(row.scoringModelId)
      if (!validScoringModelIds.has(modelId)) {
        warnings.push(`Skipped OpportunityScore: scoring model ${modelId} belongs to another organization`)
        continue
      }
      await tx.opportunityScore.create({
        data: {
          id: idMap.get(String(row.id))!,
          opportunityId: createdOpportunity.id,
          scoringModelId: modelId,
          modelVersion: Number(row.modelVersion),
          formulaSnapshot: toJsonInput(row.formulaSnapshot),
          rawValues: toJsonInput(row.rawValues),
          rawScore: Number(row.rawScore),
          normalizedScore: Number(row.normalizedScore),
          scoredAt: row.scoredAt instanceof Date ? row.scoredAt : new Date(),
          scoredByUserId: remapUserId(row.scoredByUserId),
        },
      })
      oppScoreCreated++
    }
    createdCounts.OpportunityScore = oppScoreCreated

    let solScoreCreated = 0
    for (const row of rowsByModel.get("SolutionScore") ?? []) {
      const modelId = String(row.scoringModelId)
      if (!validScoringModelIds.has(modelId)) {
        warnings.push(`Skipped SolutionScore: scoring model ${modelId} belongs to another organization`)
        continue
      }
      await tx.solutionScore.create({
        data: {
          id: idMap.get(String(row.id))!,
          solutionId: idMap.get(String(row.solutionId))!,
          scoringModelId: modelId,
          modelVersion: Number(row.modelVersion),
          formulaSnapshot: toJsonInput(row.formulaSnapshot),
          rawValues: toJsonInput(row.rawValues),
          rawScore: Number(row.rawScore),
          normalizedScore: Number(row.normalizedScore),
          scoredAt: row.scoredAt instanceof Date ? row.scoredAt : new Date(),
          scoredByUserId: remapUserId(row.scoredByUserId),
        },
      })
      solScoreCreated++
    }
    createdCounts.SolutionScore = solScoreCreated

    // 9. Docs & DocVersions (rewriting portable compass-blob://<sha256> links to destination URLs)
    const includedDocIdSet = new Set(docRows.map((d) => String(d.id)))
    for (const row of docRows) {
      const parentId =
        typeof row.parentId === "string" && includedDocIdSet.has(row.parentId) ? (idMap.get(row.parentId) ?? null) : null
      await tx.doc.create({
        data: {
          id: idMap.get(String(row.id))!,
          workspaceId: authWorkspace.id,
          parentId,
          title: String(row.title),
          content: rewritePortableText(row.content as string | null | undefined),
          metadata: toNullableJsonInput(row.metadata),
          icon: (row.icon as string | null | undefined) ?? null,
          sortOrder: typeof row.sortOrder === "number" ? row.sortOrder : 0,
          docType: typeof row.docType === "string" ? row.docType : "STANDARD",
          kind: (row.kind as string | null | undefined) ?? null,
          createdById: remapUserId(row.createdById),
          updatedById: remapUserId(row.updatedById),
          source: typeof row.source === "string" ? row.source : "UI",
          ...(await allocateOneSeq(tx, authWorkspace.id, "doc")),
        },
      })
    }
    createdCounts.Doc = docRows.length

    const docVersionRows = rowsByModel.get("DocVersion") ?? []
    for (const row of docVersionRows) {
      await tx.docVersion.create({
        data: {
          id: idMap.get(String(row.id))!,
          docId: idMap.get(String(row.docId))!,
          title: String(row.title),
          content: rewritePortableText(row.content as string | null | undefined),
          metadata: toNullableJsonInput(row.metadata),
          icon: (row.icon as string | null | undefined) ?? null,
          label: (row.label as string | null | undefined) ?? null,
          versionNumber: typeof row.versionNumber === "number" ? row.versionNumber : null,
          createdById: remapUserId(row.createdById),
          createdByName: (row.createdByName as string | null | undefined) ?? null,
        },
      })
    }
    createdCounts.DocVersion = docVersionRows.length

    // 10. Artifacts & ArtifactRevisions (currentRevisionId updated after revisions exist)
    const artifactCurrentRevUpdates: Array<{ artifactId: string; revisionId: string }> = []
    for (const row of artRows) {
      const newArtId = idMap.get(String(row.id))!
      await tx.artifact.create({
        data: {
          id: newArtId,
          workspaceId: authWorkspace.id,
          title: String(row.title),
          description: rewritePortableText(row.description as string | null | undefined),
          sourceType: String(row.sourceType),
          v0ChatId: (row.v0ChatId as string | null | undefined) ?? null,
          kind: (row.kind as string | null | undefined) ?? null,
          status: typeof row.status === "string" ? row.status : "ACTIVE",
          currentRevisionId: null,
          createdById: remapUserId(row.createdById),
          updatedById: remapUserId(row.updatedById),
          source: typeof row.source === "string" ? row.source : "UI",
          ...(await allocateOneSeq(tx, authWorkspace.id, "artifact")),
        },
      })
      if (typeof row.currentRevisionId === "string" && idMap.has(row.currentRevisionId)) {
        artifactCurrentRevUpdates.push({ artifactId: newArtId, revisionId: idMap.get(row.currentRevisionId)! })
      }
    }
    createdCounts.Artifact = artRows.length

    const revRows = rowsByModel.get("ArtifactRevision") ?? []
    for (const row of revRows) {
      const srcRevId = String(row.id)
      const staged = revisionBlobPathMap.get(srcRevId)
      await tx.artifactRevision.create({
        data: {
          id: idMap.get(srcRevId)!,
          artifactId: idMap.get(String(row.artifactId))!,
          revisionNumber: Number(row.revisionNumber),
          blobPathname: staged?.blobPathname ?? null,
          filename: (row.filename as string | null | undefined) ?? null,
          mimeType: (row.mimeType as string | null | undefined) ?? null,
          byteSize: typeof row.byteSize === "number" ? row.byteSize : null,
          sha256: (row.sha256 as string | null | undefined) ?? null,
          externalUrl: (row.externalUrl as string | null | undefined) ?? null,
          v0VersionId: (row.v0VersionId as string | null | undefined) ?? null,
          createdById: remapUserId(row.createdById),
          source: typeof row.source === "string" ? row.source : "UI",
          thumbnailPathname: staged?.thumbnailPathname ?? null,
          thumbnailMimeType: (row.thumbnailMimeType as string | null | undefined) ?? null,
          thumbnailByteSize: typeof row.thumbnailByteSize === "number" ? row.thumbnailByteSize : null,
          thumbnailWidth: typeof row.thumbnailWidth === "number" ? row.thumbnailWidth : null,
          thumbnailHeight: typeof row.thumbnailHeight === "number" ? row.thumbnailHeight : null,
          thumbnailCapturedAt: row.thumbnailCapturedAt instanceof Date ? row.thumbnailCapturedAt : null,
          thumbnailSourceUrl: (row.thumbnailSourceUrl as string | null | undefined) ?? null,
        },
      })
    }
    for (const upd of artifactCurrentRevUpdates) {
      await tx.artifact.update({ where: { id: upd.artifactId }, data: { currentRevisionId: upd.revisionId } })
    }
    createdCounts.ArtifactRevision = revRows.length

    // 11. CustomFieldValues (respecting ASM-12 map / create / drop resolutions)
    let cfValuesCreated = 0
    for (const row of rowsByModel.get("CustomFieldValue") ?? []) {
      const destFieldId = fieldIdMap.get(String(row.fieldId))
      const destObjectId = idMap.get(String(row.objectId))
      if (!destFieldId || !destObjectId) continue
      await tx.customFieldValue.create({
        data: {
          id: idMap.get(String(row.id))!,
          fieldId: destFieldId,
          objectId: destObjectId,
          value: toJsonInput(row.value),
        },
      })
      cfValuesCreated++
    }
    createdCounts.CustomFieldValue = cfValuesCreated

    // 12. In-scope EntityLinks + resolved out-of-scope KR / Objective links (ASM-14)
    let linksCreated = 0
    const createdLinkPairs = new Set<string>()
    const createLinkOnce = async (linkType: string, fromType: string, fromId: string, toType: string, toId: string, attrs?: string | null) => {
      const pairKey = `${fromId}:${linkType}:${toId}`
      if (createdLinkPairs.has(pairKey)) return
      createdLinkPairs.add(pairKey)
      await tx.entityLink.create({
        data: {
          workspaceId: authWorkspace.id,
          linkType,
          fromType,
          fromId,
          toType,
          toId,
          attrs: attrs ?? null,
          createdById: options.importerUserId,
          source: "UI",
        },
      })
      linksCreated++
    }

    for (const row of rowsByModel.get("EntityLink") ?? []) {
      const newFrom = idMap.get(String(row.fromId))
      const newTo = idMap.get(String(row.toId))
      if (!newFrom || !newTo) continue
      await createLinkOnce(
        String(row.linkType),
        String(row.fromType),
        newFrom,
        String(row.toType),
        newTo,
        (row.attrs as string | null | undefined) ?? null,
      )
    }

    // Re-create mapped out-of-scope KeyResult / Objective links from manifest.outOfScope.
    for (const ref of manifest.outOfScope) {
      if (ref.model === "KeyResult") {
        const destKrId = keyResultIdMap.get(ref.id)
        if (!destKrId) continue
        if (ref.via === "OPPORTUNITY_TARGETS_KEY_RESULT") {
          await createLinkOnce("OPPORTUNITY_TARGETS_KEY_RESULT", "OPPORTUNITY", createdOpportunity.id, "KEY_RESULT", destKrId)
        } else if (ref.via === "SOLUTION_TARGETS_KEY_RESULT") {
          for (const sol of solRows) {
            const newSolId = idMap.get(String(sol.id))
            if (newSolId) {
              await createLinkOnce("SOLUTION_TARGETS_KEY_RESULT", "SOLUTION", newSolId, "KEY_RESULT", destKrId)
            }
          }
        }
      } else if (ref.model === "Objective") {
        const destObjId = objectiveIdMap.get(ref.id)
        if (!destObjId) continue
        if (ref.via === "OPPORTUNITY_TARGETS_OBJECTIVE") {
          await createLinkOnce("OPPORTUNITY_TARGETS_OBJECTIVE", "OPPORTUNITY", createdOpportunity.id, "OBJECTIVE", destObjId)
        }
      }
    }
    createdCounts.EntityLink = linksCreated

    return {
      rootOpportunityId: createdOpportunity.id,
      rootDisplayId: `${createdOpportunity.seqPrefix}-${createdOpportunity.seqNumber}`,
    }
  })

  return {
    destinationWorkspaceId,
    rootOpportunityId,
    rootDisplayId,
    createdCounts,
    idMap: Object.fromEntries(idMap),
    blobsTransferred: {
      slotCount: transferredSlotCount,
      uniqueBlobCount: transferredDigests.size,
      totalBytes: manifest.integrity.totalPackedBlobBytes,
    },
    appliedResolutions,
    warnings,
  }
}
