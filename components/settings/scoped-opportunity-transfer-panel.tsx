"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useLabels } from "@/components/thinking-model/thinking-model-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { OpportunityExportScope } from "@/lib/workspace-export/opportunity-export-scope";
import type {
  CustomFieldOptionMergePolicy,
  OpportunityImportAction,
  OpportunityImportConflict,
  OpportunityImportPlan,
  OpportunityImportReport,
  OpportunityImportResolution,
  SharedOptionSetCreatePolicy,
} from "@/lib/workspace-export/opportunity-import";
import { SCOPED_TRANSFER_STATIC_MODEL_LABELS } from "@/lib/workspace-export/opportunity-transfer-labels";

export type ScopedOpportunityOption = {
  id: string;
  title: string;
  displayId: string | null;
};

interface Props {
  orgSlug: string;
  workspaceSlug: string;
  opportunities: ScopedOpportunityOption[];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isResolutionComplete(
  conflict: OpportunityImportConflict,
  res: OpportunityImportResolution | undefined,
): boolean {
  if (!res || !conflict.allowedActions.includes(res.action)) return false;

  if (res.action === "map") {
    if (!res.targetId) return false;
    const candidate = conflict.candidates.find((c) => c.id === res.targetId);
    if (!candidate) return false;
    if (conflict.model === "CustomFieldDefinition" && candidate.customFieldCompatibility) {
      if (!candidate.customFieldCompatibility.canMap) return false;
      if (candidate.customFieldCompatibility.status === "MISSING_OPTIONS" && !res.optionMergePolicy) {
        return false;
      }
    }
    return true;
  }

  if (res.action === "create" && conflict.model === "CustomFieldDefinition") {
    const analysis = conflict.customFieldAnalysis;
    if (!analysis?.sourceSchema) return false;
    const desiredName = (res.renameTo ?? analysis.sourceSchema.name).trim();
    if (!desiredName) return false;
    const collides = conflict.candidates.some(
      (c) => c.label.trim().toLowerCase() === desiredName.toLowerCase(),
    );
    if (collides) return false;
    const setCollision = analysis.sharedOptionSetCollision;
    if (setCollision) {
      if (!res.sharedOptionSetPolicy || !setCollision.allowedPolicies.includes(res.sharedOptionSetPolicy)) {
        return false;
      }
      if (res.sharedOptionSetPolicy === "create_renamed") {
        const renamed = (res.sharedOptionSetRenameTo ?? "").trim();
        if (!renamed || renamed.toLowerCase() === (setCollision.existingSetName ?? "").toLowerCase()) {
          return false;
        }
      }
    }
    return true;
  }

  return true;
}

/**
 * Studio Quiet scoped export & staged dry-run import panel (Phase 4, matching prototype ART-41).
 * Uses workspace thinking-model labels via `useLabels()` and fails closed until every conflict
 * has an explicit, valid resolution.
 */
export function ScopedOpportunityTransferPanel({ orgSlug, workspaceSlug, opportunities }: Props) {
  const labels = useLabels();
  const basePath = `/api/workspace-export/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceSlug)}/opportunities`;

  // ---- Tab 1: Scoped Export ----
  const [selectedOppId, setSelectedOppId] = useState<string>(opportunities[0]?.id ?? "");
  const [scopeState, setScopeState] = useState<{
    forOppId: string | null;
    scope: OpportunityExportScope | null;
    error: string | null;
  }>({ forOppId: null, scope: null, error: null });
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const scopeLoading = Boolean(selectedOppId) && scopeState.forOppId !== selectedOppId;
  const scope = selectedOppId && scopeState.forOppId === selectedOppId ? scopeState.scope : null;
  const scopeError = selectedOppId && scopeState.forOppId === selectedOppId ? scopeState.error : null;

  useEffect(() => {
    if (!selectedOppId) return;
    let cancelled = false;
    fetch(`${basePath}/${encodeURIComponent(selectedOppId)}/scope`, { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "Could not inspect export scope.");
        if (!cancelled) setScopeState({ forOppId: selectedOppId, scope: data as OpportunityExportScope, error: null });
      })
      .catch((err) => {
        if (!cancelled) {
          setScopeState({
            forOppId: selectedOppId,
            scope: null,
            error: err instanceof Error ? err.message : "Could not inspect export scope.",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [basePath, selectedOppId]);

  async function handleDownloadBundle() {
    if (!selectedOppId || downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const res = await fetch(`${basePath}/${encodeURIComponent(selectedOppId)}/bundle`, { cache: "no-store" });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        throw new Error((payload as { error?: string }).error ?? "Export failed.");
      }
      const blob = await res.blob();
      const disposition = res.headers.get("content-disposition") ?? "";
      const nameMatch = /filename="([^"]+)"/.exec(disposition);
      const filename = nameMatch?.[1] ?? `${workspaceSlug}-scoped.compass.zip`;
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : "Export failed.");
    } finally {
      setDownloading(false);
    }
  }

  // ---- Tab 2: Staged Dry-Run Import ----
  const fileRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [plan, setPlan] = useState<OpportunityImportPlan | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, OpportunityImportResolution>>({});
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [report, setReport] = useState<OpportunityImportReport | null>(null);

  function modelDisplayLabel(model: string): string {
    switch (model) {
      case "Opportunity":
        return labels.opportunity.singular;
      case "Solution":
        return labels.solution.plural;
      case "KeyResult":
        return labels.keyResult.singular;
      case "Objective":
        return labels.objective.singular;
      default:
        return SCOPED_TRANSFER_STATIC_MODEL_LABELS[model] ?? model;
    }
  }

  async function handlePlanImport(event: React.FormEvent) {
    event.preventDefault();
    const file = selectedFile ?? fileRef.current?.files?.[0] ?? null;
    if (!file) {
      setPlanError("Choose a scoped bundle (.zip) file first.");
      return;
    }
    setSelectedFile(file);
    setPlanning(true);
    setPlanError(null);
    setCommitError(null);
    setReport(null);
    setPlan(null);
    setResolutions({});
    try {
      const form = new FormData();
      form.set("file", file);
      const res = await fetch(`${basePath}/import/plan`, { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) throw new Error((data as { error?: string }).error ?? "Dry-run analysis failed.");
      const nextPlan = data as OpportunityImportPlan;
      setPlan(nextPlan);
      // Pre-populate ONLY unambiguous suggested resolutions returned by the dry-run planner.
      const initial: Record<string, OpportunityImportResolution> = {};
      for (const conflict of nextPlan.conflicts) {
        if (conflict.suggestedResolution) {
          initial[conflict.conflictKey] = conflict.suggestedResolution;
        }
      }
      setResolutions(initial);
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : "Dry-run analysis failed.");
    } finally {
      setPlanning(false);
    }
  }

  function updateResolution(conflictKey: string, patch: Partial<OpportunityImportResolution> & { action?: OpportunityImportAction }) {
    setResolutions((prev) => {
      const current = prev[conflictKey] ?? { conflictKey, action: "drop" as OpportunityImportAction };
      const nextAction = patch.action ?? current.action;
      if (patch.action && patch.action !== current.action) {
        return {
          ...prev,
          [conflictKey]: {
            conflictKey,
            action: nextAction,
            ...(patch.targetId ? { targetId: patch.targetId } : {}),
            ...(patch.renameTo ? { renameTo: patch.renameTo } : {}),
            ...(patch.optionMergePolicy ? { optionMergePolicy: patch.optionMergePolicy } : {}),
            ...(patch.sharedOptionSetPolicy ? { sharedOptionSetPolicy: patch.sharedOptionSetPolicy } : {}),
            ...(patch.sharedOptionSetRenameTo ? { sharedOptionSetRenameTo: patch.sharedOptionSetRenameTo } : {}),
          },
        };
      }
      return {
        ...prev,
        [conflictKey]: { ...current, ...patch, conflictKey, action: nextAction },
      };
    });
  }

  const allConflictsResolved = useMemo(() => {
    if (!plan) return false;
    return plan.conflicts.every((conflict) => isResolutionComplete(conflict, resolutions[conflict.conflictKey]));
  }, [plan, resolutions]);

  const unresolvedCount = useMemo(() => {
    if (!plan) return 0;
    return plan.conflicts.filter((conflict) => !isResolutionComplete(conflict, resolutions[conflict.conflictKey])).length;
  }, [plan, resolutions]);

  async function handleCommitImport() {
    if (!plan || !selectedFile || !allConflictsResolved || committing) return;
    setCommitting(true);
    setCommitError(null);
    try {
      const orderedResolutions = plan.conflicts.map((c) => resolutions[c.conflictKey]!);
      const form = new FormData();
      form.set("file", selectedFile);
      form.set("resolutions", JSON.stringify(orderedResolutions));
      const res = await fetch(`${basePath}/import/commit`, { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) throw new Error((data as { error?: string }).error ?? "Import commit failed.");
      setReport(data as OpportunityImportReport);
    } catch (err) {
      setCommitError(err instanceof Error ? err.message : "Import commit failed.");
    } finally {
      setCommitting(false);
    }
  }

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4" data-testid="scoped-opportunity-transfer-panel">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium text-foreground">
          Scoped {labels.opportunity.lower} export &amp; staged import
        </h3>
        <p className="text-xs text-muted-foreground">
          Move a single {labels.opportunity.lower} and everything under it ({labels.solution.lowerPlural}, assumptions, experiments, evidence, docs, and artifacts) between workspaces with explicit conflict review.
        </p>
      </div>

      <Tabs defaultValue="export" className="w-full">
        <TabsList>
          <TabsTrigger value="export" data-testid="scoped-tab-export">
            Export {labels.opportunity.lower}
          </TabsTrigger>
          <TabsTrigger value="import" data-testid="scoped-tab-import">
            Staged import
          </TabsTrigger>
        </TabsList>

        <TabsContent value="export" className="mt-3 flex flex-col gap-4">
          {opportunities.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No {labels.opportunity.lowerPlural} in this workspace yet.
            </p>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="scoped-export-opportunity">
                  Choose {labels.opportunity.indefinite} to export
                </Label>
                <select
                  id="scoped-export-opportunity"
                  data-testid="scoped-export-select"
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  value={selectedOppId}
                  onChange={(e) => {
                    setSelectedOppId(e.target.value);
                    setDownloadError(null);
                  }}
                  disabled={downloading}
                >
                  {opportunities.map((opp) => (
                    <option key={opp.id} value={opp.id}>
                      {opp.displayId ? `${opp.displayId} — ${opp.title}` : opp.title}
                    </option>
                  ))}
                </select>
              </div>

              {scopeLoading && (
                <p className="text-xs text-muted-foreground">Computing scope…</p>
              )}

              {scopeError && (
                <div className="rounded-lg border border-destructive/40 bg-status-danger-surface px-3 py-2 text-xs text-status-danger">
                  {scopeError}
                </div>
              )}

              {scope && !scopeLoading && (
                <div className="flex flex-col gap-3" data-testid="scoped-export-preview">
                  <div className="rounded-lg border border-border bg-muted/40 p-3">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-medium text-foreground">Included in this export</span>
                      {scope.referencingTaskCount > 0 && (
                        <Badge variant="secondary">
                          {scope.referencingTaskCount} referencing task{scope.referencingTaskCount === 1 ? "" : "s"} (not moved)
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {Object.entries(scope.counts)
                        .filter(([, count]) => (count ?? 0) > 0)
                        .map(([model, count]) => (
                          <Badge key={model} variant="outline">
                            {count} {modelDisplayLabel(model)}
                          </Badge>
                        ))}
                    </div>
                  </div>

                  {scope.outOfScope.length > 0 && (
                    <div
                      className="rounded-lg border border-status-warning/30 bg-status-warning-surface p-3"
                      data-testid="scoped-export-out-of-scope"
                    >
                      <p className="text-xs font-medium text-status-warning">
                        Referenced outside this scope ({scope.outOfScope.length})
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        These workspace records are not included in the bundle. On import, you will choose whether to map, create, or drop each reference.
                      </p>
                      <ul className="mt-2 flex flex-col gap-1 text-xs text-foreground">
                        {scope.outOfScope.map((ref, idx) => (
                          <li key={`${ref.model}-${ref.id}-${ref.via}-${idx}`} className="flex items-center gap-2">
                            <Badge variant="outline">{modelDisplayLabel(ref.model)}</Badge>
                            <span className="truncate font-medium">{ref.title ?? ref.id}</span>
                            <span className="text-muted-foreground">via {ref.via}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {downloadError && (
                    <div className="rounded-lg border border-destructive/40 bg-status-danger-surface px-3 py-2 text-xs text-status-danger">
                      {downloadError}
                    </div>
                  )}

                  <div>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={handleDownloadBundle}
                      disabled={downloading}
                      data-testid="scoped-export-download"
                    >
                      {downloading ? "Building bundle…" : "Download scoped bundle"}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent value="import" className="mt-3 flex flex-col gap-4">
          <form onSubmit={handlePlanImport} className="flex flex-col gap-3" data-testid="scoped-import-plan-form">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scoped-import-file">Scoped bundle file (.zip)</Label>
              <Input
                id="scoped-import-file"
                ref={fileRef}
                type="file"
                accept=".zip,application/zip"
                disabled={planning || committing}
                onChange={(e) => {
                  setSelectedFile(e.target.files?.[0] ?? null);
                  setPlan(null);
                  setReport(null);
                  setPlanError(null);
                  setCommitError(null);
                }}
              />
            </div>
            <div>
              <Button type="submit" variant="outline" disabled={planning || committing} data-testid="scoped-import-analyze">
                {planning ? "Analyzing bundle…" : "Analyze bundle (dry run)"}
              </Button>
            </div>
          </form>

          {planError && (
            <div className="rounded-lg border border-destructive/40 bg-status-danger-surface px-3 py-2 text-xs text-status-danger">
              {planError}
            </div>
          )}

          {plan && !report && (
            <div className="flex flex-col gap-4" data-testid="scoped-import-review">
              <div className="rounded-lg border border-status-success/30 bg-status-success-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-status-success">
                    Will be created in this workspace
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {plan.blobsToTransfer.uniqueBlobCount} file{plan.blobsToTransfer.uniqueBlobCount === 1 ? "" : "s"} ({formatBytes(plan.blobsToTransfer.totalBytes)})
                  </span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {Object.entries(plan.willCreate)
                    .filter(([, count]) => count > 0)
                    .map(([model, count]) => (
                      <Badge key={model} variant="outline">
                        {count} {modelDisplayLabel(model)}
                      </Badge>
                    ))}
                </div>
              </div>

              {plan.conflicts.length > 0 && (
                <div
                  className="flex flex-col gap-3 rounded-lg border border-status-warning/30 bg-status-warning-surface p-3"
                  data-testid="scoped-import-conflicts"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-status-warning">
                      Needs your decision ({plan.conflicts.length})
                    </span>
                    <Badge variant="outline">
                      {unresolvedCount === 0 ? "All resolved" : `${unresolvedCount} remaining`}
                    </Badge>
                  </div>

                  {plan.conflicts.map((conflict) => {
                    const current = resolutions[conflict.conflictKey];
                    const selectedCandidate =
                      current?.action === "map"
                        ? conflict.candidates.find((c) => c.id === current.targetId)
                        : undefined;
                    const missingOpts =
                      selectedCandidate?.customFieldCompatibility?.status === "MISSING_OPTIONS"
                        ? selectedCandidate.customFieldCompatibility.missingOptionValues
                        : [];
                    const setCollision = conflict.customFieldAnalysis?.sharedOptionSetCollision ?? null;
                    const nameCollision = Boolean(conflict.customFieldAnalysis?.nameCollisionFieldId);

                    return (
                      <div
                        key={conflict.conflictKey}
                        className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
                        data-testid={`conflict-${conflict.conflictKey}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Badge variant="secondary">{modelDisplayLabel(conflict.model)}</Badge>
                            <span className="text-xs font-medium text-foreground">
                              {conflict.sourceTitle ?? conflict.sourceId}
                            </span>
                          </div>
                          <span className="text-xs text-muted-foreground">
                            {conflict.vias.join(", ")}
                          </span>
                        </div>

                        <div className="flex flex-wrap gap-2">
                          {conflict.allowedActions.map((action) => {
                            const selected = current?.action === action;
                            return (
                              <Button
                                key={action}
                                type="button"
                                size="sm"
                                variant={selected ? "default" : "outline"}
                                data-testid={`action-${conflict.conflictKey}-${action}`}
                                onClick={() => {
                                  if (action === "map") {
                                    const firstCompatible = conflict.candidates.find(
                                      (c) => c.customFieldCompatibility?.canMap !== false,
                                    );
                                    updateResolution(conflict.conflictKey, {
                                      action: "map",
                                      targetId: firstCompatible?.id,
                                    });
                                  } else {
                                    updateResolution(conflict.conflictKey, { action });
                                  }
                                }}
                              >
                                {action === "map" ? "Map to existing" : action === "create" ? "Create new" : "Drop reference"}
                              </Button>
                            );
                          })}
                        </div>

                        {current?.action === "map" && (
                          <div className="flex flex-col gap-2 pt-1">
                            <select
                              aria-label={`Map ${conflict.sourceTitle ?? conflict.model} to destination`}
                              data-testid={`target-${conflict.conflictKey}`}
                              className="h-9 rounded-md border border-input bg-background px-3 text-xs text-foreground"
                              value={current.targetId ?? ""}
                              onChange={(e) =>
                                updateResolution(conflict.conflictKey, {
                                  targetId: e.target.value || undefined,
                                  optionMergePolicy: undefined,
                                })
                              }
                            >
                              <option value="">Select destination {modelDisplayLabel(conflict.model).toLowerCase()}…</option>
                              {conflict.candidates.map((cand) => {
                                const disabled = cand.customFieldCompatibility?.canMap === false;
                                const suffix =
                                  cand.customFieldCompatibility?.status === "TYPE_MISMATCH"
                                    ? ` — incompatible (${cand.customFieldCompatibility.actualFieldType} ≠ ${cand.customFieldCompatibility.expectedFieldType})`
                                    : cand.customFieldCompatibility?.status === "MISSING_OPTIONS"
                                      ? ` — missing options: ${cand.customFieldCompatibility.missingOptionValues.join(", ")}`
                                      : cand.secondaryLabel
                                        ? ` (${cand.secondaryLabel})`
                                        : "";
                                return (
                                  <option key={cand.id} value={cand.id} disabled={disabled}>
                                    {cand.label}
                                    {suffix}
                                  </option>
                                );
                              })}
                            </select>

                            {missingOpts.length > 0 && (
                              <div className="flex flex-col gap-1.5 rounded-md border border-status-warning/30 bg-status-warning-surface p-2 text-xs">
                                <span className="font-medium text-status-warning">
                                  Missing option values: {missingOpts.join(", ")}
                                </span>
                                <select
                                  aria-label={`Option merge policy for ${conflict.sourceTitle ?? conflict.conflictKey}`}
                                  data-testid={`option-policy-${conflict.conflictKey}`}
                                  className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                                  value={current.optionMergePolicy ?? ""}
                                  onChange={(e) =>
                                    updateResolution(conflict.conflictKey, {
                                      optionMergePolicy: (e.target.value || undefined) as CustomFieldOptionMergePolicy | undefined,
                                    })
                                  }
                                >
                                  <option value="">Choose how to handle missing options…</option>
                                  <option value="append_missing">Append missing options to destination picklist</option>
                                  <option value="keep_as_stale">Keep values as stale options without altering destination picklist</option>
                                </select>
                              </div>
                            )}
                          </div>
                        )}

                        {current?.action === "create" && (conflict.model === "CustomFieldDefinition" || conflict.model === "Squad") && (
                          <div className="flex flex-col gap-2 pt-1">
                            <div className="flex flex-col gap-1">
                              <Label htmlFor={`rename-${conflict.conflictKey}`} className="text-xs">
                                {nameCollision ? "New name (required — name already exists)" : "Name (optional override)"}
                              </Label>
                              <Input
                                id={`rename-${conflict.conflictKey}`}
                                data-testid={`rename-${conflict.conflictKey}`}
                                value={current.renameTo ?? ""}
                                placeholder={conflict.sourceTitle ?? ""}
                                onChange={(e) => updateResolution(conflict.conflictKey, { renameTo: e.target.value })}
                              />
                            </div>

                            {conflict.model === "CustomFieldDefinition" && setCollision && (
                              <div className="flex flex-col gap-1.5 rounded-md border border-status-warning/30 bg-status-warning-surface p-2 text-xs">
                                <span className="font-medium text-status-warning">
                                  Shared option set &ldquo;{setCollision.sourceSetName}&rdquo; already exists here
                                </span>
                                <select
                                  aria-label={`Shared option set policy for ${conflict.sourceTitle ?? conflict.conflictKey}`}
                                  data-testid={`set-policy-${conflict.conflictKey}`}
                                  className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                                  value={current.sharedOptionSetPolicy ?? ""}
                                  onChange={(e) =>
                                    updateResolution(conflict.conflictKey, {
                                      sharedOptionSetPolicy: (e.target.value || undefined) as SharedOptionSetCreatePolicy | undefined,
                                    })
                                  }
                                >
                                  <option value="">Choose option-set policy…</option>
                                  {setCollision.allowedPolicies.map((policy) => (
                                    <option key={policy} value={policy}>
                                      {policy === "reuse_existing"
                                        ? "Reuse existing shared option set"
                                        : policy === "reuse_and_append"
                                          ? `Reuse existing set & append missing (${setCollision.missingOptionValues.join(", ")})`
                                          : policy === "create_renamed"
                                            ? "Create a new renamed shared option set"
                                            : "Detach and create local field options"}
                                    </option>
                                  ))}
                                </select>
                                {current.sharedOptionSetPolicy === "create_renamed" && (
                                  <Input
                                    data-testid={`set-rename-${conflict.conflictKey}`}
                                    value={current.sharedOptionSetRenameTo ?? ""}
                                    placeholder={`${setCollision.sourceSetName} (Imported)`}
                                    onChange={(e) =>
                                      updateResolution(conflict.conflictKey, {
                                        sharedOptionSetRenameTo: e.target.value,
                                      })
                                    }
                                  />
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {commitError && (
                <div className="rounded-lg border border-destructive/40 bg-status-danger-surface px-3 py-2 text-xs text-status-danger">
                  {commitError}
                </div>
              )}

              <div className="flex items-center gap-3">
                <Button
                  type="button"
                  onClick={handleCommitImport}
                  disabled={!allConflictsResolved || committing}
                  data-testid="scoped-import-commit"
                >
                  {committing ? "Importing…" : "Commit import"}
                </Button>
                {!allConflictsResolved && (
                  <span className="text-xs text-muted-foreground">
                    Resolve every conflict above to enable import.
                  </span>
                )}
              </div>
            </div>
          )}

          {report && (
            <div
              className="flex flex-col gap-2 rounded-lg border border-status-success/30 bg-status-success-surface p-3"
              data-testid="scoped-import-complete"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-status-success">
                  Imported {labels.opportunity.lower} {report.rootDisplayId}
                </span>
                <Link
                  href={`/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceSlug)}/discovery`}
                  className="text-xs font-medium text-foreground underline underline-offset-2"
                >
                  Open in Discovery
                </Link>
              </div>
              <p className="text-xs text-muted-foreground">
                Transferred {report.blobsTransferred.uniqueBlobCount} file{report.blobsTransferred.uniqueBlobCount === 1 ? "" : "s"} ({formatBytes(report.blobsTransferred.totalBytes)}) and applied {report.appliedResolutions.length} conflict resolution{report.appliedResolutions.length === 1 ? "" : "s"}.
              </p>
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
