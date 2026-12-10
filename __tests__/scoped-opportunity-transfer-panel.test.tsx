// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ScopedOpportunityTransferPanel } from "@/components/settings/scoped-opportunity-transfer-panel"
import type { OpportunityExportScope } from "@/lib/workspace-export/opportunity-export-scope"
import type { OpportunityImportPlan, OpportunityImportReport } from "@/lib/workspace-export/opportunity-import"

const mockScope: OpportunityExportScope = {
  opportunityId: "00000000-0000-0000-0000-000000000001",
  workspaceId: "00000000-0000-0000-0000-000000000099",
  included: {
    opportunityIds: ["00000000-0000-0000-0000-000000000001"],
    solutionIds: ["s1", "s2"],
    assumptionIds: ["a1"],
    experimentIds: [],
    experimentResultIds: [],
    evidenceIds: ["e1"],
    solutionCommentIds: [],
    opportunityScoreIds: [],
    solutionScoreIds: [],
    docIds: ["d1"],
    artifactIds: ["art1"],
    customFieldValueIds: ["cfv1"],
  },
  counts: { Opportunity: 1, Solution: 2, Assumption: 1, Evidence: 1, Doc: 1, Artifact: 1, CustomFieldValue: 1 },
  outOfScope: [
    { model: "KeyResult", id: "kr-src", title: "Reach 50 Active Teams", via: "OPPORTUNITY_TARGETS_KEY_RESULT" },
    { model: "CustomFieldDefinition", id: "cf-src", title: "Region", via: "CustomFieldValue.fieldId" },
  ],
  referencingTaskCount: 3,
  warnings: [],
}

const mockPlan: OpportunityImportPlan = {
  destinationWorkspaceId: "dest-ws",
  source: {
    workspaceId: "src-ws",
    organizationId: "src-org",
    slug: "src",
    name: "Src",
    rootEntityType: "OPPORTUNITY",
    rootEntityId: "00000000-0000-0000-0000-000000000001",
    rootDisplayId: "OPP-92",
  },
  willCreate: { Opportunity: 1, Solution: 2, Doc: 1, Artifact: 1, CustomFieldValue: 1 },
  blobsToTransfer: { packedSlotCount: 2, uniqueBlobCount: 2, totalBytes: 4096, missingSlotCount: 0, skippedExternalCount: 0 },
  conflicts: [
    {
      conflictKey: "KeyResult:kr-src",
      model: "KeyResult",
      sourceId: "kr-src",
      sourceTitle: "Reach 50 Active Teams",
      vias: ["OPPORTUNITY_TARGETS_KEY_RESULT"],
      allowedActions: ["map", "drop"],
      candidates: [{ id: "kr-dest", label: "50 Active Teams", secondaryLabel: "Growth", exactNameMatch: false }],
      suggestedResolution: null,
    },
    {
      conflictKey: "CustomFieldDefinition:cf-src",
      model: "CustomFieldDefinition",
      sourceId: "cf-src",
      sourceTitle: "Region",
      vias: ["CustomFieldValue.fieldId"],
      allowedActions: ["map", "create", "drop"],
      candidates: [
        {
          id: "cf-dest-incompatible",
          label: "Region (Text)",
          secondaryLabel: "OPPORTUNITY · TEXT",
          exactNameMatch: false,
          customFieldCompatibility: {
            status: "TYPE_MISMATCH",
            canMap: false,
            expectedFieldType: "MULTI_SELECT",
            actualFieldType: "TEXT",
            missingOptionValues: [],
            destinationUsesSharedOptionSet: false,
          },
        },
        {
          id: "cf-dest-region",
          label: "Region",
          secondaryLabel: "OPPORTUNITY · MULTI_SELECT",
          exactNameMatch: true,
          customFieldCompatibility: {
            status: "MISSING_OPTIONS",
            canMap: true,
            missingOptionValues: ["apac"],
            destinationUsesSharedOptionSet: true,
            requiresOptionMergePolicy: true,
          },
        },
      ],
      customFieldAnalysis: {
        sourceSchema: {
          id: "cf-src",
          name: "Region",
          objectType: "OPPORTUNITY",
          fieldType: "MULTI_SELECT",
          required: false,
          order: 0,
          options: [{ label: "APAC", value: "apac" }],
          sharedOptionSet: null,
        },
        valueCount: 1,
        usedOptionValues: ["apac"],
        nameCollisionFieldId: "cf-dest-region",
        sharedOptionSetCollision: null,
      },
      suggestedResolution: null,
    },
  ],
  canCommitWithoutResolutions: false,
  referencingTaskCount: 3,
  warnings: [],
}

const mockReport: OpportunityImportReport = {
  destinationWorkspaceId: "dest-ws",
  rootOpportunityId: "new-opp-id",
  rootDisplayId: "OPP-10",
  createdCounts: { Opportunity: 1, Solution: 2 },
  idMap: {},
  blobsTransferred: { slotCount: 2, uniqueBlobCount: 2, totalBytes: 4096 },
  appliedResolutions: [
    { conflictKey: "KeyResult:kr-src", model: "KeyResult", sourceId: "kr-src", action: "map", destinationId: "kr-dest", detail: "Mapped" },
    { conflictKey: "CustomFieldDefinition:cf-src", model: "CustomFieldDefinition", sourceId: "cf-src", action: "map", destinationId: "cf-dest-region", detail: "Mapped" },
  ],
  warnings: [],
}

describe("ScopedOpportunityTransferPanel", () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal("fetch", fetchMock)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("loads export scope preview with included counts and amber out-of-scope references", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(mockScope), { status: 200, headers: { "Content-Type": "application/json" } }),
    )

    render(
      <ScopedOpportunityTransferPanel
        orgSlug="test"
        workspaceSlug="compass"
        opportunities={[{ id: mockScope.opportunityId, title: "Selective Migration", displayId: "OPP-92" }]}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scoped-export-preview")).toBeTruthy())
    expect(screen.getByText(/2 Solutions/i)).toBeTruthy()
    expect(screen.getByTestId("scoped-export-out-of-scope").textContent).toContain("Reach 50 Active Teams")
    expect(screen.getByTestId("scoped-export-out-of-scope").textContent).toContain("Region")
    expect(screen.getByText(/3 referencing tasks/i)).toBeTruthy()
  })

  it("keeps Commit import disabled until every ASM-12 and ASM-14 conflict (including optionMergePolicy) is resolved, then commits", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify(mockScope), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(mockPlan), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(mockReport), { status: 200 }))

    render(
      <ScopedOpportunityTransferPanel
        orgSlug="test"
        workspaceSlug="compass"
        opportunities={[{ id: mockScope.opportunityId, title: "Selective Migration", displayId: "OPP-92" }]}
      />,
    )

    // Switch to Staged import tab
    fireEvent.click(screen.getByTestId("scoped-tab-import"))
    const fileInput = await screen.findByLabelText(/Scoped bundle file/i)
    const file = new File([new Uint8Array([80, 75, 3, 4])], "bundle.compass.zip", { type: "application/zip" })
    fireEvent.change(fileInput, { target: { files: [file] } })
    fireEvent.click(screen.getByTestId("scoped-import-analyze"))

    await waitFor(() => expect(screen.getByTestId("scoped-import-review")).toBeTruthy())

    const commitBtn = screen.getByTestId("scoped-import-commit") as HTMLButtonElement
    expect(commitBtn.disabled).toBe(true)

    // Resolve KeyResult conflict -> still disabled because CustomFieldDefinition is unresolved
    fireEvent.click(screen.getByTestId("action-KeyResult:kr-src-map"))
    expect(commitBtn.disabled).toBe(true)

    // Select map on CustomFieldDefinition -> selects cf-dest-region (MISSING_OPTIONS), STILL disabled until optionMergePolicy picked!
    fireEvent.click(screen.getByTestId("action-CustomFieldDefinition:cf-src-map"))
    const targetSelect = screen.getByTestId("target-CustomFieldDefinition:cf-src") as HTMLSelectElement
    const incompatibleOpt = Array.from(targetSelect.options).find((o) => o.value === "cf-dest-incompatible")!
    expect(incompatibleOpt.disabled).toBe(true)
    expect(commitBtn.disabled).toBe(true)

    // Choose optionMergePolicy -> Commit becomes enabled!
    fireEvent.change(screen.getByTestId("option-policy-CustomFieldDefinition:cf-src"), {
      target: { value: "append_missing" },
    })
    expect(commitBtn.disabled).toBe(false)

    fireEvent.click(commitBtn)
    await waitFor(() => expect(screen.getByTestId("scoped-import-complete")).toBeTruthy())
    expect(screen.getByTestId("scoped-import-complete").textContent).toContain("OPP-10")
  })
})
