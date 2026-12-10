/**
 * Client-safe display labels for non-thinking-model Prisma entities surfaced in
 * scoped Opportunity export/import summaries. Lives under `lib/workspace-export/`
 * alongside the scope/bundle/import modules.
 */
export const SCOPED_TRANSFER_STATIC_MODEL_LABELS: Readonly<Record<string, string>> = {
  Assumption: "Assumptions",
  Experiment: "Experiments",
  ExperimentResult: "Experiment results",
  Evidence: "Evidence",
  SolutionComment: "Comments",
  OpportunityScore: "Opportunity scores",
  SolutionScore: "Solution scores",
  Doc: "Docs",
  DocVersion: "Doc versions",
  Artifact: "Artifacts",
  ArtifactRevision: "Artifact revisions",
  CustomFieldValue: "Custom field values",
  CustomFieldDefinition: "Custom field",
  SharedFieldOptionSet: "Shared option sets",
  ReviewRequest: "Decision",
  Squad: "Squad",
  EntityLink: "Links",
};
