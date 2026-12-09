import { EXTERNAL_LINKS_MIGRATION, assertExternalLinksMigration } from "@/lib/migrations/external-links";
import { assertSchemaFirstNullableColumn, SCHEMA_FIRST_NULLABLE_COLUMNS } from "@/lib/migrations/schema-first-columns";
import { DECISION_VOTES_MIGRATION, assertDecisionVotesMigration } from "@/lib/migrations/decision-votes";
import { AGENT_MESSAGE_RUN_ID_MIGRATION, assertAgentMessageRunIdMigration } from "@/lib/migrations/agent-message-run-id";
import { AGENT_SANDBOX_OPERATIONS_MIGRATION, assertAgentSandboxOperationsMigration } from "@/lib/migrations/agent-sandbox-operations";
import { AGENT_RUN_CHANNELS_MIGRATION, assertAgentRunChannelsMigration } from "@/lib/migrations/agent-run-channels";
import { NextResponse } from "next/server";
import { Pool, PoolClient } from "pg";
import { usesPlainPostgres } from "@/lib/db-url";
import { readFileSync } from "fs";
import path from "path";
import { createHash, randomUUID } from "node:crypto";
import { backfillRoadmapCommitmentProvenance } from "@/lib/dsql-backfill";
import { inspectVoiceMigrationCatalog, voiceMigrationCatalog } from "@/lib/research-voice-migration";
import {
  applyLegacyDecisionReviewRepair,
  getLegacyDecisionReviewRepairStatus,
  LEGACY_DECISION_REVIEW_REPAIR_MIGRATION,
} from "@/lib/migrations/legacy-decision-review-repair";
import type { LegacyDecisionRepairManifest } from "@/lib/legacy-decision-repair";
import type { InspectionPoolFactory } from "@/lib/migrations/inspection-pool";
import { describeInspectionFailure } from "@/lib/migrations/error-chain";
import { assertAgentIdentityMigration } from "@/lib/migrations/agent-identity";
import { assertSharedFieldOptionSetsMigration } from "@/lib/migrations/shared-field-option-sets";
import { assertOAuthAuthorizationServerMigration } from "@/lib/migrations/oauth-authorization-server";
import { assertAgentScopedOAuthBindingMigration } from "@/lib/migrations/agent-scoped-oauth-binding";
import { assertOAuthForcedReconsentMigration } from "@/lib/migrations/oauth-forced-reconsent";
import { assertOAuthAuthorizationEventsMigration } from "@/lib/migrations/oauth-authorization-events";
import { assertProductAnalyticsMigration } from "@/lib/migrations/product-analytics";
import { assertEmbedFeedbackSourcesMigration } from "@/lib/migrations/embed-feedback-sources";
import { assertCardSortRoundsMigration } from "@/lib/migrations/card-sort-rounds";
import { assertCardSortNewEntriesMigration } from "@/lib/migrations/card-sort-new-entries";
import { assertGeodeDocumentStorageMigration, getGeodeDocumentStorageHealth } from "@/lib/migrations/geode-document-storage";
import { assertWorkspaceUpdatesMigration } from "@/lib/migrations/workspace-updates";
import { assertFollowsNotificationsMigration } from "@/lib/migrations/follows-notifications";
import { assertPortalHomeLayoutMigration } from "@/lib/migrations/portal-home-layout";
import { assertDocPublishingMigration } from "@/lib/migrations/doc-publishing";
import { assertDocKindMigration } from "@/lib/migrations/doc-kind";
import { DOC_KIND_BACKFILL_MIGRATION, assertDocKindBackfill, backfillDocKinds } from "@/lib/migrations/doc-kind-backfill";
import { assertPortalHomeTemplateMigration } from "@/lib/migrations/portal-home-template";
import { assertPortalSessionWorkspaceMigration } from "@/lib/migrations/portal-session-workspace";
import { assertRoadmapViewsMigration } from "@/lib/migrations/roadmap-views";
import { assertCustomFieldInheritanceRulesMigration } from "@/lib/migrations/custom-field-inheritance-rules";
import { SAVED_VIEWS_SURFACE_MIGRATION, assertSavedViewsSurfaceMigration, backfillSavedViewsSurface } from "@/lib/migrations/saved-views-surface";
import { assertAgentSessionsMigration } from "@/lib/migrations/agent-sessions";
import { assertAgentWebSearchesMigration } from "@/lib/migrations/agent-web-searches";
import { assertAgentConversationParticipantsMigration } from "@/lib/migrations/agent-conversation-participants";
import { assertAgentRunAttributionMigration } from "@/lib/migrations/agent-run-attribution";
import { assertAgentDefaultSelectionMigration } from "@/lib/migrations/agent-default-selection";
import { assertAgentRunCapsMigration } from "@/lib/migrations/agent-run-caps";
import { SHARED_COMPASS_AGENT_BOOTSTRAP_MIGRATION, runSharedCompassAgentBootstrap } from "@/lib/migrations/shared-compass-agent-bootstrap";
import { WORKSPACE_MODULES_MIGRATION, WORKSPACE_MODULES_LEGACY_FLAG_BACKFILL_MIGRATION, assertLegacyFlagBackfill, assertWorkspaceModulesMigration, backfillLaunchWorkflowModules, backfillLegacyFlagModules } from "@/lib/migrations/workspace-modules";
import { assertAgentKindAndWorkspaceOwnerMigration, assertAgentOwnerUserNullableMigration } from "@/lib/migrations/agent-kind-and-workspace-owner";
import { assertEntityLinksMigration } from "@/lib/migrations/entity-links";
import { assertWorkItemIdsMigration, WORK_ITEM_IDS_MIGRATION } from "@/lib/migrations/work-item-ids";
import { ENTITY_LINKS_SOLUTION_KEY_RESULT_BACKFILL_MIGRATION, assertEntityLinksSolutionKeyResultBackfill, backfillEntityLinksSolutionKeyResult, getEntityLinksSolutionKeyResultStatus } from "@/lib/migrations/entity-links-solution-key-result-backfill";
import { ENTITY_LINKS_CONVERSATION_BACKFILL_MIGRATION, assertEntityLinksConversationBackfill, backfillEntityLinksConversation, getEntityLinksConversationStatus } from "@/lib/migrations/entity-links-conversation-backfill";
import { ENTITY_LINKS_TASK_BACKFILL_MIGRATION, assertEntityLinksTaskBackfill, backfillEntityLinksTask, getEntityLinksTaskStatus } from "@/lib/migrations/entity-links-task-backfill";
import { getEntityLinksReadParityStatus } from "@/lib/migrations/entity-links-read-parity";
import { ENTITY_LINKS_LEGACY_DROP_MIGRATION, assertLegacyDropped, dropLegacyLinkRelations, getEntityLinksLegacyDropStatus } from "@/lib/migrations/entity-links-legacy-drop";
import { LEGACY_SOURCES_BY_MIGRATION, LEGACY_STATUS_SOURCES, missingLegacyRelations, type LegacyRelation } from "@/lib/migrations/legacy-link-relations";
import { getEntityLinksRowDetailStatus } from "@/lib/migrations/entity-links-row-detail";
import { ENTITY_LINKS_TASK_LINK_MOVE_MIGRATION, assertEntityLinksTaskLinkMove, getEntityLinksTaskLinkMoveStatus, moveTaskLinksToEntityLinks } from "@/lib/migrations/entity-links-task-link-move";
import { ENTITY_LINKS_OPPORTUNITY_BACKFILL_MIGRATION, ENTITY_LINKS_OPPORTUNITY_RESIDUAL_MIGRATION, assertEntityLinksOpportunityBackfill, backfillEntityLinksOpportunity, getEntityLinksOpportunityStatus } from "@/lib/migrations/entity-links-opportunity-backfill";
import { ENTITY_LINKS_ARTIFACT_BACKFILL_MIGRATION, assertEntityLinksArtifactBackfill, backfillEntityLinksArtifact, getEntityLinksArtifactStatus } from "@/lib/migrations/entity-links-artifact-backfill";
import { assertWorkItemIdsBackfill, backfillWorkItemIds, getWorkItemIdsBackfillStatus, WORK_ITEM_IDS_BACKFILL_MIGRATION, WORK_ITEM_IDS_RESIDUAL_MIGRATION } from "@/lib/migrations/work-item-ids-backfill";
import { assertArtifactExternalShareMigration } from "@/lib/migrations/artifact-external-share";
import { assertRoadmapItemProvenanceMigration } from "@/lib/migrations/roadmap-item-provenance";
import { assertMcpConnectorsMigration } from "@/lib/migrations/mcp-connectors";
import { assertMetricsDashboardMigration } from "@/lib/migrations/metrics-dashboard";
import { assertObjectiveCycleIdNullable, OBJECTIVE_OPTIONAL_CYCLE_MIGRATION } from "@/lib/migrations/objective-optional-cycle";
import { assertWorkspaceIdOnSolutionObjective, backfillWorkspaceIdOnSolutionObjective, getWorkspaceIdBackfillStatus, WORKSPACE_ID_MIGRATION, WORKSPACE_ID_RESIDUAL_MIGRATION } from "@/lib/migrations/workspace-id-on-solution-objective";
import { TYPED_LINK_RESIDUAL_MIGRATION, TYPED_LINK_TABLES_MIGRATION, assertTypedLinkPreconditions, assertTypedLinkTables, backfillOpportunityObjectiveLinks, getTypedLinkStatus } from "@/lib/migrations/typed-link-tables";
import { assertReviewedManagedManifest } from "@/lib/preview-automation/managed-manifest";
import { assertBackgroundAgentRunsMigration } from "@/lib/migrations/background-agent-runs";
import { assertArtifactScreenshotsMigration } from "@/lib/migrations/artifact-screenshots";
import { AGENT_RETENTION_INDEXES_MIGRATION, assertAgentRetentionIndexesMigration } from "@/lib/migrations/agent-retention-indexes";
import { AGENT_CONVERSATION_REVIEWS_MIGRATION, assertAgentConversationReviewsMigration } from "@/lib/migrations/agent-conversation-reviews";
import { AGENT_SANDBOX_CLASS_MIGRATION, assertAgentSandboxClassMigration } from "@/lib/migrations/agent-sandbox-class";
import { AGENT_BOARD_RICH_CARDS_MIGRATION, assertAgentBoardRichCardsMigration } from "@/lib/migrations/agent-board-rich-cards";
import { AGENT_CHILD_RUNS_MIGRATION, assertAgentChildRunsMigration } from "@/lib/migrations/agent-child-runs";
import { AGENT_INTERACTIVE_CONTROLS_MIGRATION, assertAgentInteractiveControlsMigration } from "@/lib/migrations/agent-interactive-controls";
import { AGENT_ORCHESTRATOR_SUPERVISION_MIGRATION, assertAgentOrchestratorSupervisionMigration } from "@/lib/migrations/agent-orchestrator-supervision";
import { AGENT_ORCHESTRATOR_WAKEUPS_MIGRATION, assertAgentOrchestratorWakeupsMigration } from "@/lib/migrations/agent-orchestrator-wakeups";
import { AGENT_WEB_FETCHES_MIGRATION, assertAgentWebFetchesMigration } from "@/lib/migrations/agent-web-fetches";
import { UNIFIED_CONVERSATIONS_MIGRATION, assertUnifiedConversationsMigration } from "@/lib/migrations/unified-conversations";



/**
 * Deployment environments a migration can be scoped to. Resolved from the
 * schema NAME (see `resolveSchemaEnvironment`), never from env vars — the
 * runner is handed a schema string and must work identically whether it is
 * called from the admin route, the scoped preview worker, or a test.
 */
export type MigrationEnvironment = "development" | "preview" | "production";

type MigrationEntry = {
  name: string;
  filePath: string;
  /**
   * Environments this migration is applicable to. OMITTED MEANS ALL — the
   * common case, so existing entries need no annotation.
   */
  environments?: readonly MigrationEnvironment[];
  /**
   * Migrations that are interchangeable with this one: if any of them already
   * has a receipt, this migration has no remaining work and is not applicable.
   * Declared on the manifest so the relationship lives in one place instead of
   * as name-equality special cases spread through the status and apply paths.
   * Alternatives are expected to be declared symmetrically (A lists B and B
   * lists A); nothing here enforces that, and one-directional use is valid when
   * only one of the pair can stand in for the other.
   */
  alternatives?: readonly string[];
};

const MIGRATIONS: readonly MigrationEntry[] = [
  {
    name: "001_init",
    filePath: path.join(process.cwd(), "prisma/migrations/001_init/migration.sql"),
  },
  {
    name: "002_custom_fields",
    filePath: path.join(process.cwd(), "prisma/migrations/002_custom_fields/migration.sql"),
  },
  {
    name: "003_fix_custom_field_tables",
    filePath: path.join(process.cwd(), "prisma/migrations/003_fix_custom_field_tables/migration.sql"),
  },
  {
    name: "004_squads",
    filePath: path.join(process.cwd(), "prisma/migrations/004_squads/migration.sql"),
  },
  {
    name: "005_cross_links",
    filePath: path.join(process.cwd(), "prisma/migrations/005_cross_links/migration.sql"),
  },
  {
    name: "006_api_keys",
    filePath: path.join(process.cwd(), "prisma/migrations/006_api_keys/migration.sql"),
  },
  {
    name: "007_sort_order",
    filePath: path.join(process.cwd(), "prisma/migrations/007_sort_order/migration.sql"),
  },
  {
    name: "008_roadmap_experiment_link",
    filePath: path.join(process.cwd(), "prisma/migrations/008_roadmap_experiment_link/migration.sql"),
  },
  {
    name: "009_feedback_voting",
    filePath: path.join(process.cwd(), "prisma/migrations/009_feedback_voting/migration.sql"),
  },
  {
    name: "010_feedback_indexes",
    filePath: path.join(process.cwd(), "prisma/migrations/010_feedback_indexes/migration.sql"),
  },
  {
    name: "011_docs",
    filePath: path.join(process.cwd(), "prisma/migrations/011_docs/migration.sql"),
  },
  {
    name: "012_doc_metadata",
    filePath: path.join(process.cwd(), "prisma/migrations/012_doc_metadata/migration.sql"),
  },
  {
    name: "013_portal_auth",
    filePath: path.join(process.cwd(), "prisma/migrations/013_portal_auth/migration.sql"),
  },
  {
    name: "014_feedback_type",
    filePath: path.join(process.cwd(), "prisma/migrations/014_feedback_type/migration.sql"),
  },
  {
    name: "015_roadmap_dates",
    filePath: path.join(process.cwd(), "prisma/migrations/015_roadmap_dates/migration.sql"),
  },
  {
    name: "016_audit_fields_source_tracking",
    filePath: path.join(process.cwd(), "prisma/migrations/016_audit_fields_source_tracking/migration.sql"),
  },
  {
    name: "017_evidence_graph",
    filePath: path.join(process.cwd(), "prisma/migrations/017_evidence_graph/migration.sql"),
  },
  {
    name: "018_workspace_branding",
    filePath: path.join(process.cwd(), "prisma/migrations/018_workspace_branding/migration.sql"),
  },
  {
    name: "019_scoring_models",
    filePath: path.join(process.cwd(), "prisma/migrations/019_scoring_models/migration.sql"),
  },
  {
    name: "020_portal_sso",
    filePath: path.join(process.cwd(), "prisma/migrations/020_portal_sso/migration.sql"),
  },
  {
    name: "021_feedback_attachments",
    filePath: path.join(process.cwd(), "prisma/migrations/021_feedback_attachments/migration.sql"),
  },
  {
    name: "022_solution_comments",
    filePath: path.join(process.cwd(), "prisma/migrations/022_solution_comments/migration.sql"),
  },
  {
    name: "023_solution_comment_plan_status",
    filePath: path.join(process.cwd(), "prisma/migrations/023_solution_comment_plan_status/migration.sql"),
  },
  {
    name: "024_canvas_node_positions",
    filePath: path.join(process.cwd(), "prisma/migrations/024_canvas_node_positions/migration.sql"),
  },
  {
    // Numbered "024" on main too — both branches independently picked the
    // next sequential number off of 023 before either merged. Different
    // migration names (tracked by full string, not numeric prefix), so no
    // functional collision — just cosmetic. Not renumbering
    // 024_canvas_node_positions since it's already applied against this
    // PR's preview deployment; renaming it would make the migrate endpoint
    // treat already-applied DDL as new.
    name: "024_launch_tiers_checklists",
    filePath: path.join(process.cwd(), "prisma/migrations/024_launch_tiers_checklists/migration.sql"),
  },
  {
    name: "025_doc_gtm_positioning_brief",
    filePath: path.join(process.cwd(), "prisma/migrations/025_doc_gtm_positioning_brief/migration.sql"),
  },
  {
    name: "026_roadmap_private_items",
    filePath: path.join(process.cwd(), "prisma/migrations/026_roadmap_private_items/migration.sql"),
  },
  {
    name: "027_tasks",
    filePath: path.join(process.cwd(), "prisma/migrations/027_tasks/migration.sql"),
  },
  {
    name: "028_agent_runtime_config",
    filePath: path.join(process.cwd(), "prisma/migrations/028_agent_runtime_config/migration.sql"),
  },
  {
    name: "029_agent_conversations",
    filePath: path.join(process.cwd(), "prisma/migrations/029_agent_conversations/migration.sql"),
  },
  {
    name: "030_agent_audit_log",
    filePath: path.join(process.cwd(), "prisma/migrations/030_agent_audit_log/migration.sql"),
  },
  {
    name: "031_doc_versions",
    filePath: path.join(process.cwd(), "prisma/migrations/031_doc_versions/migration.sql"),
  },
  {
    name: "032_doc_comments",
    filePath: path.join(process.cwd(), "prisma/migrations/032_doc_comments/migration.sql"),
  },
  {
    name: "033_feedback_grid_indexes",
    filePath: path.join(process.cwd(), "prisma/migrations/033_feedback_grid_indexes/migration.sql"),
  },
  {
    name: "034_artifacts",
    filePath: path.join(process.cwd(), "prisma/migrations/034_artifacts/migration.sql"),
  },
  {
    // Numbered "034" on this branch too -- same independently-picked-next-number
    // collision as 024 above. Different migration names (tracked by full
    // string, not numeric prefix), so no functional collision -- just
    // cosmetic. Not renumbering to keep parity with the migration folder
    // name already shipped in prisma/migrations/034_research_capture.
    name: "034_research_capture",
    filePath: path.join(process.cwd(), "prisma/migrations/034_research_capture/migration.sql"),
  },
  {
    name: "035_research_agent_scope",
    filePath: path.join(process.cwd(), "prisma/migrations/035_research_agent_scope/migration.sql"),
  },
  {
    name: "036_research_capture_hardening",
    filePath: path.join(process.cwd(), "prisma/migrations/036_research_capture_hardening/migration.sql"),
  },
  {
    name: "037_research_guided_ux",
    filePath: path.join(process.cwd(), "prisma/migrations/037_research_guided_ux/migration.sql"),
  },
  {
    name: "038_research_blob_cleanup",
    filePath: path.join(process.cwd(), "prisma/migrations/038_research_blob_cleanup/migration.sql"),
  },
  {
    name: "039_native_decision_gates",
    filePath: path.join(process.cwd(), "prisma/migrations/039_native_decision_gates/migration.sql"),
    // 042 rebuilds the same catalog forward-only, so either receipt settles the
    // other. Symmetric: whichever ran first leaves the other with no work.
    alternatives: ["042_native_decision_gates_repair"],
  },
  {
    name: "040_release_authorization",
    filePath: path.join(process.cwd(), "prisma/migrations/040_release_authorization/migration.sql"),
  },
  {
    name: "041_portfolio_capacity_ledger",
    filePath: path.join(process.cwd(), "prisma/migrations/041_portfolio_capacity_ledger/migration.sql"),
  },
  {
    // Forward-only repair for the exact partial state a failed 039 leaves
    // behind. NOT environment-scoped: it stays genuinely applicable anywhere
    // 039 has not reached a finished receipt, which is the only situation it
    // exists for. A clean 039 receipt is what retires it, via `alternatives`.
    name: "042_native_decision_gates_repair",
    filePath: path.join(process.cwd(), "prisma/migrations/042_native_decision_gates_repair/migration.sql"),
    alternatives: ["039_native_decision_gates"],
  },
  {
    name: "043_decision_evidence_refs",
    filePath: path.join(process.cwd(), "prisma/migrations/043_decision_evidence_refs/migration.sql"),
  },
  {
    name: "044_now_policy_application_evidence",
    filePath: path.join(process.cwd(), "prisma/migrations/044_now_policy_application_evidence/migration.sql"),
  },
  {
    name: "045_now_gate_shadow_evaluations",
    filePath: path.join(process.cwd(), "prisma/migrations/045_now_gate_shadow_evaluations/migration.sql"),
  },
  {
    name: "046_shared_comments",
    filePath: path.join(process.cwd(), "prisma/migrations/046_shared_comments/migration.sql"),
  },
  {
    name: "047_preview_automation",
    filePath: path.join(process.cwd(), "prisma/migrations/047_preview_automation/migration.sql"),
    // The ephemeral preview harness (preview_automation_* tables) exists only
    // where preview automation runs. Production has none, so this would sit
    // pending there forever and mask real drift. Development keeps it because
    // the Prisma models live in schema.prisma and dev DBs are built with
    // `db push`, so dev parity must not change.
    environments: ["development", "preview"],
  },
  {
    // Migration receipts use full names, so independently chosen 047 prefixes coexist.
    name: "047_capability_packs",
    filePath: path.join(process.cwd(), "prisma/migrations/047_capability_packs/migration.sql"),
  },
  {
    name: "048_legacy_decision_review_repair",
    filePath: path.join(process.cwd(), "prisma/migrations/048_legacy_decision_review_repair/migration.sql"),
  },
  {
    name: "047_research_voice_control_plane",
    filePath: path.join(process.cwd(), "prisma/migrations/047_research_voice_control_plane/migration.sql"),
  },
  {
    name: "049_agent_identity",
    filePath: path.join(process.cwd(), "prisma/migrations/049_agent_identity/migration.sql"),
  },
  {
    name: "049_research_participant_voice",
    filePath: path.join(process.cwd(), "prisma/migrations/049_research_participant_voice/migration.sql"),
  },
  {
    name: "050_pm_interviews",
    filePath: path.join(process.cwd(), "prisma/migrations/050_pm_interviews/migration.sql"),
  },
  {
    name: "051_pm_agent_handoff",
    filePath: path.join(process.cwd(), "prisma/migrations/051_pm_agent_handoff/migration.sql"),
  },
  {
    name: "050_experiment_not_pursued",
    filePath: path.join(process.cwd(), "prisma/migrations/050_experiment_not_pursued/migration.sql"),
  },
  {
    name: "051_decision_task_bridge",
    filePath: path.join(process.cwd(), "prisma/migrations/051_decision_task_bridge/migration.sql"),
  },
  {
    name: "052_research_evidence_promotion",
    filePath: path.join(process.cwd(), "prisma/migrations/052_research_evidence_promotion/migration.sql"),
  },
  {
    // 053, not a second 052: ADR-0012 accepts the existing duplicate numbers but
    // directs that no further ones be added, and #234 took 052.
    name: "053_shared_field_option_sets",
    filePath: path.join(process.cwd(), "prisma/migrations/053_shared_field_option_sets/migration.sql"),
  },
  {
    // Multiple independent 054s/055s landed concurrently — accepted per the
    // same duplicate-number precedent noted above; the runner keys on exact
    // name, not number. Do NOT renumber any of these to "resolve" the
    // collision — some are already applied under their exact name in the
    // shared compass_preview schema, so renaming would orphan their receipt
    // and re-run the DDL.
    name: "054_research_study_artifact",
    filePath: path.join(process.cwd(), "prisma/migrations/054_research_study_artifact/migration.sql"),
  },
  {
    name: "054_workspace_wip_limits",
    filePath: path.join(process.cwd(), "prisma/migrations/054_workspace_wip_limits/migration.sql"),
  },
  {
    name: "054_webauthn_authenticators",
    filePath: path.join(process.cwd(), "prisma/migrations/054_webauthn_authenticators/migration.sql"),
  },
  {
    name: "055_workspace_launch_workflow_flag",
    filePath: path.join(process.cwd(), "prisma/migrations/055_workspace_launch_workflow_flag/migration.sql"),
  },
  {
    name: "055_oauth_authorization_server",
    filePath: path.join(process.cwd(), "prisma/migrations/055_oauth_authorization_server/migration.sql"),
  },
  {
    name: "056_agent_scoped_oauth_binding",
    filePath: path.join(process.cwd(), "prisma/migrations/056_agent_scoped_oauth_binding/migration.sql"),
  },
  {
    // Must stay ordered after 056 and must not be applied without the stage-2
    // consent screen deployed: it revokes every live OAuth token, and the
    // screen is the only thing that can mint a replacement.
    name: "057_oauth_forced_reconsent",
    filePath: path.join(process.cwd(), "prisma/migrations/057_oauth_forced_reconsent/migration.sql"),
  },
  {
    name: "058_oauth_authorization_events",
    filePath: path.join(process.cwd(), "prisma/migrations/058_oauth_authorization_events/migration.sql"),
  },
  {
    name: "059_geode_document_storage",
    filePath: path.join(process.cwd(), "prisma/migrations/059_geode_document_storage/migration.sql"),
  },
  {
    name: "060_workspace_updates",
    filePath: path.join(process.cwd(), "prisma/migrations/060_workspace_updates/migration.sql"),
  },
  {
    name: "061_product_analytics",
    filePath: path.join(process.cwd(), "prisma/migrations/061_product_analytics/migration.sql"),
  },
  {
    name: "062_mcp_connectors",
    filePath: path.join(process.cwd(), "prisma/migrations/062_mcp_connectors/migration.sql"),
  },
  {
    name: "063_metrics_dashboard",
    filePath: path.join(process.cwd(), "prisma/migrations/063_metrics_dashboard/migration.sql"),
  },
  {
    // Adds the Solution scoring slot next to 019_scoring_models's Opportunity
    // one — see that migration's header comment for the shared conventions.
    name: "064_solution_scoring",
    filePath: path.join(process.cwd(), "prisma/migrations/064_solution_scoring/migration.sql"),
  },
  {
    // Embedded feedback widget (RFC #298): feedback sources, embed tokens,
    // scoped visitor sessions, auth-handoff nonces, and the per-source auth
    // mode. Aurora DSQL constraints throughout — no foreign keys, one DDL per
    // statement, CREATE INDEX ASYNC, and no constraint (DEFAULT included) on
    // any ADD COLUMN.
    name: "064_embed_feedback_sources",
    filePath: path.join(process.cwd(), "prisma/migrations/064_embed_feedback_sources/migration.sql"),
  },
  {
    // Optional description on review_options, so a tracked decision can carry
    // caller-supplied options. Plain nullable ADD COLUMN (DSQL: no constraints,
    // no index), so it needs no async-wait or postcondition handling.
    name: "065_review_option_description",
    filePath: path.join(process.cwd(), "prisma/migrations/065_review_option_description/migration.sql"),
  },
  {
    // Org-wide member read-only workspace access flag. See migration file
    // header for the DSQL-safe nullable-then-backfill shape.
    name: "065_org_member_workspace_readonly",
    filePath: path.join(process.cwd(), "prisma/migrations/065_org_member_workspace_readonly/migration.sql"),
  },
  {
    name: "066_agent_org_admin_grants",
    filePath: path.join(process.cwd(), "prisma/migrations/066_agent_org_admin_grants/migration.sql"),
  },
  {
    // Nullable answers_json on decision_records: per-question answers for
    // multi-question tracked decisions. Plain nullable ADD COLUMN (DSQL: no
    // constraints, no index), so no async-wait or postcondition handling.
    name: "067_decision_answers",
    filePath: path.join(process.cwd(), "prisma/migrations/067_decision_answers/migration.sql"),
  },
  {
    name: "067_card_sort_rounds",
    filePath: path.join(process.cwd(), "prisma/migrations/067_card_sort_rounds/migration.sql"),
  },
  {
    name: "068_card_sort_new_entries",
    filePath: path.join(process.cwd(), "prisma/migrations/068_card_sort_new_entries/migration.sql"),
  },
  {
    // Following and in-app notifications (ADR, slice 1): follows and
    // notifications tables plus five async indexes, all idempotent. The ADR
    // reserved 065 at authoring time; 065-067 were taken by the time it landed.
    // No backfill; empty tables. The feature stays off until a workspace turns on the following module.
    name: "068_follows_notifications",
    filePath: path.join(process.cwd(), "prisma/migrations/068_follows_notifications/migration.sql"),
  },
  {
    // Direct workspace_id on solutions and objectives (ADR Phase 0). Schema half
    // is plain nullable ADD COLUMN + ASYNC indexes; the data half is a batched
    // backfill hook (lib/migrations/workspace-id-on-solution-objective.ts) that
    // must satisfy its zero-NULL and parent-agreement postconditions before the
    // receipt is recorded. Idempotent and resumable.
    name: "068_workspace_id_on_solution_objective",
    filePath: path.join(process.cwd(), "prisma/migrations/068_workspace_id_on_solution_objective/migration.sql"),
  },
  {
    // No DDL. Re-runs 068's backfill + postconditions for rows the previous deploy's
    // instances inserted with a NULL workspace_id after 068's receipt was written.
    // POST it only after the deploy that writes the column has fully rolled out.
    name: "069_workspace_id_residual_backfill",
    filePath: path.join(process.cwd(), "prisma/migrations/069_workspace_id_residual_backfill/migration.sql"),
  },
  {
    // objectives.cycle_id DROP NOT NULL (ADR Phase 1). Single DDL, no data change;
    // the runner hook asserts the column is really nullable before the receipt.
    name: "070_objective_optional_cycle",
    filePath: path.join(process.cwd(), "prisma/migrations/070_objective_optional_cycle/migration.sql"),
  },
  {
    // Typed link tables (ADR Phase 2, PR-1): opportunity_objective_links and
    // solution_key_result_links, created empty with ASYNC indexes. The data half
    // (lib/migrations/typed-link-tables.ts) requires 068 first, backfills
    // Opportunity<->Objective from linked_key_result_id (quarantining cross-workspace
    // and dangling pointers), and must pass its integrity postconditions before the
    // receipt is recorded. Nothing reads these tables yet. Idempotent and resumable.
    name: "071_typed_link_tables",
    filePath: path.join(process.cwd(), "prisma/migrations/071_typed_link_tables/migration.sql"),
  },
  {
    // No DDL. Re-runs 071's idempotent backfill + postconditions for pointers written by instances of the previous deploy
    // after 071's receipt was recorded (stale LEGACY links pruned, missing ones inserted; DIRECT links are never deleted, and
    // a DIRECT link with a missing endpoint or workspace mismatch is reported, not failed on). Explicit-only, like 069:
    // POST it only after the code that dual-writes the legacy pointer and its link has fully rolled out.
    name: "072_typed_links_residual_backfill",
    filePath: path.join(process.cwd(), "prisma/migrations/072_typed_links_residual_backfill/migration.sql"),
  },
  {
    // Two nullable columns on workspaces (the workspace thinking model and its
    // label overrides). Plain ADD COLUMN IF NOT EXISTS (DSQL: no constraints, no
    // index, no backfill), so no async-wait or postcondition hook. Nothing reads
    // them until the code PR that follows this migration being applied. Not
    // explicit-only: unlike 069/072 it has no rollout dependency and is idempotent.
    name: "073_workspace_thinking_model",
    filePath: path.join(process.cwd(), "prisma/migrations/073_workspace_thinking_model/migration.sql"),
  },
  {
    // Portal Home widget layout: one new table (portal_home_layouts) and one unique ASYNC index,
    // all IF NOT EXISTS, no backfill. The hook asserts the table shape and a valid, ready,
    // unique index before the receipt is recorded. Nothing reads the table until the code ships.
    name: "074_portal_home_layout",
    filePath: path.join(process.cwd(), "prisma/migrations/074_portal_home_layout/migration.sql"),
  },
  {
    // Two nullable columns on roadmap_items (auto_created, schedule_edited_at) for building the roadmap
    // from Discovery. Plain ADD COLUMN IF NOT EXISTS (DSQL: no constraints, no index, no backfill: NULL is
    // every existing row's correct state). The hook asserts both columns exist, are typed and are nullable
    // before the receipt. Not explicit-only: no rollout dependency and idempotent.
    name: "075_roadmap_item_provenance",
    filePath: path.join(process.cwd(), "prisma/migrations/075_roadmap_item_provenance/migration.sql"),
  },
  {
    // External / manual research studies: five nullable ADD COLUMNs on research_studies and
    // research_sessions. Plain ADD COLUMN IF NOT EXISTS: no index, no backfill, no hook.
    name: "076_research_external_studies",
    filePath: path.join(process.cwd(), "prisma/migrations/076_research_external_studies/migration.sql"),
  },
  {
    // Screenshot thumbnails for Artifact revisions: seven nullable ADD COLUMN IF NOT EXISTS statements on
    // artifact_revisions (DSQL: no DEFAULT/NOT NULL on ADD COLUMN, no index, no backfill). The hook asserts
    // all seven columns exist with the expected types and are nullable before the receipt is recorded.
    // Not explicit-only: no rollout dependency and idempotent. Nothing reads the columns until the code ships.
    name: "077_artifact_screenshots",
    filePath: path.join(process.cwd(), "prisma/migrations/077_artifact_screenshots/migration.sql"),
  },
  {
    // Slide-deck Artifacts: nullable artifacts.kind (NULL = DOCUMENT) and nullable
    // comment_element_anchors.slide_index. Plain ADD COLUMN IF NOT EXISTS (DSQL: no
    // constraints, no index, no backfill), so no async-wait or postcondition hook.
    // schema.prisma declares both columns, so apply this before relying on the slide-deck code, like 073.
    name: "078_artifact_slide_decks",
    filePath: path.join(process.cwd(), "prisma/migrations/078_artifact_slide_decks/migration.sql"),
  },
  {
    // Saved roadmap views: one new table plus one non-unique async index (org, workspace).
    // The 079 postcondition verifies the table shape and that the index is valid and ready.
    name: "079_roadmap_views",
    filePath: path.join(process.cwd(), "prisma/migrations/079_roadmap_views/migration.sql"),
  },
  {
    // Background agent runs: durable agent_runs + append-only agent_run_events.
    name: "069_background_agent_runs",
    filePath: path.join(process.cwd(), "prisma/migrations/069_background_agent_runs/migration.sql"),
  },
  {
    // Agent SDK session pointer (one row per conversation, PK conversation_id): no index,
    // so no async-wait. The 082 postcondition verifies the columns and the primary key.
    name: "080_agent_sessions",
    filePath: path.join(process.cwd(), "prisma/migrations/080_agent_sessions/migration.sql"),
  },
  {
    // Audit + per-turn budget for the agent-only web_search tool: one new table
    // keyed by (credential_id, seq), no secondary index, so no async-wait. The 081
    // postcondition verifies the columns and the composite primary key.
    name: "081_agent_web_searches",
    filePath: path.join(process.cwd(), "prisma/migrations/081_agent_web_searches/migration.sql"),
  },
  {
    // Multi-user agent conversations: participants table with a unique
    // (conversation, user) index and a (user, workspace) index, plus nullable
    // agent_messages.author_user_id. No backfill: the owner stays AgentConversation.user_id.
    // The 082 postcondition verifies the columns and that both indexes are valid and ready.
    name: "082_agent_conversation_participants",
    filePath: path.join(process.cwd(), "prisma/migrations/082_agent_conversation_participants/migration.sql"),
  },
  {
    name: "090_v0_chat_artifacts",
    filePath: path.join(process.cwd(), "prisma/migrations/090_v0_chat_artifacts/migration.sql"),
  },
  {
    // Generic entity_links table (ADR phase 1): one new empty table plus a unique pair index and two
    // non-unique async indexes. No readers, writers or backfill. The 091 postcondition verifies the
    // columns and that all three indexes are valid and ready.
    name: "091_entity_links",
    filePath: path.join(process.cwd(), "prisma/migrations/091_entity_links/migration.sql"),
  },
  {
    // Human-readable work item IDs, schema half (ADR "Human-readable work item IDs"): nullable seq_prefix and
    // seq_number on 14 tables, nullable workspace_id on key_results and assumptions, the workspace_sequences
    // counter, and one unique async index per table. Numbering existing rows is migration 093; 094 is its explicit-only residual pass.
    // The 092 postcondition verifies the columns and that every index is valid, ready and unique.
    name: "092_work_item_ids",
    filePath: path.join(process.cwd(), "prisma/migrations/092_work_item_ids/migration.sql"),
  },
  {
    // No DDL. Fills key_results / assumptions workspace_id from the parent, then numbers every existing row per
    // (workspace, type) from the workspace_sequences counter. The hook proves zero NULLs, no duplicates and
    // counters ahead of the highest number before the receipt.
    name: "093_work_item_ids_backfill",
    filePath: path.join(process.cwd(), "prisma/migrations/093_work_item_ids_backfill/migration.sql"),
  },
  {
    // No DDL. Re-runs 093's backfill + postconditions for rows the previous deploy's instances inserted without a
    // number after 093's receipt. POST it only after the deploy that allocates numbers has fully rolled out.
    name: "094_work_item_ids_residual_backfill",
    filePath: path.join(process.cwd(), "prisma/migrations/094_work_item_ids_residual_backfill/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY. Backfills entity_links from opportunity_objective_links (origin preserved) and from the
    // opportunities.linked_key_result_id pointer. Inconsistent legacy rows are quarantined and reported, never linked or deleted. The hook
    // proves its postconditions before the receipt. POST it by name after the mirroring code and flag are live; never untargeted.
    name: "095_entity_links_backfill_opportunity",
    filePath: path.join(process.cwd(), "prisma/migrations/095_entity_links_backfill_opportunity/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY. Backfills entity_links from artifact_links (Solution and TRACKED_DECISION targets). Inconsistent legacy rows are
    // quarantined and reported, never linked or deleted. The hook proves its postconditions before the receipt. POST it by name after the
    // mirroring code and flag are live; never untargeted.
    name: "096_entity_links_backfill_artifact",
    filePath: path.join(process.cwd(), "prisma/migrations/096_entity_links_backfill_artifact/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY. Backfills entity_links (TASK_REFERENCES) from task_links, DECISION stored as REVIEW_REQUEST. Inconsistent legacy rows
    // are quarantined and reported, never linked or deleted. The hook proves its postconditions before the receipt. POST it by name after the
    // mirroring code and COMPASS_ENTITY_LINKS_TASK_MIRROR are live; never untargeted.
    name: "097_entity_links_backfill_task",
    filePath: path.join(process.cwd(), "prisma/migrations/097_entity_links_backfill_task/migration.sql"),
  },
  {
    // Cloud agents as first-class identities, PR1: six nullable columns on agents (kind, owner_type, owner_workspace_id,
    // instructions, model, invoke_policy) and one async owner_workspace_id index. No backfill: NULL reads as
    // EXTERNAL / USER. The 098 postcondition proves the columns and that the index is valid and ready.
    name: "098_agent_kind_and_workspace_owner",
    filePath: path.join(process.cwd(), "prisma/migrations/098_agent_kind_and_workspace_owner/migration.sql"),
  },
  {
    // owner_user_id DROP NOT NULL, split from 098 so a DSQL refusal cannot block 098's receipt. WORKSPACE-owned agent creation
    // must not ship until both 098 and 099 are confirmed applied. The postcondition proves the column is really nullable.
    name: "099_agent_owner_user_nullable",
    filePath: path.join(process.cwd(), "prisma/migrations/099_agent_owner_user_nullable/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY. Backfills entity_links (SOLUTION_TARGETS_KEY_RESULT) from solution_key_result_links, closing the phase 4 "new-only"
    // gap before the Solution-KR read flip. Inconsistent legacy rows are quarantined and reported, never linked or deleted. The hook proves its
    // postconditions before the receipt. POST it by name after the mirroring code and COMPASS_ENTITY_LINKS_SOLUTION_KR_MIRROR are live; never
    // untargeted. Shares the numeric prefix 098 with the agent migration (duplicate prefixes are accepted, ADR-0012); the name is unique.
    name: "098_entity_links_backfill_solution_key_result",
    filePath: path.join(process.cwd(), "prisma/migrations/098_entity_links_backfill_solution_key_result/migration.sql"),
  },
  {
    // Generic saved views, step 2: one nullable surface column on roadmap_views plus one async (org, workspace, surface) index.
    // The hook backfills legacy rows (NULL workspace -> ROADMAP_ORG, else ROADMAP_WORKSPACE) in bounded batches and proves
    // the column, the index and zero NULLs before the receipt. NULL stays readable as legacy, so code does not wait on it.
    name: "100_saved_views_surface",
    filePath: path.join(process.cwd(), "prisma/migrations/100_saved_views_surface/migration.sql"),
  },
  {
    // Cloud agents phase 2 (run as the agent): nullable agent_id and invoked_by_user_id on agent_runs plus two async indexes. No backfill:
    // NULL agent_id reads as the built-in agent. The postcondition proves the columns and that both indexes are valid and ready.
    name: "100_agent_runs_agent_attribution",
    filePath: path.join(process.cwd(), "prisma/migrations/100_agent_runs_agent_attribution/migration.sql"),
  },
  {
    // Cloud agents phase 3 (defaults): workspace_default_agents and user_default_agents, each with one unique async index. No backfill:
    // no row means "no default" and falls through to the built-in agent. The postcondition proves the columns and both unique indexes.
    name: "101_agent_default_selection",
    filePath: path.join(process.cwd(), "prisma/migrations/101_agent_default_selection/migration.sql"),
  },
  {
    // Cloud agents phase 4 (caps): two nullable integer columns on agents (max_concurrent_runs, max_runs_per_day); NULL = the default cap.
    // No index (the counts use migration 100's agent_runs index) and no backfill. The postcondition proves both columns.
    name: "102_agent_run_caps",
    filePath: path.join(process.cwd(), "prisma/migrations/102_agent_run_caps/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY and TARGETED. Creates the shared "Compass Agent" (CLOUD, WORKSPACE-owned, WRITE grant by a current administrator,
    // workspace default if none) in the workspaces named by COMPASS_SHARED_AGENT_WORKSPACE_IDS; refuses when none are named. Idempotent.
    name: "103_shared_compass_agent_bootstrap",
    filePath: path.join(process.cwd(), "prisma/migrations/103_shared_compass_agent_bootstrap/migration.sql"),
  },
  {
    // Two async created_at indexes (agent_run_events, agent_messages) for the agent-data retention job. Optional for correctness: the job
    // runs without them, only slower. The 104 postcondition proves both indexes exist and are valid.
    name: "104_agent_retention_indexes",
    filePath: path.join(process.cwd(), "prisma/migrations/104_agent_retention_indexes/migration.sql"),
  },
  {
    name: "105_workspace_agent_github_repos",
    filePath: path.join(process.cwd(), "prisma/migrations/105_workspace_agent_github_repos/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY. Residual pass for 095: re-runs the same idempotent opportunity backfill + postconditions for links written while
    // COMPASS_ENTITY_LINKS_OPPORTUNITY_MIRROR was off (the runner never re-runs an applied 095). POST it by name after the mirror flag is on.
    name: "106_entity_links_residual_opportunity",
    filePath: path.join(process.cwd(), "prisma/migrations/106_entity_links_residual_opportunity/migration.sql"),
  },
  {
    // Workspace modules (docs/adr-workspace-modules.md): the workspace_modules table plus one unique async index, and the hook folds
    // workspaces.launch_workflow_enabled into launch_workflow rows (insert-if-missing). The legacy column stays. Nothing reads the
    // table until the code ships, and the code tolerates it being unapplied.
    name: "107_workspace_modules",
    filePath: path.join(process.cwd(), "prisma/migrations/107_workspace_modules/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY. Enables, for every existing workspace without a row, each module whose legacy COMPASS_*/WORKSPACE_UPDATES_*/
    // FOLLOWING_* flag is exactly "1" in the environment that runs it. Reads the old flags at run time; unset flags write nothing. Idempotent.
    name: "108_workspace_modules_legacy_flag_backfill",
    filePath: path.join(process.cwd(), "prisma/migrations/108_workspace_modules_legacy_flag_backfill/migration.sql"),
  },
  {
    // Per-user "reviewed" flag for the agent board: one new table (agent_conversation_reviews) with a unique (conversation, user) async index
    // and a (user, workspace) async index. No backfill and no existing table touched. The 109 postcondition verifies the columns and that both
    // indexes are valid and ready, before the receipt is written.
    name: "109_agent_conversation_reviews",
    filePath: path.join(process.cwd(), "prisma/migrations/109_agent_conversation_reviews/migration.sql"),
  },
  {
    // Workspace BYOK Anthropic API key: two nullable TEXT columns on workspaces (ciphertext + last four). No index, no backfill, no FK.
    // The 110 postcondition proves both columns exist. The code tolerates the migration being unapplied (no key stored).
    name: "110_workspace_anthropic_api_key",
    filePath: path.join(process.cwd(), "prisma/migrations/110_workspace_anthropic_api_key/migration.sql"),
  },
  {
    // Agent UI control: two additive tables (ui_sessions, ui_commands) plus three ASYNC indexes. IF NOT EXISTS throughout, no data writes, no FKs.
    name: "110_agent_ui_control",
    filePath: path.join(process.cwd(), "prisma/migrations/110_agent_ui_control/migration.sql"),
  },
  {
    // Developer sandbox class: agents.sandbox_class and workspaces.agent_developer_sandbox_enabled (both nullable, no backfill) plus the
    // agent_runtime_snapshots table with a unique async index on sandbox_class. The 110 postcondition verifies the columns and that the index
    // is valid and ready, before the receipt is written.
    name: "110_agent_sandbox_class",
    filePath: path.join(process.cwd(), "prisma/migrations/110_agent_sandbox_class/migration.sql"),
  },
  // Four new tables for the external artifact share (link + one password, optional email
  // commenting). Nothing is added to `artifacts`, so the code can ship before this is applied.
  // The 110 postcondition verifies the columns and that every index is valid and ready.
  {
    name: "110_artifact_external_share",
    filePath: path.join(process.cwd(), "prisma/migrations/110_artifact_external_share/migration.sql"),
  },
  {
    // Per-agent git author: agents.git_author_name and agents.git_author_email (both nullable, no backfill, no index).
    name: "111_agent_git_author",
    filePath: path.join(process.cwd(), "prisma/migrations/111_agent_git_author/migration.sql"),
  },
  {
    // agent_conversations.archived_at (nullable, no backfill, no index). NULL = active, so code may ship before this applies.
    name: "112_agent_conversation_archive",
    filePath: path.join(process.cwd(), "prisma/migrations/112_agent_conversation_archive/migration.sql"),
  },
  {
    // (RM-19 from main; kept ahead of this branch's 113/114)
    // No DDL, EXPLICIT-ONLY. Backfills entity_links (CONVERSATION_CREATED) from the legacy AGENT_CONVERSATION task links (RM-19). Inconsistent legacy
    // rows are quarantined and reported, never linked or deleted. The hook proves its postconditions before the receipt. POST it by name after the
    // code that writes the conversation link types is live; never untargeted.
    name: "113_entity_links_backfill_conversation",
    filePath: path.join(process.cwd(), "prisma/migrations/113_entity_links_backfill_conversation/migration.sql"),
  },
  {
    // docs.published_at / published_by_id (nullable, no backfill, no index). NULL = private, so code may ship before this applies.
    // The hook asserts both columns exist, are typed and are nullable before the receipt.
    name: "113_doc_publishing",
    filePath: path.join(process.cwd(), "prisma/migrations/113_doc_publishing/migration.sql"),
  },
  {
    // portal_home_layouts.draft_template / published_template (nullable VARCHAR, no default: DSQL; NULL = editorial). Hook asserts both.
    name: "114_portal_home_template",
    filePath: path.join(process.cwd(), "prisma/migrations/114_portal_home_template/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY. Moves the COMMENT and AGENT_CONVERSATION task_links rows into entity_links (TASK_CREATED_FROM), insert-only, so
    // task_links can be dropped without losing them. Inconsistent legacy rows are reported, never copied or deleted. The hook proves its
    // postconditions (per-type pair-set and row-count equality) before the receipt. POST it by name after the code that writes and reads
    // TASK_CREATED_FROM is live; never untargeted. Until it runs the readers fall back to the not-yet-moved task_links rows.
    name: "115_entity_links_task_link_move",
    filePath: path.join(process.cwd(), "prisma/migrations/115_entity_links_task_link_move/migration.sql"),
  },
  {
    // IRREVERSIBLE, EXPLICIT-ONLY, never untargeted. Drops task_links, artifact_links, opportunity_objective_links, solution_key_result_links and the
    // column opportunities.linked_key_result_id, but only after a hard read-only preflight (115 applied, every live legacy pair present in
    // entity_links, entityLinksTaskLinkMove.unmoved = 0) passes; otherwise it throws and drops nothing. The DDL lives in the hook, not the .sql file,
    // so nothing runs before the preflight. Follow docs/maintenance/entity-links-legacy-drop.md, including the backup, before POSTing it.
    name: "116_entity_links_drop_legacy_tables",
    filePath: path.join(process.cwd(), "prisma/migrations/116_entity_links_drop_legacy_tables/migration.sql"),
  },
  {
    // docs.kind (nullable VARCHAR(30), no default/index/FK/enum): what a doc is in the Library. NULL = no type, so code may ship before this applies.
    // The hook asserts the column exists, is varchar and is nullable before the receipt.
    name: "117_doc_kind",
    filePath: path.join(process.cwd(), "prisma/migrations/117_doc_kind/migration.sql"),
  },
  {
    // No DDL, EXPLICIT-ONLY. Sets docs.kind for existing docs from their title and parent page (ADR / QA_REPORT / DESIGN; anything the rules do not place
    // stays NULL). Only NULL rows are written, so a kind someone already set is never overwritten; updated_at is untouched. The hook proves its postcondition
    // (no classifiable doc still NULL) before the receipt. POST it by name after 117_doc_kind is applied; never untargeted.
    name: "118_doc_kind_backfill",
    filePath: path.join(process.cwd(), "prisma/migrations/118_doc_kind_backfill/migration.sql"),
  },
  {
    // Rich agent board cards: five nullable columns across agent_conversations (squad_id, summary, pr_url) and agent_runs (substatus, current_activity).
    // No default, backfill, index, or FK (DSQL). The hook asserts all five columns exist, are typed and are nullable before the receipt.
    name: "119_agent_board_rich_cards",
    filePath: path.join(process.cwd(), "prisma/migrations/119_agent_board_rich_cards/migration.sql"),
  },
  {
    // Durable child-agent projection: one new table (agent_child_runs) plus three ASYNC indexes (unique (run, native_agent_id), (conversation, started_at),
    // and (workspace, conversation)). Additive: no existing table touched, no backfill, no FK. The 120 postcondition proves all columns and indexes.
    name: "120_agent_child_runs",
    filePath: path.join(process.cwd(), "prisma/migrations/120_agent_child_runs/migration.sql"),
  },
  {
    // Interactive agent run controls: two new tables (agent_inbox_items, agent_scheduled_wakeups) plus six ASYNC indexes.
    // Additive: no existing table touched, no backfill, no FK. The 121 postcondition proves all columns and indexes.
    name: "121_agent_interactive_controls",
    filePath: path.join(process.cwd(), "prisma/migrations/121_agent_interactive_controls/migration.sql"),
  },
  {
    // Personal Workspace/Squad orchestrator configuration & conversation supervision (agent_orchestrators,
    // agent_conversation_supervision) plus five ASYNC indexes. Additive: no existing table touched, no backfill, no FK.
    name: "122_agent_orchestrator_supervision",
    filePath: path.join(process.cwd(), "prisma/migrations/122_agent_orchestrator_supervision/migration.sql"),
  },
  {
    // Durable two-stage wakeup state machine for an AgentOrchestrator (agent_orchestrator_wakeups) plus four ASYNC indexes.
    // Additive: no existing table touched, no backfill, no FK. The 123 postcondition proves all columns and indexes.
    name: "123_agent_orchestrator_wakeups",
    filePath: path.join(process.cwd(), "prisma/migrations/123_agent_orchestrator_wakeups/migration.sql"),
  },
  {
    // Audit + per-turn budget for the agent-only web_fetch tool: one new table keyed by (credential_id, seq),
    // no secondary index, so no async-wait. Additive, no backfill, no FK. The 124 postcondition verifies the
    // columns and the composite primary key.
    name: "124_agent_web_fetches",
    filePath: path.join(process.cwd(), "prisma/migrations/124_agent_web_fetches/migration.sql"),
  },
  {
    // portal_sessions.workspace_id + portal_verification_tokens.workspace_id (nullable UUID, no default/index/FK: DSQL). Binds a portal
    // session to the workspace that issued it (GHSA-8734-6xx5-cwf6). Additive, no backfill; NULL (pre-binding) sessions are never honored. Hook asserts both.
    name: "125_portal_session_workspace",
    filePath: path.join(process.cwd(), "prisma/migrations/125_portal_session_workspace/migration.sql"),
  },
  {
    // custom_field_inheritance_rules (TASK-101): one additive table plus three ASYNC indexes (two unique), IF NOT EXISTS, no FKs, no data writes.
    // The code treats a missing table as "no rules", so it may ship before this applies. The hook asserts columns and index readiness before the receipt.
    name: "113_custom_field_inheritance_rules",
    filePath: path.join(process.cwd(), "prisma/migrations/113_custom_field_inheritance_rules/migration.sql"),
  },
  {
    // Unified Conversations model (OPP-67 / SOL-117): twelve nullable columns across agent_conversations and agent_messages.
    // Additive: no default, no backfill, no index, no FK. The 125 postcondition proves all twelve columns.
    name: "125_unified_conversations",
    filePath: path.join(process.cwd(), "prisma/migrations/125_unified_conversations/migration.sql"),
  },
  {
    // external_links (new table, two async indexes): links from Solutions and Tasks to external resources (ADR-0028). Additive.
    name: "126_external_links",
    filePath: path.join(process.cwd(), "prisma/migrations/126_external_links/migration.sql"),
  },
  {
    // doc_versions.version_number (nullable, no default: DSQL): the v1, v2 number of a version pinned for a decision request. Additive.
    name: "126_doc_version_numbers",
    filePath: path.join(process.cwd(), "prisma/migrations/126_doc_version_numbers/migration.sql"),
  },
  {
    // Advisory votes on tracked Decisions (ADR-0030): one new table (decision_votes) with a unique async index on
    // (request, revision, question, voter). No backfill and no existing table touched. The 127 postcondition verifies the columns and
    // that the index is valid and ready, before the receipt is written.
    name: "127_decision_votes",
    filePath: path.join(process.cwd(), "prisma/migrations/127_decision_votes/migration.sql"),
  },
  {
    // Optional Task.startDate: one nullable tasks.start_date column. Additive: no default, backfill, index or FK.
    name: "128_task_start_date",
    filePath: path.join(process.cwd(), "prisma/migrations/128_task_start_date/migration.sql"),
  },
  {
    // agent_messages.run_id (nullable UUID) plus one async index: links an assistant message to the run that produced it so
    // spend is counted once (ADR-0032). Additive, no backfill, no FK. Apply BEFORE the code that maps the column ships.
    name: "129_agent_message_run_id",
    filePath: path.join(process.cwd(), "prisma/migrations/129_agent_message_run_id/migration.sql"),
  },
  {
    name: "130_agent_sandbox_operations",
    filePath: path.join(process.cwd(), "prisma/migrations/130_agent_sandbox_operations/migration.sql"),
  },
  {
    name: "131_workspace_import_recovery",
    filePath: path.join(process.cwd(), "prisma/migrations/131_workspace_import_recovery/migration.sql"),
  },
  {
    // agent_run_channels (new table, one async expires_at index): which app container reads a run's events over the experimental run
    // channel (AGENT_RUN_CHANNEL=1). Additive, no backfill, no FK. Nothing reads or writes it while the flag is off.
    name: "132_agent_run_channels",
    filePath: path.join(process.cwd(), "prisma/migrations/132_agent_run_channels/migration.sql"),
  },
  {
    // Per-agent execution harness: one nullable VARCHAR(30) ADD COLUMN on agents. Additive, DSQL-safe, no backfill, no index.
    name: "133_agent_harness",
    filePath: path.join(process.cwd(), "prisma/migrations/133_agent_harness/migration.sql"),
  },
  {
    // Per-user idle-thread recap view and dismissal watermarks: three nullable ADD COLUMNs on agent_conversation_reviews. Additive, DSQL-safe, no backfill, no index.
    name: "134_agent_thread_recap",
    filePath: path.join(process.cwd(), "prisma/migrations/134_agent_thread_recap/migration.sql"),
  },
];

const MIGRATIONS_BY_NAME = new Map(MIGRATIONS.map((migration) => [migration.name, migration]));

/**
 * Derives the deployment environment from a schema NAME.
 *
 * The runner is handed a schema string, not the env vars `getActiveSchema()`
 * read, so the name is the only signal available. Recognized shapes, matching
 * `lib/schema.ts` and `scripts/preview-automation/database.ts`:
 *
 *   - `compass_pr_{prId}_{12 hex}` → preview (isolated per-PR automation schema;
 *     this prefix is fixed by `assertSchema`, not configurable)
 *   - `*_prod`    → production
 *   - `*_preview` → preview
 *   - `*_dev`     → development
 *
 * Only the suffix is matched, because the prefix is configurable via `PGSCHEMA`.
 *
 * SAFETY: returns null for anything unrecognized, and null means "applicable
 * everywhere" downstream (see `migrationApplicability`). A name this function
 * fails to parse must never cause a migration to be silently skipped — failing
 * open costs a pending migration that cannot apply; failing closed would cost a
 * migration that should have applied and didn't.
 */
export function resolveSchemaEnvironment(schema: string): MigrationEnvironment | null {
  if (/^compass_pr_[1-9]\d{0,9}_[a-f0-9]{12}$/.test(schema)) return "preview";
  if (/_prod$/.test(schema)) return "production";
  if (/_preview$/.test(schema)) return "preview";
  if (/_dev$/.test(schema)) return "development";
  return null;
}

/**
 * The applied migration that stands in for `name`, or null. Generalizes what
 * used to be an inline "039 counts as done when 042 is applied" check, in both
 * directions, for any pair declared via `alternatives`.
 */
export function satisfyingAlternative(name: string, applied: ReadonlySet<string>): string | null {
  if (applied.has(name)) return null;
  for (const alternative of MIGRATIONS_BY_NAME.get(name)?.alternatives ?? []) {
    if (applied.has(alternative)) return alternative;
  }
  return null;
}

/**
 * Whether an unapplied migration still has work to do in this schema, and if
 * not, a human-readable reason for the status report.
 */
export function migrationApplicability(
  migration: MigrationEntry,
  environment: MigrationEnvironment | null,
  applied: ReadonlySet<string>,
): { applicable: boolean; reason: string | null } {
  // `environment === null` deliberately skips the scope test entirely: an
  // unrecognized schema name must not narrow the applicable set.
  if (environment && migration.environments && !migration.environments.includes(environment)) {
    return { applicable: false, reason: `scoped to ${migration.environments.join(", ")}` };
  }
  const alternative = satisfyingAlternative(migration.name, applied);
  if (alternative) return { applicable: false, reason: `satisfied by ${alternative}` };
  return { applicable: true, reason: null };
}

/**
 * Splits the not-yet-applied manifest into what this schema should still run
 * and what it never will, with reasons. Both the status report and the apply
 * path read from this so they can never disagree.
 */
export function partitionPendingMigrations(schema: string, applied: ReadonlySet<string>) {
  const environment = resolveSchemaEnvironment(schema);
  const pending: MigrationEntry[] = [];
  const notApplicable: { name: string; reason: string }[] = [];
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.name)) continue;
    const { applicable, reason } = migrationApplicability(migration, environment, applied);
    if (applicable) pending.push(migration);
    else notApplicable.push({ name: migration.name, reason: reason! });
  }
  return { environment, pending, notApplicable };
}

/**
 * One row of `_prisma_migrations` as the status report reads it. The table holds
 * one row per *attempt*, so a migration that failed and was retried has several,
 * and `applied` is `finished_at IS NOT NULL` for that one attempt.
 */
export type MigrationAttempt = { name: string; applied?: boolean };

/**
 * Splits attempt history into the two states an operator has to tell apart,
 * which a flat per-attempt list cannot express:
 *
 * - `unresolved` — deduped names with an unfinished attempt and no finished
 *   receipt anywhere. Genuinely stuck. This is the alert.
 * - `retried` — names whose unfinished attempt was followed (or preceded) by a
 *   finished receipt. Scar tissue in the table with nothing left to do, kept
 *   with its failure count as history.
 *
 * `incomplete` is the raw per-attempt list, unchanged, because it is documented
 * as forensic history and consumers read it that way.
 *
 * The direction of safety here is deliberately the opposite of
 * `partitionPendingMigrations`, which fails *open* on an unrecognized schema so
 * a migration is never silently skipped. Health reporting fails *loud*: an
 * attempt row whose state is not literally `true` or `false` — a NULL from a
 * hand-edited table, a driver that starts handing back `'t'`/`'f'`, a shape
 * change — cannot be called benign, so its migration is reported unresolved
 * even when a finished receipt exists beside it. A stuck migration filed away
 * as history is the failure that must not happen; a spurious alert costs a
 * human one look at the table.
 *
 * Two consequences of that ambiguity rule are worth knowing before reading a
 * status body:
 *
 * - `appliedMigrations` is computed separately and keeps its own fail-open test
 *   (`applied !== false`), so an unclassifiable name appears in *both* it and
 *   `unresolvedMigrations`, and in neither `incompleteMigrations` (which needs a
 *   literal `false`) nor `retriedMigrations`. `unresolvedMigrations` is the only
 *   field that raises the alarm; that asymmetry is deliberate, because redefining
 *   `appliedMigrations` would change a field other consumers already read.
 * - A name can stay unresolved with no retry left to clear it — a failed
 *   decision migration writes its unfinished row before any DDL, so a 039 that
 *   failed and was then repaired by 042 is unresolved forever while also being
 *   `notApplicable`. Read `unresolvedMigrations` against `pending` and
 *   `notApplicable` before concluding work is still owed.
 */
export function classifyMigrationAttempts(rows: readonly MigrationAttempt[]) {
  const finished = new Set<string>();
  const unclassifiable = new Set<string>();
  const failures = new Map<string, number>();
  const order: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!seen.has(row.name)) { seen.add(row.name); order.push(row.name); }
    if (row.applied === true) finished.add(row.name);
    else if (row.applied === false) failures.set(row.name, (failures.get(row.name) ?? 0) + 1);
    else unclassifiable.add(row.name);
  }
  const unresolved = order.filter((name) => unclassifiable.has(name) || (failures.has(name) && !finished.has(name)));
  const retried = order
    .filter((name) => !unclassifiable.has(name) && failures.has(name) && finished.has(name))
    .map((name) => ({ name, failedAttempts: failures.get(name)! }));
  return { incomplete: rows.filter((row) => row.applied === false).map((row) => row.name), unresolved, retried };
}

const DECISION_GATE_TABLES = ["review_requests", "review_revisions", "review_options", "decision_records", "decision_applications", "decision_evidence_refs", "now_policy_application_evidence", "now_gate_evaluations", "release_runs", "release_run_tasks", "release_dispatches", "portfolio_capacity_plans", "portfolio_capacity_reservations", "portfolio_capacity_operations"] as const;
const DECISION_GATE_COLUMNS = ["now_commitment_provenance", "now_decision_record_id"] as const;
const DECISION_GATE_INDEXES = ["idx_review_requests_workspace_state", "idx_review_revisions_request_id", "idx_review_options_revision_id", "idx_decision_records_workspace_decided", "idx_decision_records_request_id", "idx_decision_records_option_id", "idx_decision_applications_target", "idx_review_revisions_request_source", "idx_decision_evidence_refs_subject", "idx_now_policy_evidence_workspace_created", "idx_now_gate_evaluations_workspace_created", "idx_now_gate_evaluations_workspace_outcome_created", "idx_now_gate_evaluations_item_created", "idx_release_runs_workspace_state", "idx_release_runs_repository_pr", "idx_release_run_tasks_task_run", "idx_release_dispatches_claim", "idx_release_dispatches_run_status", "idx_capacity_plans_workspace_state", "idx_capacity_reservations_plan_state", "idx_capacity_reservations_item_history", "idx_capacity_reservations_decision", "idx_capacity_operations_plan_action_created"] as const;
const DECISION_GATE_CONSTRAINTS = ["review_requests_pkey", "idx_review_requests_subject_gate", "idx_review_requests_current_revision", "review_revisions_pkey", "idx_review_revisions_request_number", "idx_review_revisions_request_fingerprint", "review_options_pkey", "idx_review_options_revision_action", "decision_records_pkey", "idx_decision_records_revision", "idx_decision_records_idempotency", "decision_applications_pkey", "idx_decision_applications_receipt", "idx_decision_applications_decision_continuation", "decision_evidence_refs_pkey", "idx_decision_evidence_refs_revision_authority", "now_policy_application_evidence_pkey", "idx_now_policy_evidence_receipt", "now_gate_evaluations_pkey", "chk_now_gate_evaluations_mode", "chk_now_gate_evaluations_outcome", "chk_now_gate_evaluations_actor", "chk_roadmap_items_commitment_provenance_not_null", "release_runs_pkey", "idx_release_runs_scope_fingerprint", "idx_release_runs_authorization_decision", "release_run_tasks_pkey", "idx_release_run_tasks_run_task", "release_dispatches_pkey", "idx_release_dispatches_decision_continuation", "idx_release_dispatches_idempotency", "portfolio_capacity_plans_pkey", "idx_capacity_plans_workspace_policy", "idx_capacity_plans_active_workspace", "chk_capacity_plans_active_claim", "portfolio_capacity_reservations_pkey", "idx_capacity_reservations_plan_item", "idx_capacity_reservations_active_item", "chk_capacity_reservations_state_claim", "portfolio_capacity_operations_pkey", "idx_capacity_operations_workspace_key"] as const;
const DECISION_GATE_MIGRATIONS = ["039_native_decision_gates", "040_release_authorization", "041_portfolio_capacity_ledger", "042_native_decision_gates_repair", "043_decision_evidence_refs", "044_now_policy_application_evidence", "045_now_gate_shadow_evaluations"] as const;
const ASYNC_WAIT_MIGRATIONS = [...DECISION_GATE_MIGRATIONS, "047_research_voice_control_plane", "049_agent_identity", "049_research_participant_voice", "050_pm_interviews", "051_pm_agent_handoff", "052_research_evidence_promotion", "053_shared_field_option_sets", "054_webauthn_authenticators", "055_oauth_authorization_server", "056_agent_scoped_oauth_binding", "058_oauth_authorization_events", "059_geode_document_storage", "060_workspace_updates", "061_product_analytics", "062_mcp_connectors", "064_embed_feedback_sources", "067_card_sort_rounds", "068_card_sort_new_entries", "068_follows_notifications", "068_workspace_id_on_solution_objective", "071_typed_link_tables", "074_portal_home_layout", "079_roadmap_views", "069_background_agent_runs", "082_agent_conversation_participants", "091_entity_links", "092_work_item_ids", "098_agent_kind_and_workspace_owner", "100_saved_views_surface", "100_agent_runs_agent_attribution", "101_agent_default_selection", "104_agent_retention_indexes", "107_workspace_modules", "109_agent_conversation_reviews", "110_agent_ui_control", "110_agent_sandbox_class", "110_artifact_external_share", "120_agent_child_runs", "121_agent_interactive_controls", "122_agent_orchestrator_supervision", "123_agent_orchestrator_wakeups", "113_custom_field_inheritance_rules", "126_external_links", "127_decision_votes", "129_agent_message_run_id", "131_workspace_import_recovery", "132_agent_run_channels"] as const;
/** ADR-0012 step 5. Unique first: the idempotency lookup promotion depends on. */
const RESEARCH_EVIDENCE_PROMOTION_INDEXES = ["idx_evidence_workspace_finding_key", "idx_evidence_research_sources_evidence_turn", "idx_evidence_research_synthesis", "idx_evidence_research_sources_turn"] as const;
const RESEARCH_VOICE_CONTROL_PLANE_INDEXES = [
  "idx_research_voice_calls_session_key",
  "idx_research_voice_calls_provider_call",
  "idx_research_voice_calls_worker_token",
  "idx_research_voice_calls_session_status",
  "idx_research_voice_calls_status_lease",
  "idx_research_voice_calls_status_heartbeat",
  "idx_research_voice_calls_participant_token",
  "idx_research_voice_commands_call_key",
  "idx_research_voice_commands_call_status_created",
  "idx_research_voice_commands_session",
  "idx_research_voice_events_call_provider",
  "idx_research_voice_events_call_ordinal",
  "idx_research_voice_events_call_item",
] as const;
const PM_INTERVIEW_INDEXES = ["idx_pm_interviews_study", "idx_pm_interviews_session", "idx_pm_interviews_workspace_created", "idx_pm_interviews_target", "idx_pm_interviews_generation_claim", "idx_pm_interviews_disposition_key"] as const;
type DecisionMigrationName = typeof DECISION_GATE_MIGRATIONS[number]
type DecisionMigrationStep = { id: string; sql?: string; kind: "sql" | "backfill"; async: boolean }
const isDecisionMigration = (name: string): name is DecisionMigrationName => DECISION_GATE_MIGRATIONS.includes(name as DecisionMigrationName)

function decisionMigrationPlan(migration: { name: string; filePath: string }) {
  const raw = readFileSync(migration.filePath, "utf8")
  const statements = raw.split("\n").map((line) => line.replace(/--.*$/, "").trimEnd()).join("\n")
    .split(/;\s*\n/).map((statement) => statement.trim()).filter(Boolean)
    .filter((statement) => !/^(?:BEGIN|COMMIT)$/i.test(statement))
    .map((statement) => statement.endsWith(";") ? statement : `${statement};`)
  const steps: DecisionMigrationStep[] = []
  for (const sql of statements) {
    steps.push({ id: `sql-${steps.length}`, kind: "sql", sql, async: /(?:CREATE\s+(?:UNIQUE\s+)?INDEX\s+ASYNC|ALTER\s+TABLE\s+ASYNC)/i.test(sql) })
    if ((migration.name === "039_native_decision_gates" || migration.name === "042_native_decision_gates_repair") && /ALTER\s+COLUMN\s+"?now_commitment_provenance"?\s+SET\s+DEFAULT/i.test(sql)) {
      steps.push({ id: `backfill-${steps.length}`, kind: "backfill", async: false })
    }
  }
  const fingerprint = createHash("sha256").update(JSON.stringify({ version: 1, name: migration.name, steps })).digest("hex")
  return { version: 1, fingerprint, steps }
}
function canonicalizeDsqlLiteralAny(value: string) {
  const literal = "'(?:''|[^'])*'"
  const literalList = `${literal}(?:\\s*,\\s*${literal})*`
  const pattern = new RegExp(`(^|[^\\w(])\\(*\\s*"?([a-z_][a-z0-9_]*)"?\\s*\\)*\\s*=\\s*ANY\\s*\\(\\s*\\(*\\s*ARRAY\\[(${literalList})\\]\\s*\\)*\\s*\\)`, "gi")
  return value.replace(pattern, (_match, prefix: string, identifier: string, values: string) => `${prefix}${identifier} in (${values})`)
}
const normalizeDefinition = (value: string) => value.toLowerCase().replace(/::(?:text|character varying)/g, "").replace(/["();]/g, "").replace(/\s+/g, " ").trim()
export const normalizeConstraintDefinition = (value: string, type: string) => {
  const typeSpecificDefinition = type === "p"
    ? value.replace(/\s+INCLUDE\s*\([^)]*\)\s*$/i, "")
    : type === "c"
      ? value.replace(/\s+NOT\s+VALID\s*$/i, "")
      : type === "u"
        ? value.replace(/^UNIQUE\s+NULLS\s+DISTINCT\b/i, "UNIQUE")
        : value
  return normalizeDefinition(type === "c"
    ? canonicalizeDsqlLiteralAny(typeSpecificDefinition.toLowerCase().replace(/::(?:text|character varying|varchar)(?:\[\])?/g, ""))
    : typeSpecificDefinition)
}
const normalizeIndexKeys = (value: string) => normalizeDefinition(value.match(/\(([^)]*)\)(?:\s+INCLUDE|\s+WHERE|\s*$)/i)?.[1] ?? value)
function splitTopLevel(value: string) {
  const parts: string[] = []; let depth = 0; let start = 0; let quoted = false
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char === "'") quoted = !quoted
    else if (!quoted && char === "(") depth += 1
    else if (!quoted && char === ")") depth -= 1
    else if (!quoted && char === "," && depth === 0) { parts.push(value.slice(start, index).trim()); start = index + 1 }
  }
  parts.push(value.slice(start).trim()); return parts
}
const decisionGateSql = MIGRATIONS.filter((migration) => DECISION_GATE_MIGRATIONS.includes(migration.name as typeof DECISION_GATE_MIGRATIONS[number])).map((migration) => readFileSync(migration.filePath, "utf8")).join("\n")
type ColumnExpectation = { table: string; name: string; type: string; maxLength: number | null; datetimePrecision: number | null; nullable: boolean; default: string | null }
const COLUMN_EXPECTATIONS = new Map<string, ColumnExpectation>()
function normalizeColumnDefault(value: string | null | undefined) {
  if (!value) return null
  const normalized = value.replace(/::(?:text|character varying|character|smallint|integer|bigint|boolean)\b/gi, "").replace(/^\(([\s\S]*)\)$/, "$1").trim()
  const literal = normalized.match(/^'([^']*)'$/)
  if (literal) return literal[1]
  if (/^CURRENT_TIMESTAMP(?:\(\d+\))?$/i.test(normalized) || /^now\(\)$/i.test(normalized)) return "CURRENT_TIMESTAMP"
  if (/^[A-Z_]+$/.test(normalized)) return normalized
  return normalized.toLowerCase().replace(/\s+/g, "")
}
function sanitizeDefaultEvidence(value: string | null | undefined) {
  const normalized = normalizeColumnDefault(value)
  return normalized === null || /^(?:-?\d+|true|false|[A-Z_]+|CURRENT_TIMESTAMP|gen_random_uuid\(\))$/i.test(normalized)
    ? normalized
    : "REDACTED_EXPRESSION"
}
function addExpectedColumn(table: string, segment: string) {
  const match = segment.match(/^"([^"]+)"\s+(UUID|TEXT|INTEGER|BOOLEAN|VARCHAR\((\d+)\)|CHAR\((\d+)\)|TIMESTAMP\((\d+)\))([\s\S]*)$/i)
  if (!match) return
  const [, name, declaredType, varcharLength, charLength, precision, suffix] = match
  if (COLUMN_EXPECTATIONS.has(`${table}.${name}`)) return
  const type = /^VARCHAR/i.test(declaredType) ? "character varying" : /^CHAR/i.test(declaredType) ? "character" : /^TIMESTAMP/i.test(declaredType) ? "timestamp without time zone" : declaredType.toLowerCase()
  const defaultMatch = suffix.match(/\bDEFAULT\s+((?:'[^']*')|(?:-?\d+)|(?:[A-Za-z_][\w]*(?:\([^)]*\))?))/i)
  COLUMN_EXPECTATIONS.set(`${table}.${name}`, {
    table, name, type,
    maxLength: varcharLength ? Number(varcharLength) : charLength ? Number(charLength) : null,
    datetimePrecision: precision ? Number(precision) : null,
    nullable: !/\bNOT\s+NULL\b/i.test(suffix),
    default: normalizeColumnDefault(defaultMatch?.[1]),
  })
}
for (const match of decisionGateSql.matchAll(/CREATE TABLE IF NOT EXISTS "([^"]+)" \(([\s\S]*?)\n\);/g)) {
  for (const segment of splitTopLevel(match[2])) addExpectedColumn(match[1], segment)
}
for (const match of decisionGateSql.matchAll(/ALTER TABLE "([^"]+)" ADD COLUMN IF NOT EXISTS "([^"]+)"\s+([^;]+);/g)) {
  addExpectedColumn(match[1], `"${match[2]}" ${match[3]}`)
}
for (const match of decisionGateSql.matchAll(/ALTER TABLE "([^"]+)" ALTER COLUMN "([^"]+)" SET DEFAULT\s+([^;]+);/g)) {
  const key = `${match[1]}.${match[2]}`
  const expected = COLUMN_EXPECTATIONS.get(key)
  if (expected) COLUMN_EXPECTATIONS.set(key, { ...expected, default: normalizeColumnDefault(match[3]) })
}
const CONSTRAINT_EXPECTATIONS = new Map<string, { table: string; type: string; definition: string; keyColumns: string[] }>()
for (const match of decisionGateSql.matchAll(/CREATE TABLE IF NOT EXISTS "([^"]+)" \(([\s\S]*?)\n\);/g)) {
  for (const segment of splitTopLevel(match[2])) {
    const constraint = segment.match(/^CONSTRAINT "([^"]+)" ([\s\S]+)$/)
    if (!constraint) continue
    const normalized = normalizeDefinition(constraint[2])
    const type = normalized.startsWith("primary key") ? "p" : normalized.startsWith("unique") ? "u" : "c"
    const definition = normalizeConstraintDefinition(constraint[2], type)
    const keyColumns = type === "p" || type === "u"
      ? (constraint[2].match(/\(([^)]*)\)/)?.[1].match(/"([^"]+)"/g) ?? []).map((column) => column.slice(1, -1))
      : []
    CONSTRAINT_EXPECTATIONS.set(constraint[1], { table: match[1], type, definition, keyColumns })
  }
}
CONSTRAINT_EXPECTATIONS.set("chk_roadmap_items_commitment_provenance_not_null", {
  table: "roadmap_items",
  type: "c",
  definition: normalizeDefinition('CHECK ("now_commitment_provenance" IS NOT NULL)'),
  keyColumns: [],
})
const INDEX_EXPECTATIONS = new Map<string, { table: string; definition: string; keyColumns: string[]; unique: boolean }>()
for (const match of decisionGateSql.matchAll(/CREATE (UNIQUE )?INDEX ASYNC IF NOT EXISTS "([^"]+)" ON "([^"]+)" \(([^;]+)\);/g)) INDEX_EXPECTATIONS.set(match[2], {
  table: match[3],
  definition: normalizeDefinition(`(${match[4]})`),
  keyColumns: [...match[4].matchAll(/"([^"]+)"/g)].map((column) => column[1]),
  unique: Boolean(match[1]),
})
export function getDecisionGateExpectedCatalog() {
  return {
    tables: [...DECISION_GATE_TABLES],
    columns: [...COLUMN_EXPECTATIONS.values()],
    migrations: [...DECISION_GATE_MIGRATIONS],
    constraints: [...CONSTRAINT_EXPECTATIONS].map(([name, value]) => ({ name, ...value })),
    indexes: [...INDEX_EXPECTATIONS].map(([name, value]) => ({ name, ...value })),
    plans: MIGRATIONS.filter((migration) => isDecisionMigration(migration.name)).map((migration) => ({ name: migration.name, ...decisionMigrationPlan(migration) })),
  }
}

/**
 * `unresolved` is the genuinely-stuck set from `classifyMigrationAttempts`, not
 * raw attempt history: an `INCOMPLETE` receipt has to mean "this migration
 * needs attention", never "it failed once months ago and then succeeded".
 */
export async function getDecisionGateInfrastructureHealth(client: PoolClient, schema: string, applied: readonly string[], unresolved: readonly string[] = []) {
  const [tablesResult, columnsResult, indexesResult, constraintsResult, provenanceResult, integrityResult] = await Promise.all([
    client.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[])`, [schema, [...DECISION_GATE_TABLES]]),
    client.query<{ table_name: string; column_name: string; data_type: string; character_maximum_length: number | null; datetime_precision: number | null; is_nullable: string; column_default: string | null }>(`SELECT table_name, column_name, data_type, character_maximum_length, datetime_precision, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND (table_name = ANY($2::text[]) OR (table_name = 'roadmap_items' AND column_name = ANY($3::text[]))) ORDER BY table_name, ordinal_position`, [schema, [...DECISION_GATE_TABLES], [...DECISION_GATE_COLUMNS]]),
    client.query<{ name: string; valid: boolean; unique: boolean; table_name: string; definition: string; key_columns: string[] }>(`SELECT c.relname AS name, i.indisvalid AS valid, i.indisunique AS unique, t.relname table_name, pg_get_indexdef(i.indexrelid) definition,
      COALESCE(ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinal) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=key.attnum WHERE key.ordinal <= i.indnkeyatts ORDER BY key.ordinal), ARRAY[]::text[]) key_columns
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY($2::text[])`, [schema, [...DECISION_GATE_INDEXES]]),
    client.query<{ constraint_name: string; table_name: string; constraint_type: string; valid: boolean; definition: string; key_columns: string[] }>(`SELECT c.conname constraint_name, t.relname table_name, c.contype constraint_type, c.convalidated valid, pg_get_constraintdef(c.oid) definition,
        CASE WHEN c.contype IN ('p','u') THEN COALESCE(ARRAY(
          SELECT a.attname::text FROM unnest(backing.indkey) WITH ORDINALITY AS key(attnum, ordinal)
          JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=key.attnum
          WHERE key.ordinal <= backing.indnkeyatts ORDER BY key.ordinal
        ), ARRAY[]::text[]) ELSE ARRAY[]::text[] END key_columns
      FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace JOIN pg_class t ON t.oid=c.conrelid
      LEFT JOIN pg_index backing ON backing.indexrelid=c.conindid
      WHERE n.nspname=$1 AND c.conname=ANY($2::text[])`, [schema, [...DECISION_GATE_CONSTRAINTS]]),
    client.query<{ total: unknown; null_count: unknown; unknown_count: unknown; legacy_link_drift: unknown }>(`SELECT COUNT(*)::bigint total,
      COUNT(*) FILTER (WHERE now_commitment_provenance IS NULL)::bigint null_count,
      COUNT(*) FILTER (WHERE now_commitment_provenance NOT IN ('LEGACY_UNGATED','NATIVE_GATED'))::bigint unknown_count,
      COUNT(*) FILTER (WHERE now_commitment_provenance='LEGACY_UNGATED' AND now_decision_record_id IS NOT NULL)::bigint legacy_link_drift
      FROM "${schema}".roadmap_items`).catch(() => ({ rows: [] })),
    client.query<{ plan_violations: unknown; reservation_violations: unknown }>(`SELECT
      (SELECT COUNT(*) FROM "${schema}".portfolio_capacity_plans WHERE
        (state='ACTIVE' AND active_workspace_id IS DISTINCT FROM workspace_id) OR
        (state<>'ACTIVE' AND active_workspace_id IS NOT NULL))::bigint plan_violations,
      (SELECT COUNT(*) FROM "${schema}".portfolio_capacity_reservations WHERE NOT (
        (state='STAGED' AND active_roadmap_item_id IS NULL AND released_at IS NULL) OR
        (state='ACTIVE' AND active_roadmap_item_id=roadmap_item_id AND released_at IS NULL) OR
        (state='RELEASED' AND active_roadmap_item_id IS NULL AND released_at IS NOT NULL)
      ))::bigint reservation_violations`).catch(() => ({ rows: [] })),
  ]);
  const presentTables = new Set(tablesResult.rows.map((row) => row.table_name));
  const columnsByName = new Map(columnsResult.rows.filter((row) => row.table_name === "roadmap_items" || !row.table_name).map((row) => [row.column_name, row]));
  const actualColumnsByTable = new Map<string, typeof columnsResult.rows>()
  for (const row of columnsResult.rows) {
    if (!row.table_name || row.table_name === "roadmap_items") continue
    actualColumnsByTable.set(row.table_name, [...(actualColumnsByTable.get(row.table_name) ?? []), row])
  }
  // Expected ⊆ actual, not expected == actual. COLUMN_EXPECTATIONS is parsed
  // from the SQL of 039–045 only, so any later migration that legitimately adds
  // a column to one of these tables (051_decision_task_bridge added four to
  // review_requests) would otherwise read as permanent drift. Missing and
  // mismatched expected columns still fail; extras are reported, not failed.
  const tableShapes = DECISION_GATE_TABLES.map((name) => {
    const expected = [...COLUMN_EXPECTATIONS.values()].filter((column) => column.table === name)
    const actual = actualColumnsByTable.get(name) ?? []
    const missingColumns: string[] = []
    const mismatchedColumns: string[] = []
    for (const column of expected) {
      const row = actual.find((candidate) => candidate.column_name === column.name)
      if (!row) { missingColumns.push(column.name); continue }
      const matches = row.data_type === column.type
        && (row.character_maximum_length ?? null) === column.maxLength
        && (row.datetime_precision ?? null) === column.datetimePrecision
        && (row.is_nullable === "YES") === column.nullable
        && normalizeColumnDefault(row.column_default) === column.default
      if (!matches) mismatchedColumns.push(column.name)
    }
    const expectedNames = new Set(expected.map((column) => column.name))
    const additionalColumns = actual.filter((column) => !expectedNames.has(column.column_name)).map((column) => column.column_name)
    // Zero parsed expectations would make every actual shape trivially pass, so
    // treat it as drift: it can only mean the SQL-parsing above regressed.
    const structureMatches = expected.length > 0 && missingColumns.length === 0 && mismatchedColumns.length === 0
    const expectedEvidence = expected.map((column) => ({ name: column.name, type: column.type, maxLength: column.maxLength, datetimePrecision: column.datetimePrecision, nullable: column.nullable, default: sanitizeDefaultEvidence(column.default) }))
    const actualEvidence = actual.map((column) => ({ name: column.column_name, type: column.data_type, maxLength: column.character_maximum_length ?? null, datetimePrecision: column.datetime_precision ?? null, nullable: column.is_nullable === "YES", default: sanitizeDefaultEvidence(column.column_default) }))
    return {
      name,
      structureMatches,
      status: !structureMatches ? "DRIFTED" : additionalColumns.length > 0 ? "MATCHED_WITH_ADDITIONS" : "MATCHED",
      missingColumns,
      mismatchedColumns,
      additionalColumns,
      expectedColumns: expectedEvidence,
      actualColumns: actualEvidence,
    }
  })
  const indexesByName = new Map(indexesResult.rows.map((row) => [row.name, row]));
  const tables = DECISION_GATE_TABLES.map((name) => ({ name, present: presentTables.has(name) }));
  const columns = DECISION_GATE_COLUMNS.map((name) => {
    const row = columnsByName.get(name)
    const expected = COLUMN_EXPECTATIONS.get(`roadmap_items.${name}`)
    const structureMatches = Boolean(row && expected && row.data_type === expected.type
      && (row.character_maximum_length ?? null) === expected.maxLength
      && (row.datetime_precision ?? null) === expected.datetimePrecision
      && (row.is_nullable === "YES") === expected.nullable
      && normalizeColumnDefault(row.column_default) === expected.default)
    return { name, present: Boolean(row), nullable: row?.is_nullable !== "NO", default: row?.column_default ?? null, structureMatches }
  });
  const indexes = DECISION_GATE_INDEXES.map((name) => {
    const row = indexesByName.get(name), expected = INDEX_EXPECTATIONS.get(name)
    const structureMatches = Boolean(row && expected && row.table_name === expected.table && row.unique === expected.unique
      && JSON.stringify(row.key_columns ?? []) === JSON.stringify(expected.keyColumns)
      && normalizeIndexKeys(row.definition) === expected.definition)
    const state = row?.valid === true && structureMatches ? "ACTIVE" : row ? "FAILED_OR_MISMATCHED" : "MISSING"
    return { name, present: Boolean(row), valid: row?.valid === true, table: row?.table_name ?? null, definition: row?.definition ?? null, structureMatches, state, status: structureMatches ? "MATCHED" : row ? "DRIFTED" : "MISSING", expectedKeyColumns: expected?.keyColumns ?? [], actualKeyColumns: row?.key_columns ?? [] }
  });
  const constraintsByName = new Map(constraintsResult.rows.map((row) => [row.constraint_name, row]));
  const constraints = DECISION_GATE_CONSTRAINTS.map((name) => {
    const row = constraintsByName.get(name)
    const expected = CONSTRAINT_EXPECTATIONS.get(name)
    const exactKeys = Boolean(row && expected && JSON.stringify(row.key_columns ?? []) === JSON.stringify(expected.keyColumns))
    const exactDefinition = Boolean(row && expected && (
      row.constraint_type === "p" ? true : normalizeConstraintDefinition(row.definition, row.constraint_type) === expected.definition
    ))
    const structureMatches = Boolean(row && expected && row.table_name === expected.table && row.constraint_type === expected.type && exactKeys && exactDefinition)
    return { name, present: Boolean(row), table: row?.table_name ?? null, type: row?.constraint_type ?? null, valid: row?.valid === true, definition: row?.definition ?? null, structureMatches, status: structureMatches ? "MATCHED" : row ? "DRIFTED" : "MISSING", expectedKeyColumns: expected?.keyColumns ?? [], actualKeyColumns: row?.key_columns ?? [] }
  });
  const count = (value: unknown) => typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.MAX_SAFE_INTEGER;
  const provenanceRow = provenanceResult.rows[0];
  const provenance = { available: Boolean(provenanceRow), total: count(provenanceRow?.total), nullCount: count(provenanceRow?.null_count), unknownCount: count(provenanceRow?.unknown_count), legacyLinkDrift: count(provenanceRow?.legacy_link_drift) };
  const integrityRow = integrityResult.rows[0];
  const integrity = { available: Boolean(integrityRow), planViolations: count(integrityRow?.plan_violations), reservationViolations: count(integrityRow?.reservation_violations) };
  const provenanceColumn = columnsByName.get("now_commitment_provenance");
  const columnsHealthy = columns.every((item) => item.present && item.structureMatches) && Boolean(provenanceColumn?.column_default?.includes("LEGACY_UNGATED"));
  const appliedSet = new Set(applied)
  // Symmetric alternative resolution, driven by the manifest's `alternatives`:
  // an applied 042 settles 039 and an applied 039 settles 042, without either
  // direction being special-cased here. `repairedBy` keeps its established
  // meaning (the 042-repaired-039 case) and is null for any other alternative.
  const migrationReceipts = DECISION_GATE_MIGRATIONS.map((name) => {
    const alternative = satisfyingAlternative(name, appliedSet)
    // ADR-0006 fixed the wording for the direction it decided: a failed 039
    // superseded by 042 reports REPAIRED_BY and is never relabeled APPLIED.
    // That output is preserved exactly. The reverse direction — a clean 039
    // leaving 042 with nothing to repair — is not a repair, so it reports the
    // general alternative status instead of borrowing the repair vocabulary.
    const repairedBy = name === "039_native_decision_gates" && alternative === "042_native_decision_gates_repair" ? alternative : null
    return {
      name,
      applied: appliedSet.has(name),
      status: repairedBy ? "REPAIRED_BY" : alternative ? "SATISFIED_BY_ALTERNATIVE" : appliedSet.has(name) ? "APPLIED" : unresolved.includes(name) ? "INCOMPLETE" : "MISSING",
      satisfiedBy: alternative,
      repairedBy,
    }
  });
  const receiptsSettled = (name: typeof DECISION_GATE_MIGRATIONS[number]) => appliedSet.has(name) || satisfyingAlternative(name, appliedSet) !== null
  const receiptsReady = receiptsSettled("039_native_decision_gates") && appliedSet.has("040_release_authorization") && appliedSet.has("041_portfolio_capacity_ledger") && appliedSet.has("043_decision_evidence_refs") && appliedSet.has("044_now_policy_application_evidence") && appliedSet.has("045_now_gate_shadow_evaluations")
  const migrationReady = receiptsReady && tables.every((item) => item.present) && tableShapes.every((item) => item.structureMatches) && columnsHealthy && constraints.every((item) => item.present && item.valid && item.structureMatches) && indexes.every((item) => item.state === "ACTIVE") && provenance.available && provenance.nullCount === 0 && provenance.unknownCount === 0 && provenance.legacyLinkDrift === 0 && integrity.available && integrity.planViolations === 0 && integrity.reservationViolations === 0;
  return { migrationReceipts, tables, tableShapes, columns, constraints, indexes, provenance, integrity, migrationReady, capacityMetadataReady: false, runtimeEnforcementReady: false };
}

const REPAIR_039_TABLES = new Set(["review_requests", "review_revisions", "review_options", "decision_records", "decision_applications"])
const REPAIR_039_INDEXES = new Set(["idx_review_requests_workspace_state", "idx_review_revisions_request_id", "idx_review_options_revision_id", "idx_decision_records_workspace_decided", "idx_decision_records_request_id", "idx_decision_records_option_id", "idx_decision_applications_target"])
const REPAIR_039_CONSTRAINTS = new Set([
  "review_requests_pkey", "idx_review_requests_subject_gate", "idx_review_requests_current_revision",
  "review_revisions_pkey", "idx_review_revisions_request_number", "idx_review_revisions_request_fingerprint",
  "review_options_pkey", "idx_review_options_revision_action", "decision_records_pkey",
  "idx_decision_records_revision", "idx_decision_records_idempotency", "decision_applications_pkey",
  "idx_decision_applications_receipt", "idx_decision_applications_decision_continuation",
  "chk_roadmap_items_commitment_provenance_not_null",
])

type Repair039State = { checkPresent: boolean; checkValid: boolean }
async function inspectRepair039State(client: PoolClient, schema: string): Promise<Repair039State> {
  const health = await getDecisionGateInfrastructureHealth(client, schema, [])
  const expectedColumns = [...COLUMN_EXPECTATIONS.values()].filter((column) => REPAIR_039_TABLES.has(column.table) && column.name !== "source_fingerprint")
  const tablesExact = await exactColumnsMatch(client, schema, REPAIR_039_TABLES, expectedColumns)
  const missingTable = health.tables.find((table) => REPAIR_039_TABLES.has(table.name) && !table.present)
  const provenanceColumn = health.columns.find((column) => column.name === "now_commitment_provenance")
  const badConstraint = health.constraints.find((constraint) => REPAIR_039_CONSTRAINTS.has(constraint.name) && constraint.present && !constraint.structureMatches)
  const badIndex = health.indexes.find((index) => REPAIR_039_INDEXES.has(index.name) && index.present && index.state !== "ACTIVE")
  if (missingTable || !tablesExact || !provenanceColumn?.present || !provenanceColumn.structureMatches || !provenanceColumn.default?.includes("LEGACY_UNGATED") || badConstraint || badIndex) {
    throw new Error(`Migration 042 refused unknown partial-039 catalog shape${missingTable ? `: missing ${missingTable.name}` : !tablesExact ? ": table column fingerprint mismatch" : badConstraint ? `: mismatched ${badConstraint.name}` : badIndex ? `: mismatched ${badIndex.name}` : ": invalid provenance column"}.`)
  }
  const check = health.constraints.find((constraint) => constraint.name === "chk_roadmap_items_commitment_provenance_not_null")
  return { checkPresent: check?.present === true, checkValid: check?.present === true && check.valid && check.structureMatches }
}

async function assertRepair039Postconditions(client: PoolClient, schema: string) {
  const health = await getDecisionGateInfrastructureHealth(client, schema, [])
  const repairColumns = [...COLUMN_EXPECTATIONS.values()].filter((column) => REPAIR_039_TABLES.has(column.table) && column.name !== "source_fingerprint")
  const healthy = health.tables.filter((table) => REPAIR_039_TABLES.has(table.name)).every((table) => table.present)
    && await exactColumnsMatch(client, schema, REPAIR_039_TABLES, repairColumns)
    && health.columns.every((column) => column.present && column.structureMatches)
    && health.constraints.filter((constraint) => REPAIR_039_CONSTRAINTS.has(constraint.name)).every((constraint) => constraint.present && constraint.valid && constraint.structureMatches)
    && health.indexes.filter((index) => REPAIR_039_INDEXES.has(index.name)).every((index) => index.state === "ACTIVE")
    && health.provenance.available && health.provenance.nullCount === 0 && health.provenance.unknownCount === 0 && health.provenance.legacyLinkDrift === 0
  if (!healthy) throw new Error("Migration 042 postcondition failed: repaired 039 catalog or provenance integrity is incomplete.")
}

const DECISION_MIGRATION_POSTCONDITIONS = {
  "040_release_authorization": {
    tables: new Set<string>(["review_revisions", "release_runs", "release_run_tasks", "release_dispatches"]),
    constraints: new Set<string>(["release_runs_pkey", "idx_release_runs_scope_fingerprint", "idx_release_runs_authorization_decision", "release_run_tasks_pkey", "idx_release_run_tasks_run_task", "release_dispatches_pkey", "idx_release_dispatches_decision_continuation", "idx_release_dispatches_idempotency"]),
    indexes: new Set<string>(["idx_review_revisions_request_source", "idx_release_runs_workspace_state", "idx_release_runs_repository_pr", "idx_release_run_tasks_task_run", "idx_release_dispatches_claim", "idx_release_dispatches_run_status"]),
  },
  "041_portfolio_capacity_ledger": {
    tables: new Set<string>(["portfolio_capacity_plans", "portfolio_capacity_reservations", "portfolio_capacity_operations"]),
    constraints: new Set<string>(["portfolio_capacity_plans_pkey", "idx_capacity_plans_workspace_policy", "idx_capacity_plans_active_workspace", "chk_capacity_plans_active_claim", "portfolio_capacity_reservations_pkey", "idx_capacity_reservations_plan_item", "idx_capacity_reservations_active_item", "chk_capacity_reservations_state_claim", "portfolio_capacity_operations_pkey", "idx_capacity_operations_workspace_key"]),
    indexes: new Set<string>(["idx_capacity_plans_workspace_state", "idx_capacity_reservations_plan_state", "idx_capacity_reservations_item_history", "idx_capacity_reservations_decision", "idx_capacity_operations_plan_action_created"]),
  },
  "043_decision_evidence_refs": {
    tables: new Set<string>(["decision_evidence_refs"]),
    constraints: new Set<string>(["decision_evidence_refs_pkey", "idx_decision_evidence_refs_revision_authority"]),
    indexes: new Set<string>(["idx_decision_evidence_refs_subject"]),
  },
  "044_now_policy_application_evidence": {
    tables: new Set<string>(["now_policy_application_evidence"]),
    constraints: new Set<string>(["now_policy_application_evidence_pkey", "idx_now_policy_evidence_receipt"]),
    indexes: new Set<string>(["idx_now_policy_evidence_workspace_created"]),
  },
  "045_now_gate_shadow_evaluations": {
    tables: new Set<string>(["now_gate_evaluations"]),
    constraints: new Set<string>(["now_gate_evaluations_pkey", "chk_now_gate_evaluations_mode", "chk_now_gate_evaluations_outcome", "chk_now_gate_evaluations_actor"]),
    indexes: new Set<string>(["idx_now_gate_evaluations_workspace_created", "idx_now_gate_evaluations_workspace_outcome_created", "idx_now_gate_evaluations_item_created"]),
  },
} as const

async function exactColumnsMatch(client: PoolClient, schema: string, tables: ReadonlySet<string>, expected: ColumnExpectation[]) {
  const { rows } = await client.query<{ table_name: string; column_name: string; data_type: string; character_maximum_length: number | null; datetime_precision: number | null; is_nullable: string; column_default: string | null }>(
    `SELECT table_name, column_name, data_type, character_maximum_length, datetime_precision, is_nullable, column_default FROM information_schema.columns WHERE table_schema=$1 AND table_name=ANY($2::text[]) ORDER BY table_name, ordinal_position`,
    [schema, [...tables]],
  )
  return rows.length === expected.length && expected.every((column) => {
    const row = rows.find((candidate) => candidate.table_name === column.table && candidate.column_name === column.name)
    return Boolean(row && row.data_type === column.type
      && (row.character_maximum_length ?? null) === column.maxLength
      && (row.datetime_precision ?? null) === column.datetimePrecision
      && (row.is_nullable === "YES") === column.nullable
      && normalizeColumnDefault(row.column_default) === column.default)
  })
}

async function assertDecisionMigrationPostconditions(client: PoolClient, schema: string, migrationName: string) {
  if (migrationName === "039_native_decision_gates" || migrationName === "042_native_decision_gates_repair") {
    await assertRepair039Postconditions(client, schema)
    return
  }
  const expected = DECISION_MIGRATION_POSTCONDITIONS[migrationName as keyof typeof DECISION_MIGRATION_POSTCONDITIONS]
  if (!expected) return
  const health = await getDecisionGateInfrastructureHealth(client, schema, [])
  const tables = health.tables.filter((table) => expected.tables.has(table.name))
  const constraints = health.constraints.filter((constraint) => expected.constraints.has(constraint.name))
  const indexes = health.indexes.filter((index) => expected.indexes.has(index.name))
  const healthy = tables.length === expected.tables.size
    && tables.every((table) => table.present)
    && await exactColumnsMatch(client, schema, expected.tables, [...COLUMN_EXPECTATIONS.values()].filter((column) => expected.tables.has(column.table)))
    && constraints.length === expected.constraints.size
    && constraints.every((constraint) => constraint.present && constraint.valid && constraint.structureMatches)
    && indexes.length === expected.indexes.size
    && indexes.every((index) => index.state === "ACTIVE")
  if (!healthy) throw new Error(`Migration ${migrationName} postcondition failed: catalog is incomplete or mismatched.`)
  if (migrationName === "040_release_authorization") {
    const sourceColumn = await client.query<{ present: boolean }>(`SELECT EXISTS (
      SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name='review_revisions' AND column_name='source_fingerprint'
    ) present`, [schema])
    if (sourceColumn.rows[0]?.present !== true) throw new Error("Migration 040 postcondition failed: review_revisions.source_fingerprint is missing.")
  }
}

type DecisionRunRow = {
  attempt_id: string
  plan_fingerprint: string
  next_step: number
  pending_job_id: string | null
  pending_step: number | null
  executing_step: number | null
  executing_started_at: string | Date | null
  claim_epoch: number
}
const EXECUTING_RECOVERY_GRACE_MS = 2 * 60 * 1000

function asyncStepObject(step: DecisionMigrationStep) {
  return step.sql?.match(/INDEX\s+ASYNC(?:\s+IF\s+NOT\s+EXISTS)?\s+"([^"]+)"/i)?.[1]
    ?? step.sql?.match(/ALTER\s+TABLE\s+ASYNC\s+"([^"]+)"/i)?.[1]
    ?? null
}

async function asyncStepIsComplete(client: PoolClient, schema: string, step: DecisionMigrationStep) {
  const health = await getDecisionGateInfrastructureHealth(client, schema, [])
  const indexName = step.sql?.match(/INDEX\s+ASYNC(?:\s+IF\s+NOT\s+EXISTS)?\s+"([^"]+)"/i)?.[1]
  if (indexName) return health.indexes.some((index) => index.name === indexName && index.state === "ACTIVE")
  const constraintName = step.sql?.match(/VALIDATE\s+CONSTRAINT\s+"([^"]+)"/i)?.[1]
  return Boolean(constraintName && health.constraints.some((constraint) => constraint.name === constraintName && constraint.valid && constraint.structureMatches))
}

async function stepIsComplete(client: PoolClient, schema: string, migrationName: DecisionMigrationName, step: DecisionMigrationStep) {
  if (step.async) return asyncStepIsComplete(client, schema, step)
  if (step.kind === "backfill") {
    const result = await client.query<{ remaining: string }>(`SELECT COUNT(*)::bigint remaining FROM "${schema}".roadmap_items WHERE now_commitment_provenance IS NULL`)
    return result.rows[0]?.remaining === "0"
  }
  const table = step.sql?.match(/CREATE TABLE IF NOT EXISTS "([^"]+)"/i)?.[1]
  if (table) {
    const tables = new Set([table])
    const expected = [...COLUMN_EXPECTATIONS.values()].filter((column) => column.table === table && !((migrationName === "039_native_decision_gates" || migrationName === "042_native_decision_gates_repair") && column.name === "source_fingerprint"))
    return exactColumnsMatch(client, schema, tables, expected)
  }
  const column = step.sql?.match(/ALTER TABLE "([^"]+)" (?:ADD COLUMN IF NOT EXISTS "([^"]+)"|ALTER COLUMN "([^"]+)" SET DEFAULT)/i)
  if (column) {
    const expected = COLUMN_EXPECTATIONS.get(`${column[1]}.${column[2] ?? column[3]}`)
    if (!expected) return false
    const { rows } = await client.query<{ table_name: string; column_name: string; data_type: string; character_maximum_length: number | null; datetime_precision: number | null; is_nullable: string; column_default: string | null }>(`SELECT table_name, column_name, data_type, character_maximum_length, datetime_precision, is_nullable, column_default FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name=$3`, [schema, expected.table, expected.name])
    const row = rows[0]
    return Boolean(row && row.data_type === expected.type && (row.character_maximum_length ?? null) === expected.maxLength && (row.datetime_precision ?? null) === expected.datetimePrecision && (row.is_nullable === "YES") === expected.nullable && normalizeColumnDefault(row.column_default) === expected.default)
  }
  const constraint = step.sql?.match(/ADD CONSTRAINT "([^"]+)"/i)?.[1]
  if (constraint) {
    const health = await getDecisionGateInfrastructureHealth(client, schema, [])
    // ADD ... CHECK NOT VALID owns existence and structure only. The following
    // ALTER TABLE ASYNC ... VALIDATE step separately owns convalidated=true.
    return health.constraints.some((item) => item.name === constraint && item.present && item.structureMatches)
  }
  return false
}

async function runOneProvenanceBackfillBatch(client: PoolClient, schema: string, log: string[]) {
  const { rows } = await client.query<{ id: string; estimated_bytes: string }>(`
    SELECT id, pg_column_size(ri)::bigint AS estimated_bytes
    FROM "${schema}".roadmap_items ri
    WHERE now_commitment_provenance IS NULL
    ORDER BY id
    LIMIT ${DSQL_WRITE_LIMITS.maxRows}`)
  if (rows.length === 0) return true
  const ids: string[] = []
  let bytes = 0
  for (const row of rows) {
    const rowBytes = toSafeNumber(row.estimated_bytes)
    if (rowBytes > DSQL_WRITE_LIMITS.maxBytes) throw new Error(`Roadmap item ${row.id} exceeds Aurora DSQL's transaction byte limit.`)
    if (ids.length >= DSQL_WRITE_LIMITS.maxRows || bytes + rowBytes > DSQL_WRITE_LIMITS.maxBytes) break
    ids.push(row.id); bytes += rowBytes
  }
  if (ids.length === 0) throw new Error("Could not plan a bounded provenance backfill batch.")
  const result = await client.query(`UPDATE "${schema}".roadmap_items SET now_commitment_provenance='LEGACY_UNGATED' WHERE id=ANY($1::uuid[]) AND now_commitment_provenance IS NULL`, [ids])
  log.push(`  ✓ provenance backfill batch: ${result.rowCount ?? 0} rows`)
  return false
}

async function advanceDecisionMigration(client: PoolClient, schema: string, migration: { name: DecisionMigrationName; filePath: string }, log: string[], repairState?: Repair039State) {
  const plan = decisionMigrationPlan(migration)
  const claimId = randomUUID()
  await client.query(`CREATE TABLE IF NOT EXISTS "${schema}"._migration_execution_state (
    migration_name VARCHAR(255) NOT NULL,
    attempt_id UUID NOT NULL,
    plan_version INTEGER NOT NULL,
    plan_fingerprint CHAR(64) NOT NULL,
    next_step INTEGER NOT NULL DEFAULT 0,
    pending_step INTEGER,
    pending_job_id VARCHAR(255),
    executing_step INTEGER,
    executing_started_at TIMESTAMP(3),
    claimed_by UUID,
    claim_expires_at TIMESTAMP(3),
    claim_epoch INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT _migration_execution_state_pkey PRIMARY KEY (migration_name)
  )`)
  for (const upgrade of [
    "pending_step INTEGER", "pending_job_id VARCHAR(255)", "executing_step INTEGER", "executing_started_at TIMESTAMP(3)",
    "claimed_by UUID", "claim_expires_at TIMESTAMP(3)", "claim_epoch INTEGER", "last_error TEXT",
  ]) await client.query(`ALTER TABLE "${schema}"._migration_execution_state ADD COLUMN IF NOT EXISTS ${upgrade}`)
  let run = (await client.query<DecisionRunRow>(`SELECT attempt_id, plan_fingerprint, next_step, pending_job_id, pending_step, executing_step, executing_started_at, claim_epoch FROM "${schema}"._migration_execution_state WHERE migration_name=$1`, [migration.name])).rows[0]
  if (!run) {
    const attemptId = randomUUID()
    try {
      await client.query("BEGIN")
      await client.query(`INSERT INTO "${schema}"._migration_execution_state (migration_name, attempt_id, plan_version, plan_fingerprint) VALUES ($1,$2,$3,$4)`, [migration.name, attemptId, plan.version, plan.fingerprint])
      await client.query(`INSERT INTO "${schema}"._prisma_migrations (id, migration_name) VALUES ($1,$2)`, [attemptId, migration.name])
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      // A concurrent initializer wins the primary-key race; only its attempt may advance.
      if (!(error instanceof Error) || !/duplicate|unique/i.test(error.message)) throw error
    }
    run = (await client.query<DecisionRunRow>(`SELECT attempt_id, plan_fingerprint, next_step, pending_job_id, pending_step, executing_step, executing_started_at, claim_epoch FROM "${schema}"._migration_execution_state WHERE migration_name=$1`, [migration.name])).rows[0]
  }
  if (!run) throw new Error(`Migration ${migration.name} could not load its durable execution state.`)
  if (run.plan_fingerprint !== plan.fingerprint) throw new Error(`Migration ${migration.name} plan fingerprint changed; refusing unsafe resume.`)
  const claimed = await client.query<{ claim_epoch: number }>(`UPDATE "${schema}"._migration_execution_state SET claimed_by=$2, claim_epoch=COALESCE(claim_epoch,0)+1, claim_expires_at=CURRENT_TIMESTAMP + INTERVAL '50 seconds', updated_at=CURRENT_TIMESTAMP WHERE migration_name=$1 AND (claimed_by IS NULL OR claim_expires_at < CURRENT_TIMESTAMP) RETURNING claim_epoch`, [migration.name, claimId])
  if (claimed.rowCount !== 1) return { status: 409, state: "CLAIMED", attemptId: run.attempt_id, nextStep: run.next_step }
  const claimEpoch = claimed.rows[0]?.claim_epoch
  if (!Number.isInteger(claimEpoch)) throw new Error(`Migration ${migration.name} claim did not return a fencing epoch.`)
  try {
    if (run.pending_job_id) {
      if (run.pending_step !== run.next_step) throw new Error(`Migration ${migration.name} has an ambiguous async job/step correlation.`)
      const jobs = await client.query<{ status: string; details: string | null }>(`SELECT status, details FROM sys.jobs WHERE job_id=$1`, [run.pending_job_id])
      const job = jobs.rows[0]
      if (!job) throw new Error(`Migration ${migration.name} async job ${run.pending_job_id} is unknown.`)
      if (["submitted", "processing", "pending", "running", "in_progress"].includes(job.status.toLowerCase())) return { status: 202, state: "WAITING", attemptId: run.attempt_id, nextStep: run.next_step, jobId: run.pending_job_id }
      if (!["succeeded", "successful", "completed"].includes(job.status.toLowerCase())) throw new Error(`Migration ${migration.name} async job ${run.pending_job_id} failed: ${job.details ?? job.status}`)
      const advanced = await client.query(`UPDATE "${schema}"._migration_execution_state SET next_step=next_step+1, pending_step=NULL, pending_job_id=NULL, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
      if (advanced.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim before advancing.`)
      return { status: 202, state: "ADVANCED", attemptId: run.attempt_id, nextStep: run.next_step + 1 }
    }
    const step = plan.steps[run.next_step]
    if (!step) {
      await assertDecisionMigrationPostconditions(client, schema, migration.name)
      const heartbeat = await client.query(`UPDATE "${schema}"._migration_execution_state SET claim_expires_at=CURRENT_TIMESTAMP + INTERVAL '50 seconds' WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3 RETURNING migration_name`, [migration.name, claimId, claimEpoch])
      if (heartbeat.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim before writing the finished receipt.`)
      const receipt = await client.query(`UPDATE "${schema}"._prisma_migrations SET finished_at=CURRENT_TIMESTAMP WHERE id=$1 AND finished_at IS NULL RETURNING id`, [run.attempt_id])
      if (receipt.rowCount !== 1) throw new Error(`Migration ${migration.name} cannot finish without its exact durable attempt receipt.`)
      const removed = await client.query(`DELETE FROM "${schema}"._migration_execution_state WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
      if (removed.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim before completion.`)
      return { status: 200, state: "COMPLETE", attemptId: run.attempt_id, nextStep: run.next_step }
    }
    if (run.executing_step != null) {
      if (run.executing_step !== run.next_step) throw new Error(`Migration ${migration.name} has an ambiguous EXECUTING step.`)
      if (await stepIsComplete(client, schema, migration.name, step)) {
        const reconciled = await client.query(`UPDATE "${schema}"._migration_execution_state SET next_step=next_step+1, executing_step=NULL, executing_started_at=NULL, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
        if (reconciled.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim while reconciling catalog state.`)
        return { status: 202, state: "ADVANCED", attemptId: run.attempt_id, nextStep: run.next_step + 1 }
      }
      if (step.async) {
        const objectName = asyncStepObject(step)
        const discovered = objectName ? await client.query<{ job_id: string; status: string }>(`SELECT job_id, status FROM sys.jobs WHERE object_name=$1 ORDER BY job_id DESC LIMIT 2`, [`${schema}.${objectName}`]) : { rows: [] }
        if (discovered.rows.length === 1) {
          const correlated = await client.query(`UPDATE "${schema}"._migration_execution_state SET pending_step=$4, pending_job_id=$5, executing_step=NULL, executing_started_at=NULL, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch, run.next_step, discovered.rows[0].job_id])
          if (correlated.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim while correlating the async job.`)
          return { status: 202, state: "WAITING", attemptId: run.attempt_id, nextStep: run.next_step, jobId: discovered.rows[0].job_id }
        }
        if (discovered.rows.length > 1) return { status: 202, state: "RECONCILING", attemptId: run.attempt_id, nextStep: run.next_step }
      }
      const startedAt = run.executing_started_at ? new Date(run.executing_started_at).getTime() : Number.NaN
      if (!Number.isFinite(startedAt) || Date.now() - startedAt < EXECUTING_RECOVERY_GRACE_MS) return { status: 202, state: "RECONCILING", attemptId: run.attempt_id, nextStep: run.next_step }
      const recovered = await client.query(`UPDATE "${schema}"._migration_execution_state SET executing_step=NULL, executing_started_at=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
      if (recovered.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim during zero-job recovery.`)
    }
    if (await stepIsComplete(client, schema, migration.name, step)) {
      const reconciled = await client.query(`UPDATE "${schema}"._migration_execution_state SET next_step=next_step+1, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
      if (reconciled.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim while reconciling a completed step.`)
      return { status: 202, state: "ADVANCED", attemptId: run.attempt_id, nextStep: run.next_step + 1 }
    }
    if (step.kind === "backfill") {
      const intent = await client.query(`UPDATE "${schema}"._migration_execution_state SET executing_step=$4, executing_started_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch, run.next_step])
      if (intent.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim before the backfill step.`)
      const done = await runOneProvenanceBackfillBatch(client, schema, log)
      const persisted = done
        ? await client.query(`UPDATE "${schema}"._migration_execution_state SET next_step=next_step+1, executing_step=NULL, executing_started_at=NULL, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
        : await client.query(`UPDATE "${schema}"._migration_execution_state SET executing_step=NULL, executing_started_at=NULL, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
      if (persisted.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim after the backfill step.`)
      return { status: 202, state: done ? "ADVANCED" : "BACKFILLING", attemptId: run.attempt_id, nextStep: run.next_step + (done ? 1 : 0) }
    }
    if ((repairState?.checkPresent && /ADD\s+CONSTRAINT\s+"chk_roadmap_items_commitment_provenance_not_null"/i.test(step.sql!))
      || (repairState?.checkValid && /VALIDATE\s+CONSTRAINT\s+"chk_roadmap_items_commitment_provenance_not_null"/i.test(step.sql!))) {
      const skipped = await client.query(`UPDATE "${schema}"._migration_execution_state SET next_step=next_step+1, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
      if (skipped.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim while skipping a verified step.`)
      return { status: 202, state: "ADVANCED", attemptId: run.attempt_id, nextStep: run.next_step + 1 }
    }
    const executableSql = usesPlainPostgres(process.env) ? step.sql!.replace(/\bINDEX ASYNC\b/gi, "INDEX").replace(/ALTER\s+TABLE\s+ASYNC/gi, "ALTER TABLE") : step.sql!
    const intent = await client.query(`UPDATE "${schema}"._migration_execution_state SET executing_step=$4, executing_started_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch, run.next_step])
    if (intent.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim before executing step ${step.id}.`)
    const result = await client.query<{ job_id?: string }>(executableSql)
    if (step.async && !usesPlainPostgres(process.env)) {
      const jobId = result.rows[0]?.job_id
      if (!jobId) throw new Error(`Migration ${migration.name} async step ${step.id} returned no job_id.`)
      const persisted = await client.query(`UPDATE "${schema}"._migration_execution_state SET pending_step=$4, pending_job_id=$5, executing_step=NULL, executing_started_at=NULL, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch, run.next_step, jobId])
      if (persisted.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim after launching async DDL; EXECUTING intent remains for reconciliation.`)
      return { status: 202, state: "WAITING", attemptId: run.attempt_id, nextStep: run.next_step, jobId }
    }
    const advanced = await client.query(`UPDATE "${schema}"._migration_execution_state SET next_step=next_step+1, executing_step=NULL, executing_started_at=NULL, last_error=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch])
    if (advanced.rowCount !== 1) throw new Error(`Migration ${migration.name} lost its fenced claim after executing step ${step.id}.`)
    return { status: 202, state: "ADVANCED", attemptId: run.attempt_id, nextStep: run.next_step + 1 }
  } catch (error) {
    await client.query(`UPDATE "${schema}"._migration_execution_state SET last_error=$4 WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch, error instanceof Error ? error.message : String(error)])
    throw error
  } finally {
    await client.query(`UPDATE "${schema}"._migration_execution_state SET claimed_by=NULL, claim_expires_at=NULL WHERE migration_name=$1 AND claimed_by=$2 AND claim_epoch=$3`, [migration.name, claimId, claimEpoch]).catch(() => undefined)
  }
}

const DSQL_WRITE_LIMITS = {
  maxRows: 3_000,
  maxBytes: 10 * 1024 * 1024,
} as const;

const RESEARCH_VOICE_BACKFILL_BATCH_SIZE = 2_500;
const RESEARCH_VOICE_COUNTER_BACKFILLS = [
  { table: "research_sessions", column: "voice_attempt_count" },
  { table: "research_sessions", column: "voice_turn_count" },
  { table: "research_sessions", column: "voice_transcript_chars" },
  { table: "research_participant_tokens", column: "voice_count" },
  { table: "research_participant_tokens", column: "voice_day_count" },
] as const;

async function backfillNullableResearchVoiceColumn(
  client: PoolClient,
  schema: string,
  target: typeof RESEARCH_VOICE_COUNTER_BACKFILLS[number],
  log: string[],
) {
  const voiceSessionsOnly = target.column === "voice_turn_count" || target.column === "voice_transcript_chars"
    ? " AND modality = 'VOICE'"
    : "";
  const valueExpression = target.column === "voice_turn_count"
    ? `COALESCE((SELECT COUNT(*)::INTEGER FROM "${schema}".research_turns AS turns WHERE turns.session_id = target.id), 0)`
    : target.column === "voice_transcript_chars"
      ? `COALESCE((SELECT SUM(char_length(content))::INTEGER FROM "${schema}".research_turns AS turns WHERE turns.session_id = target.id), 0)`
      : "0";
  let total = 0;
  while (true) {
    const result = await client.query(
      `WITH batch AS (
         SELECT id FROM "${schema}".${target.table}
         WHERE ${target.column} IS NULL${voiceSessionsOnly}
         LIMIT $1
       )
       UPDATE "${schema}".${target.table} AS target
       SET ${target.column} = ${valueExpression}
       FROM batch
       WHERE target.id = batch.id`,
      [RESEARCH_VOICE_BACKFILL_BATCH_SIZE],
    );
    const updated = result.rowCount ?? 0;
    total += updated;
    if (result.rowCount === null || result.rowCount < RESEARCH_VOICE_BACKFILL_BATCH_SIZE) break;
  }
  log.push(`  ✓ backfilled ${total} ${target.table}.${target.column} rows`);
}

const RESEARCH_CAPTURE_INDEXES = [
  "idx_research_participant_tokens_hash",
  "idx_research_participant_tokens_study_kind",
  "idx_research_sessions_resume_token",
  "idx_research_sessions_participant_token",
  "idx_research_requests_session_key",
  "idx_research_requests_session_created",
] as const;

const RESEARCH_GUIDED_UX_INDEXES = [
  "idx_research_attachments_blob_pathname",
  "idx_research_attachments_session_key",
  "idx_research_attachments_session_created",
  "idx_research_attachments_turn_created",
  "idx_research_attachments_workspace_status",
  "idx_research_voice_events_session_provider",
  "idx_research_voice_events_session_created",
] as const;

const RESEARCH_BLOB_CLEANUP_INDEXES = [
  "idx_research_blob_cleanups_pathname",
  "idx_research_blob_cleanups_workspace_retry",
] as const;

type BackfillPreflight = {
  rowCount: number;
  estimatedBytes: number;
  estimateBasis: "conservative full source-row bytes";
  available: boolean;
  passed: boolean;
};

type ResearchCapturePreflight = {
  limits: typeof DSQL_WRITE_LIMITS;
  tokenBackfill: BackfillPreflight;
  nextSequenceBackfill: BackfillPreflight;
  passed: boolean;
};

function toSafeNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : Number.MAX_SAFE_INTEGER;
}

function backfillResult(
  row: { row_count?: unknown; estimated_bytes?: unknown } | undefined,
  available: boolean
): BackfillPreflight {
  const rowCount = available ? toSafeNumber(row?.row_count) : 0;
  const estimatedBytes = available ? toSafeNumber(row?.estimated_bytes) : 0;
  return {
    rowCount,
    estimatedBytes,
    estimateBasis: "conservative full source-row bytes",
    available,
    passed:
      available &&
      rowCount <= DSQL_WRITE_LIMITS.maxRows &&
      estimatedBytes <= DSQL_WRITE_LIMITS.maxBytes,
  };
}

async function getResearchCapturePreflight(
  client: PoolClient,
  schema: string
): Promise<ResearchCapturePreflight> {
  const { rows: tableRows } = await client.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = $1
       AND table_name IN ('research_studies', 'research_sessions')`,
    [schema]
  );
  const tables = new Set(tableRows.map((row) => row.table_name));

  const tokenRows = tables.has("research_studies")
    ? (
        await client.query<{ row_count: string; estimated_bytes: string }>(`
          SELECT
            COUNT(*)::bigint AS row_count,
            COALESCE(SUM(pg_column_size(rs)), 0)::bigint AS estimated_bytes
          FROM "${schema}".research_studies rs
          WHERE share_token_hash IS NOT NULL
            AND share_expires_at IS NOT NULL
        `)
      ).rows
    : [];

  let sequenceRows: { row_count: string; estimated_bytes: string }[] = [];
  if (tables.has("research_sessions")) {
    const { rows: columnRows } = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.columns
         WHERE table_schema = $1
           AND table_name = 'research_sessions'
           AND column_name = 'next_sequence'
       ) AS exists`,
      [schema]
    );
    const onlyMissing = columnRows[0]?.exists ? "WHERE next_sequence IS NULL" : "";
    sequenceRows = (
      await client.query<{ row_count: string; estimated_bytes: string }>(`
        SELECT
          COUNT(*)::bigint AS row_count,
          COALESCE(SUM(pg_column_size(rs)), 0)::bigint AS estimated_bytes
        FROM "${schema}".research_sessions rs
        ${onlyMissing}
      `)
    ).rows;
  }

  const tokenBackfill = backfillResult(tokenRows[0], tables.has("research_studies"));
  const nextSequenceBackfill = backfillResult(
    sequenceRows[0],
    tables.has("research_sessions")
  );

  return {
    limits: DSQL_WRITE_LIMITS,
    tokenBackfill,
    nextSequenceBackfill,
    passed: tokenBackfill.passed && nextSequenceBackfill.passed,
  };
}

async function getResearchCaptureIndexStatus(client: PoolClient, schema: string) {
  const { rows } = await client.query<{ name: string; valid: boolean }>(
    `SELECT c.relname AS name, i.indisvalid AS valid
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1
       AND c.relname = ANY($2::text[])`,
    [schema, [...RESEARCH_CAPTURE_INDEXES]]
  );
  const validity = new Map(rows.map((row) => [row.name, row.valid]));
  const indexes = RESEARCH_CAPTURE_INDEXES.map((name) => ({
    name,
    present: validity.has(name),
    valid: validity.get(name) === true,
  }));

  return {
    indexes,
    indexesValid: indexes.every((index) => index.valid),
  };
}

async function getNamedIndexStatus(
  client: PoolClient,
  schema: string,
  expected: readonly string[],
) {
  const { rows } = await client.query<{ name: string; valid: boolean }>(
    `SELECT c.relname AS name, i.indisvalid AS valid
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1
       AND c.relname = ANY($2::text[])`,
    [schema, [...expected]],
  )
  const validity = new Map(rows.map((row) => [row.name, row.valid]))
  const indexes = expected.map((name) => ({
    name,
    present: validity.has(name),
    valid: validity.get(name) === true,
  }))
  return { indexes, indexesValid: indexes.every((index) => index.valid) }
}

async function getResearchVoiceControlPlaneReport(client: PoolClient, schema: string) {
  return getNamedIndexStatus(client, schema, RESEARCH_VOICE_CONTROL_PLANE_INDEXES)
}

async function assertResearchVoiceControlPlanePostconditions(client: PoolClient, schema: string) {
  const report = await getResearchVoiceControlPlaneReport(client, schema)
  if (!report.indexesValid) {
    const invalid = report.indexes.filter((index) => !index.valid).map((index) => index.name).join(", ")
    throw new Error(`Migration 047 postcondition failed: indexes are not ACTIVE: ${invalid}`)
  }
}

async function assertWorkspaceImportRecoveryPostconditions(client: PoolClient, schema: string) {
  const tables = ["workspace_import_operations", "workspace_import_receipts", "workspace_import_assets", "workspace_import_required_assets"]
  const { rows } = await client.query<{ name: string; present: boolean }>(
    `SELECT name, to_regclass(format('%I.%I', $1::text, name)) IS NOT NULL AS present
      FROM unnest($2::text[]) AS names(name)`,
    [schema, tables],
  )
  const indexes = await getNamedIndexStatus(client, schema, [
    "idx_workspace_import_operations_phase_lease_expires_at",
    "idx_workspace_import_assets_workspace_id_state",
    "idx_workspace_import_receipts_expires_at",
  ])
  if (rows.length !== tables.length || rows.some((row) => !row.present) || !indexes.indexesValid) {
    throw new Error("Migration 131 postcondition failed: workspace import catalog is incomplete")
  }
}

async function assertPmInterviewPostconditions(client: PoolClient, schema: string) {
  const [{ rows }, indexes] = await Promise.all([
    client.query<{ pm_table: boolean; description_column: boolean }>(
      `SELECT
        to_regclass(format('%I.pm_interviews', $1::text)) IS NOT NULL AS pm_table,
        EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name='assumptions' AND column_name='description') AS description_column`,
      [schema],
    ),
    getNamedIndexStatus(client, schema, PM_INTERVIEW_INDEXES),
  ])
  if (!rows[0]?.pm_table || !rows[0]?.description_column || !indexes.indexesValid) {
    const invalid = indexes.indexes.filter(index => !index.valid).map(index => index.name).join(", ")
    throw new Error(`Migration 050 postcondition failed: PM interview catalog is incomplete${invalid ? ` (${invalid})` : ""}.`)
  }
}

/**
 * ADR-0012 step 5. Promotion's convergence guarantee is the unique
 * (workspace_id, finding_key) index, so a receipt written while that index is
 * still building would advertise an idempotency property the database is not yet
 * enforcing — and duplicate Evidence rows created in that window are not
 * something a later rerun can undo. Verified before the receipt, like 047/050/051.
 */
async function assertResearchEvidencePromotionPostconditions(client: PoolClient, schema: string) {
  const [{ rows }, indexes] = await Promise.all([
    client.query<{ sources_table: boolean; evidence_columns: number }>(
      `SELECT
        to_regclass(format('%I.evidence_research_sources', $1::text)) IS NOT NULL AS sources_table,
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema=$1 AND table_name='evidence' AND column_name IN ('research_synthesis_id','finding_key')) AS evidence_columns`,
      [schema],
    ),
    getNamedIndexStatus(client, schema, RESEARCH_EVIDENCE_PROMOTION_INDEXES),
  ])
  if (!rows[0]?.sources_table || rows[0]?.evidence_columns !== 2 || !indexes.indexesValid) {
    const invalid = indexes.indexes.filter(index => !index.valid).map(index => index.name).join(", ")
    throw new Error(`Migration 052 postcondition failed: research evidence promotion catalog is incomplete${invalid ? ` (${invalid})` : ""}.`)
  }
}

async function getResearchGuidedUxReport(client: PoolClient, schema: string, asyncIndexJobIds: string[] = []) {
  const indexStatus = await getNamedIndexStatus(client, schema, RESEARCH_GUIDED_UX_INDEXES)
  const asyncIndexJobs = await getAsyncIndexJobStatus(client, asyncIndexJobIds)
  return {
    preflight: {
      passed: true,
      writesExistingRows: false,
      reason: "Migration 037 adds nullable columns and new empty tables; it performs no backfill.",
    },
    ...indexStatus,
    asyncIndexJobs,
  }
}

async function getResearchBlobCleanupReport(client: PoolClient, schema: string, asyncIndexJobIds: string[] = []) {
  const indexStatus = await getNamedIndexStatus(client, schema, RESEARCH_BLOB_CLEANUP_INDEXES)
  const asyncIndexJobs = await getAsyncIndexJobStatus(client, asyncIndexJobIds)
  return {
    preflight: {
      passed: true,
      writesExistingRows: false,
      reason: "Migration 038 creates a new empty table and performs no backfill.",
    },
    ...indexStatus,
    asyncIndexJobs,
  }
}

async function getAsyncIndexJobStatus(client: PoolClient, jobIds: string[]) {
  if (jobIds.length === 0) {
    return {
      waited: false,
      jobIds,
      jobs: [] as { jobId: string; status: string; details: string | null; objectName: string | null }[],
      reason:
        "No CREATE INDEX ASYNC job IDs were created by this request. Poll this authenticated GET until indexesValid is true before enabling the feature.",
    };
  }

  const { rows } = await client.query<{
    job_id: string;
    status: string;
    details: string | null;
    object_name: string | null;
  }>(
    `SELECT job_id, status, details, object_name
     FROM sys.jobs
     WHERE job_id = ANY($1::text[])`,
    [jobIds]
  );
  const jobsById = new Map(rows.map((row) => [row.job_id, row]));
  const jobs = jobIds.map((jobId) => {
    const job = jobsById.get(jobId);
    return {
      jobId,
      status: job?.status ?? "unknown",
      details: job?.details ?? null,
      objectName: job?.object_name ?? null,
    };
  });

  return {
    waited: false,
    jobIds,
    jobs,
    reason:
      "The route has a 60-second execution limit, while an async index build may run longer. Poll this authenticated GET until indexesValid is true before enabling the feature.",
  };
}

async function getResearchCaptureHardeningReport(
  client: PoolClient,
  schema: string,
  asyncIndexJobIds: string[] = []
) {
  const [preflight, indexStatus] = await Promise.all([
    getResearchCapturePreflight(client, schema),
    getResearchCaptureIndexStatus(client, schema),
  ]);
  const asyncIndexJobs = await getAsyncIndexJobStatus(client, asyncIndexJobIds);

  return {
    preflight,
    ...indexStatus,
    asyncIndexJobs,
  };
}

/**
 * The 048 legacy-repair report shown in the status response. It is informational, and it opens its own pooled Prisma client on a second
 * connection, so it must never be the thing that fails the whole status check (a connect failure here once crashed a deploy).
 *   - 048 already applied: skipped, no query at all. The report only describes what the one-off repair would still do.
 *   - otherwise: any error becomes { available: false, reason }. Missing review tables are already reported that way by
 *     getLegacyDecisionReviewRepairStatus itself; this adds the same for everything else (connection errors included).
 * Applying 048 explicitly (applyLegacyDecisionReviewRepair) stays strict and still throws.
 */
export async function inspectLegacyDecisionReviewRepairForStatus(pool: Pool, schema: string, appliedNames: readonly string[], inspectionPoolFactory?: InspectionPoolFactory) {
  if (appliedNames.includes(LEGACY_DECISION_REVIEW_REPAIR_MIGRATION)) {
    return { available: false as const, skipped: true as const, reason: `${LEGACY_DECISION_REVIEW_REPAIR_MIGRATION} is already applied; inspection skipped.` }
  }
  try {
    return await getLegacyDecisionReviewRepairStatus(pool, schema, inspectionPoolFactory)
  } catch (error) {
    return { available: false as const, reason: "Inspection failed; the status check continued without it.", error: describeInspectionFailure(error) }
  }
}

// GET — check migration status
export async function getMigrationStatus(pool: Pool, schema: string, inspectionPoolFactory?: InspectionPoolFactory) {
  const client = await pool.connect();

  try {
    // Check if tracking table exists
    const { rows } = await client.query<MigrationAttempt>(`
      SELECT migration_name as name, finished_at IS NOT NULL AS applied
       FROM "${schema}"._prisma_migrations
      ORDER BY started_at ASC
    `).catch(() => ({ rows: [] as MigrationAttempt[] }));
    const appliedNames = rows.filter((row) => row.applied !== false).map((row) => row.name)
    // `incompleteMigrations` stays raw attempt history. `unresolvedMigrations`
    // is the grouped current state and the only one of the two that clears once
    // a retry succeeds, so it — not attempt history — is what an alert or a
    // readiness gate should read.
    const { incomplete: incompleteNames, unresolved: unresolvedNames, retried: retriedMigrations } = classifyMigrationAttempts(rows)
    // `manifest` stays the complete registered list. `pending` is the subset
    // that can actually still apply here, and `notApplicable` explains the
    // difference — so a permanently-unapplicable entry is visible as a stated
    // reason rather than as indefinite pending work.
    const { environment, pending, notApplicable } = partitionPendingMigrations(schema, new Set(appliedNames))
    const [researchCaptureHardening, researchGuidedUx, researchBlobCleanup, researchVoiceControlPlane, decisionGateInfrastructure, decisionMigrationProgress, legacyDecisionReviewRepair] = await Promise.all([
      getResearchCaptureHardeningReport(client, schema),
      getResearchGuidedUxReport(client, schema),
      getResearchBlobCleanupReport(client, schema),
      getResearchVoiceControlPlaneReport(client, schema),
      getDecisionGateInfrastructureHealth(client, schema, appliedNames, unresolvedNames),
      client.query(`SELECT migration_name, attempt_id, plan_version, plan_fingerprint, next_step, executing_step, executing_started_at, pending_step, pending_job_id, claim_epoch, claimed_by IS NOT NULL AND claim_expires_at >= CURRENT_TIMESTAMP AS claimed, last_error, updated_at FROM "${schema}"._migration_execution_state ORDER BY updated_at DESC`).then(({ rows }) => rows).catch(() => []),
      inspectLegacyDecisionReviewRepairForStatus(pool, schema, appliedNames, inspectionPoolFactory),
    ]);

    // Counts only. linkIntegrity is null while the 071 tables do not exist; the
    // preflight (quarantine sizes) is readable before 071 is posted.
    const typedLinks = await statusUnlessLegacyDropped(client, schema, LEGACY_STATUS_SOURCES.typedLinks, () => getTypedLinkStatus(client, schema))

    // Computed once: the row-detail block reads its ids (the parity query needs the legacy tables; the detail block does not).
    const entityLinksReadParity = await getEntityLinksReadParityStatus(client, schema).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))

    return NextResponse.json({
      schema,
      schemaEnvironment: environment,
      appliedMigrations: appliedNames,
      incompleteMigrations: incompleteNames,
      unresolvedMigrations: unresolvedNames,
      retriedMigrations,
      manifest: MIGRATIONS.map((m) => m.name),
      pending: pending.map((m) => m.name),
      // Pending migrations that an untargeted POST deliberately never runs (they must be POSTed by name at the right
      // moment). `pending` still lists them, so read THIS field before concluding a deploy did not finish.
      explicitOnlyPending: pending.filter((m) => EXPLICIT_ONLY_MIGRATIONS.includes(m.name)).map((m) => m.name),
      notApplicable,
      researchCaptureHardening,
      researchGuidedUx,
      researchBlobCleanup,
      researchVoiceControlPlane,
      decisionGateInfrastructure,
      decisionMigrationProgress,
      legacyDecisionReviewRepair,
      geodeDocumentStorage: await getGeodeDocumentStorageHealth(client, schema, appliedNames.includes("059_geode_document_storage")),
      // Orphan / NULL / parent-drift counts for 068, visible before a human POSTs it.
      // Counts and capped quarantine ids for 095, readable before it is POSTed.
      entityLinksOpportunityBackfill: await statusUnlessLegacyDropped(client, schema, LEGACY_STATUS_SOURCES.opportunity, () => getEntityLinksOpportunityStatus(client, schema)),
      // Counts and capped quarantine ids for 096, readable before it is POSTed.
      entityLinksArtifactBackfill: await statusUnlessLegacyDropped(client, schema, LEGACY_STATUS_SOURCES.artifact, () => getEntityLinksArtifactStatus(client, schema)),
      // Counts and capped quarantine ids for 097 (task links), readable before it is POSTed.
      entityLinksTaskBackfill: await statusUnlessLegacyDropped(client, schema, LEGACY_STATUS_SOURCES.task, () => getEntityLinksTaskStatus(client, schema)),
      // Counts and capped quarantine ids for 115 (COMMENT and AGENT_CONVERSATION task links); `unmoved` must be 0 before task_links is dropped.
      entityLinksTaskLinkMove: await statusUnlessLegacyDropped(client, schema, LEGACY_STATUS_SOURCES.task, () => getEntityLinksTaskLinkMoveStatus(client, schema)),
      entityLinksConversationBackfill: await statusUnlessLegacyDropped(client, schema, LEGACY_STATUS_SOURCES.task, () => getEntityLinksConversationStatus(client, schema)),
      // Counts and capped quarantine ids for 098_entity_links_backfill_solution_key_result, readable before it is POSTed.
      entityLinksSolutionKeyResultBackfill: await statusUnlessLegacyDropped(client, schema, LEGACY_STATUS_SOURCES.solutionKeyResult, () => getEntityLinksSolutionKeyResultStatus(client, schema)),
      // Read-flip parity (PR A of the entity_links read flip): per family, live legacy rows vs live mirror rows, plus the read modes. Counts and capped ids only.
      entityLinksReadParity,
      // READ-ONLY metadata (no content) of the entity_links rows the parity ids name, plus task-owned rows the task readers would drop. Never fails the GET.
      entityLinksRowDetail: await getEntityLinksRowDetailStatus(client, schema, entityLinksReadParity).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })),
      // 116: which legacy relations still exist and whether the drop's preflight would pass right now (blockers listed). Read-only.
      entityLinksLegacyDrop: await getEntityLinksLegacyDropStatus(client, schema).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })),
      workItemIdsBackfill: await getWorkItemIdsBackfillStatus(client, schema).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })),
      workspaceIdBackfill: await getWorkspaceIdBackfillStatus(client, schema).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })),
      linkIntegrity: "error" in typedLinks || "legacyDropped" in typedLinks ? typedLinks : typedLinks.linkIntegrity,
      typedLinkPreflight: "error" in typedLinks || "legacyDropped" in typedLinks ? typedLinks : typedLinks.preflight,
    });
  } finally {
    client.release();

  }
}

/**
 * A status block that reads a legacy relation. Once migration 116 dropped it the block reports `{ legacyDropped: true }` instead of querying a
 * table that is not there (which would surface as a confusing error); any other failure is still reported as `{ error }`.
 */
async function statusUnlessLegacyDropped<T>(client: PoolClient, schema: string, needs: readonly LegacyRelation[], read: () => Promise<T>): Promise<T | { legacyDropped: true; missing: string[] } | { error: string }> {
  try {
    const missing = await missingLegacyRelations(client, schema, needs)
    if (missing.length > 0) return { legacyDropped: true, missing }
    return await read()
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** Migrations that an untargeted run must NOT pick up on its own: they are only correct at a moment a human chooses. */
const EXPLICIT_ONLY_MIGRATIONS: readonly string[] = [WORKSPACE_ID_RESIDUAL_MIGRATION, TYPED_LINK_RESIDUAL_MIGRATION, WORK_ITEM_IDS_RESIDUAL_MIGRATION, ENTITY_LINKS_OPPORTUNITY_BACKFILL_MIGRATION, ENTITY_LINKS_OPPORTUNITY_RESIDUAL_MIGRATION, ENTITY_LINKS_ARTIFACT_BACKFILL_MIGRATION, ENTITY_LINKS_TASK_BACKFILL_MIGRATION, ENTITY_LINKS_TASK_LINK_MOVE_MIGRATION, ENTITY_LINKS_CONVERSATION_BACKFILL_MIGRATION, ENTITY_LINKS_SOLUTION_KEY_RESULT_BACKFILL_MIGRATION, SHARED_COMPASS_AGENT_BOOTSTRAP_MIGRATION, WORKSPACE_MODULES_LEGACY_FLAG_BACKFILL_MIGRATION, ENTITY_LINKS_LEGACY_DROP_MIGRATION, DOC_KIND_BACKFILL_MIGRATION];

/**
 * Which pending migrations a POST runs: the named one, or everything except the explicit-only one-shots (069, 072, 094, 095, 096, 097, 115_entity_links_task_link_move, 116_entity_links_drop_legacy_tables, 098_entity_links_backfill_solution_key_result, 103, 106_entity_links_residual_opportunity, 118_doc_kind_backfill).
 * `includeExplicitOnly` is for callers that provision a FRESH schema (the scoped preview worker): there is no old
 * deployment to drain, so applying 069 straight after 068 is correct and required for the schema to reach "ready".
 * Production-style callers (the admin route, an untargeted POST) never set it.
 */
export function selectMigrationsToRun<T extends { name: string }>(pending: readonly T[], targetScript?: string, includeExplicitOnly = false): T[] {
  if (targetScript) return pending.filter((m) => m.name === targetScript);
  return includeExplicitOnly ? [...pending] : pending.filter((m) => !EXPLICIT_ONLY_MIGRATIONS.includes(m.name));
}

/** The explicit-only migrations an untargeted run left pending (so the response can say so instead of "up to date"). */
export function skippedExplicitOnly<T extends { name: string }>(pending: readonly T[], targetScript?: string, includeExplicitOnly = false): string[] {
  if (targetScript || includeExplicitOnly) return [];
  return pending.filter((m) => EXPLICIT_ONLY_MIGRATIONS.includes(m.name)).map((m) => m.name);
}

// POST — apply a migration (or all pending)
export function assertManagedMigrationManifest(schema: string): void {
  if (!/^compass_pr_276_[a-f0-9]{12}$/.test(schema)) throw new Error("Invalid managed migration schema");
  assertReviewedManagedManifest(partitionPendingMigrations(schema, new Set()).pending);
}

export async function applyMigrations(pool: Pool, schema: string, targetScript?: string, options: { preProvisionedSchema?: boolean; managedPilot?: boolean; legacyDecisionRepairManifest?: LegacyDecisionRepairManifest; includeExplicitOnly?: boolean } = {}) {
  if (options.managedPilot && (!options.preProvisionedSchema || !/^compass_pr_276_[a-f0-9]{12}$/.test(schema) || !targetScript)) throw new Error("Invalid managed migration invocation");
  if (options.managedPilot) assertManagedMigrationManifest(schema);
  // A well-typed but unregistered name is a mistake (typo, wrong branch), not "all migrations up to date".
  if (targetScript && !MIGRATIONS_BY_NAME.has(targetScript)) {
    return NextResponse.json({ error: `Unknown migration "${targetScript}". Nothing was applied. GET this endpoint for the registered manifest.`, schema }, { status: 404 });
  }
  const client = await pool.connect();
  const log: string[] = [`Using schema: ${schema}`];
  const researchCaptureAsyncIndexJobIds: string[] = [];
  const researchGuidedUxAsyncIndexJobIds: string[] = [];
  const researchBlobCleanupAsyncIndexJobIds: string[] = [];

  try {
    // Ensure schema exists
    if (options.preProvisionedSchema) {
      const existing = await client.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name=$1", [schema]);
      if (existing.rows.length !== 1) throw new Error("Pre-provisioned schema is not accessible");
    } else {
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    }

    // Ensure migration tracking table
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"._prisma_migrations (
        id               UUID    NOT NULL DEFAULT gen_random_uuid(),
        migration_name   VARCHAR(255) NOT NULL,
        started_at       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at      TIMESTAMP(3),
        CONSTRAINT _prisma_migrations_pkey PRIMARY KEY (id)
      )
    `);

    // Get already-applied migrations
    const { rows: applied } = await client.query<{ migration_name: string }>(
      `SELECT migration_name FROM "${schema}"._prisma_migrations WHERE finished_at IS NOT NULL`
    );
    const appliedSet = new Set(applied.map((r) => r.migration_name));

    // Single source of applicability, shared with the status report: scoped to
    // the wrong environment, or already settled by an applied alternative.
    const { environment, pending, notApplicable } = partitionPendingMigrations(schema, appliedSet);

    // A targeted POST naming a migration that cannot apply here must say so.
    // Silently running nothing and answering "all migrations up to date" would
    // report success for work that was never done.
    if (targetScript && !appliedSet.has(targetScript)) {
      const refusal = notApplicable.find((entry) => entry.name === targetScript);
      if (refusal) {
        return NextResponse.json({
          error: `Migration ${targetScript} is not applicable to schema "${schema}" (${environment ?? "unrecognized environment"}): ${refusal.reason}. Nothing was applied.`,
          schema,
          schemaEnvironment: environment,
          notApplicable: [refusal],
        }, { status: 409 });
      }
    }

    // 069 is a ONE-SHOT second pass that is only correct after the deploy that writes workspace_id has fully rolled out.
    // A POST-all would run it at the wrong time and, because receipts are final, leave later NULL rows hidden, so it is
    // only ever run when named explicitly. (Rows that appear afterwards are fixed by the repeatable
    // {"action":"backfill-workspace-id"} repair, which records no receipt.)
    const toRun = selectMigrationsToRun(pending, targetScript, options.includeExplicitOnly);
    const skippedExplicit = skippedExplicitOnly(pending, targetScript, options.includeExplicitOnly);
    const skipNote = skippedExplicit.length
      ? `Skipped (explicit-only, still pending): ${skippedExplicit.join(", ")}. POST {"script":"${skippedExplicit[0]}"} after the deploy it follows has fully rolled out (see the header comment of its migration.sql).`
      : null;
    if (skipNote) log.push(skipNote)

    if (toRun.length === 0) {
      const [researchCaptureHardening, researchGuidedUx, researchBlobCleanup, researchVoiceControlPlane] = await Promise.all([
        getResearchCaptureHardeningReport(client, schema),
        getResearchGuidedUxReport(client, schema),
        getResearchBlobCleanupReport(client, schema),
        getResearchVoiceControlPlaneReport(client, schema),
      ]);
      return NextResponse.json({
        // Honest when something explicit-only is still pending: it is NOT "all up to date".
        message: skipNote ? `Nothing to apply automatically. ${skipNote}` : "Nothing to apply. All migrations up to date.",
        schema,
        ...(skippedExplicit.length ? { skippedExplicitOnly: skippedExplicit } : {}),
        researchCaptureHardening,
        researchGuidedUx,
        researchBlobCleanup,
        researchVoiceControlPlane,
      });
    }

    const decisionMigration = isDecisionMigration(toRun[0].name) ? toRun[0] : undefined
    if (decisionMigration) {
      // Decision-gate migrations advance one durable step per invocation. In
      // all-pending mode no dependent migration starts until this one reaches
      // its terminal postcondition check and receives a finished receipt.
      await client.query(`SET search_path TO "${schema}"`)
      const existingState = decisionMigration.name === "042_native_decision_gates_repair"
        ? (await client.query<{ attempt_id: string }>(`SELECT attempt_id FROM "${schema}"._migration_execution_state WHERE migration_name=$1`, [decisionMigration.name]).catch(() => ({ rows: [] as { attempt_id: string }[] }))).rows[0]
        : undefined
      // Exact partial-catalog preflight is the admission gate for creating the
      // durable 042 attempt. Once admitted, the evolving catalog may contain
      // intentionally building indexes; resumes rely on fenced state/job
      // correlation and the terminal exact postconditions instead.
      const repairState = decisionMigration.name === "042_native_decision_gates_repair" && !existingState
        ? await inspectRepair039State(client, schema)
        : undefined
      const progress = await advanceDecisionMigration(client, schema, decisionMigration as { name: DecisionMigrationName; filePath: string }, log, repairState)
      return NextResponse.json({ schema, migrationProgress: progress, message: log.join("\n") }, { status: progress.status })
    }

    for (const migration of toRun) {
      log.push(`\nApplying: ${migration.name}`);
      const repair039State = migration.name === "042_native_decision_gates_repair"
        ? await inspectRepair039State(client, schema)
        : null

      if (migration.name === "036_research_capture_hardening") {
        const preflight = await getResearchCapturePreflight(client, schema);
        if (!preflight.passed) {
          const indexStatus = await getResearchCaptureIndexStatus(client, schema);
          return NextResponse.json(
            {
              error:
                "Migration 036 preflight failed Aurora DSQL's 3,000-row or 10 MiB write-transaction limit.",
              schema,
              researchCaptureHardening: {
                preflight,
                ...indexStatus,
                asyncIndexJobs: {
                  waited: false,
                  jobIds: [] as string[],
                  reason: "Migration 036 was not started, so there are no async index jobs.",
                },
              },
            },
            { status: 409 }
          );
        }
      }

      // Fail closed before the attempt is recorded or any DDL runs: nothing is
      // changed and no unfinished receipt is left behind.
      if (migration.name === TYPED_LINK_TABLES_MIGRATION || migration.name === TYPED_LINK_RESIDUAL_MIGRATION) await assertTypedLinkPreconditions(client, schema, migration.name)

      const rawSql = readFileSync(migration.filePath, "utf-8");
      const voiceCatalog = ["047_research_voice_control_plane", "049_research_participant_voice"].includes(migration.name) ? voiceMigrationCatalog(rawSql, migration.name) : undefined;
      // Admit partial 047 only when every existing object has the intended
      // definition. A previous unfinished receipt remains forensic evidence.
      const voiceExisting = voiceCatalog ? await inspectVoiceMigrationCatalog(client, schema, voiceCatalog) : undefined;
      const attemptId = randomUUID()
      await client.query(
        `INSERT INTO "${schema}"._prisma_migrations (id, migration_name) VALUES ($1, $2)`,
        [attemptId, migration.name],
      )

      // Strip all SQL line comments (-- ...) before splitting, so a leading
      // comment on a CREATE statement can't cause the whole statement to be
      // silently dropped by the startsWith("--") filter.
      const strippedSql = rawSql
        .split("\n")
        .map((line) => line.replace(/--.*$/, "").trimEnd())
        .join("\n");

      // Split on statement boundaries and run them one by one.
      const statements = strippedSql
        .split(/;\s*\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .map((s) => (s.endsWith(";") ? s : `${s};`));

      // Prefix unqualified DDL with schema search_path
      await client.query(`SET search_path TO "${schema}"`);

      let pendingRoadmapCommitmentProvenanceBackfill = false;
      for (const stmt of statements) {
        // 001 predates isolated schemas. Only this exact reviewed global DDL
        // is omitted in the opt-in pilot; all production behavior is unchanged.
        if (options.managedPilot && migration.name === "001_init" && stmt === 'CREATE SCHEMA IF NOT EXISTS "public";') continue;
        try {
          const existingTable = stmt.match(/^CREATE TABLE (\w+) /)?.[1];
          const existingIndex = stmt.match(/^CREATE (?:UNIQUE )?INDEX ASYNC (\w+) /)?.[1];
          if (voiceExisting && ((existingTable && voiceExisting.tables.includes(existingTable)) || (existingIndex && voiceExisting.indexes.some((index) => index.name === existingIndex)))) {
            log.push(`  ~ verified matching ${migration.name} object already exists (skipped)`);
            continue;
          }
          // ASYNC is mandatory on DSQL and unsupported by local PostgreSQL.
          // DATABASE_URL is the worktree-bootstrap local-mode signal.
          const executableStmt = usesPlainPostgres(process.env)
            ? stmt.replace(/\bINDEX ASYNC\b/gi, "INDEX").replace(/ALTER\s+TABLE\s+ASYNC/gi, "ALTER TABLE")
            : stmt;
          const voiceCounterBackfill = migration.name === "047_research_voice_control_plane"
            ? RESEARCH_VOICE_COUNTER_BACKFILLS.find(({ table, column }) =>
                new RegExp(`^ALTER\\s+TABLE\\s+${table}\\s+ALTER\\s+COLUMN\\s+${column}\\s+SET\\s+DEFAULT\\s+0`, "i").test(executableStmt))
            : undefined;
          if (voiceCounterBackfill) {
            await backfillNullableResearchVoiceColumn(client, schema, voiceCounterBackfill, log);
          }
          if (repair039State?.checkPresent && /ADD\s+CONSTRAINT\s+"chk_roadmap_items_commitment_provenance_not_null"/i.test(executableStmt)) {
            log.push("  ~ matching provenance CHECK already exists (skipped)")
            continue
          }
          if (repair039State?.checkValid && /VALIDATE\s+CONSTRAINT\s+"chk_roadmap_items_commitment_provenance_not_null"/i.test(executableStmt)) {
            log.push("  ~ provenance CHECK already validated (skipped)")
            continue
          }
          const result = await client.query<{ job_id?: string }>(executableStmt);
          if (!usesPlainPostgres(process.env) && ASYNC_WAIT_MIGRATIONS.includes(migration.name as typeof ASYNC_WAIT_MIGRATIONS[number]) && /(?:CREATE\s+(?:UNIQUE\s+)?INDEX\s+ASYNC|ALTER\s+TABLE\s+ASYNC)/i.test(stmt)) {
            const jobId = result.rows[0]?.job_id
            // IF NOT EXISTS returns no job for an already-created agent index.
            // Its validity is checked before a completion receipt is written.
            if (!jobId && ["049_agent_identity", "050_pm_interviews", "051_pm_agent_handoff", "052_research_evidence_promotion", "053_shared_field_option_sets", "054_webauthn_authenticators", "055_oauth_authorization_server", "056_agent_scoped_oauth_binding", "058_oauth_authorization_events", "059_geode_document_storage", "060_workspace_updates", "061_product_analytics", "062_mcp_connectors", "064_embed_feedback_sources", "067_card_sort_rounds", "068_card_sort_new_entries", "068_follows_notifications", "068_workspace_id_on_solution_objective", "071_typed_link_tables", "074_portal_home_layout", "079_roadmap_views", "069_background_agent_runs", "082_agent_conversation_participants", "091_entity_links", "092_work_item_ids", "098_agent_kind_and_workspace_owner", "100_saved_views_surface", "100_agent_runs_agent_attribution", "101_agent_default_selection", "104_agent_retention_indexes", "107_workspace_modules", "109_agent_conversation_reviews", "110_agent_ui_control", "110_agent_sandbox_class", "110_artifact_external_share", "120_agent_child_runs", "121_agent_interactive_controls", "122_agent_orchestrator_supervision", "123_agent_orchestrator_wakeups", "113_custom_field_inheritance_rules", "126_external_links", "127_decision_votes", "129_agent_message_run_id", "131_workspace_import_recovery", "132_agent_run_channels"].includes(migration.name)) continue
            if (!jobId) throw new Error(`Migration ${migration.name} async DDL returned no job_id.`)
            await client.query("CALL sys.wait_for_job($1)", [jobId])
            const waited = await client.query<{ status: string }>("SELECT status FROM sys.jobs WHERE job_id = $1", [jobId])
            if (waited.rows[0]?.status !== "completed") throw new Error(`Aurora DSQL async DDL job ${jobId} did not complete successfully.`)
          }
          if ((migration.name === "039_native_decision_gates" || migration.name === "042_native_decision_gates_repair") && /ALTER\s+COLUMN\s+"?now_commitment_provenance"?\s+SET\s+DEFAULT/i.test(executableStmt)) {
            pendingRoadmapCommitmentProvenanceBackfill = true;
          } else if ((migration.name === "039_native_decision_gates" || migration.name === "042_native_decision_gates_repair") && pendingRoadmapCommitmentProvenanceBackfill && /^COMMIT;?$/i.test(executableStmt.trim())) {
            pendingRoadmapCommitmentProvenanceBackfill = false;
            await backfillRoadmapCommitmentProvenance(client, schema, log);
          }
          if (!usesPlainPostgres(process.env) && /CREATE\s+(?:UNIQUE\s+)?INDEX\s+ASYNC/i.test(stmt)) {
            const jobId = result.rows[0]?.job_id;
            if (jobId && migration.name === "036_research_capture_hardening") {
              researchCaptureAsyncIndexJobIds.push(jobId);
            } else if (jobId && migration.name === "037_research_guided_ux") {
              researchGuidedUxAsyncIndexJobIds.push(jobId);
            } else if (jobId && migration.name === "038_research_blob_cleanup") {
              researchBlobCleanupAsyncIndexJobIds.push(jobId);
            }
          }
          const label = executableStmt.slice(0, 60).replace(/\s+/g, " ");
          log.push(`  ✓ ${label}…`);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          if (!voiceCatalog && msg.includes("already exists")) {
            log.push(`  ~ already exists (skipped)`);
          } else {
            log.push(`  ✗ Error: ${msg}`);
            throw e;
          }
        }
      }

      if (migration.name === LEGACY_DECISION_REVIEW_REPAIR_MIGRATION) {
        const repair = await applyLegacyDecisionReviewRepair(pool, schema, options.legacyDecisionRepairManifest)
        log.push(`  ✓ legacy review repair: ${repair.workspaceStatus === "NOT_PRESENT" ? "target workspace not present" : repair.requests.map(({ status }) => status).join(", ")}`)
      }

      // Older link hooks read tables that migration 116 may have dropped. 116 only drops after proving every live row is in entity_links, so a
      // hook whose source is gone has nothing left to carry over: skip it (the receipt below is still recorded).
      const missingLegacySources = LEGACY_SOURCES_BY_MIGRATION[migration.name] ? await missingLegacyRelations(client, schema, LEGACY_SOURCES_BY_MIGRATION[migration.name]) : []
      const legacySourceGone = missingLegacySources.length > 0
      if (legacySourceGone) log.push(`  ~ ${migration.name}: legacy source ${missingLegacySources.join(", ")} already dropped by ${ENTITY_LINKS_LEGACY_DROP_MIGRATION}; nothing to carry over (data half skipped)`)
      await assertDecisionMigrationPostconditions(client, schema, migration.name)
      if (migration.name === "049_research_participant_voice") {
        await inspectVoiceMigrationCatalog(client, schema, voiceCatalog!, true)
      }
      if (migration.name === "047_research_voice_control_plane") {
        await inspectVoiceMigrationCatalog(client, schema, voiceCatalog!, true)
        await assertResearchVoiceControlPlanePostconditions(client, schema)
      }
      if (migration.name === "050_pm_interviews") await assertPmInterviewPostconditions(client, schema)
      if (migration.name === "131_workspace_import_recovery") await assertWorkspaceImportRecoveryPostconditions(client, schema)
      if (migration.name === "051_pm_agent_handoff") {
        const indexes = await getNamedIndexStatus(client, schema, ["idx_pm_interviews_agent_conversation"])
        const columns = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM information_schema.columns WHERE table_schema=$1 AND ((table_name='pm_interviews' AND column_name='agent_conversation_id') OR (table_name='agent_conversations' AND column_name='interview_processing_json') OR (table_name='api_keys' AND column_name IN ('scope_conversation_id','scope_claim_id')))", [schema])
        if (!indexes.indexesValid || columns.rows[0]?.count !== "4") throw new Error("Migration 051 postcondition failed: interview agent handoff catalog incomplete")
      }
      if (migration.name === "049_agent_identity") await assertAgentIdentityMigration(client, schema)
      if (migration.name === "052_research_evidence_promotion") await assertResearchEvidencePromotionPostconditions(client, schema)
      if (migration.name === "053_shared_field_option_sets") await assertSharedFieldOptionSetsMigration(client, schema)
      if (migration.name === "055_oauth_authorization_server") await assertOAuthAuthorizationServerMigration(client, schema)
      if (migration.name === "056_agent_scoped_oauth_binding") await assertAgentScopedOAuthBindingMigration(client, schema)
      if (migration.name === "057_oauth_forced_reconsent") await assertOAuthForcedReconsentMigration(client, schema)
      if (migration.name === "058_oauth_authorization_events") await assertOAuthAuthorizationEventsMigration(client, schema)
      if (migration.name === "061_product_analytics") await assertProductAnalyticsMigration(client, schema)
      if (migration.name === "063_metrics_dashboard") await assertMetricsDashboardMigration(client, schema)
      if (migration.name === "064_embed_feedback_sources") await assertEmbedFeedbackSourcesMigration(client, schema)
      if (migration.name === "067_card_sort_rounds") await assertCardSortRoundsMigration(client, schema)
      if (migration.name === "068_card_sort_new_entries") await assertCardSortNewEntriesMigration(client, schema)
      if (migration.name === "059_geode_document_storage") await assertGeodeDocumentStorageMigration(client, schema)
      if (migration.name === "060_workspace_updates") await assertWorkspaceUpdatesMigration(client, schema)
      if (migration.name === "062_mcp_connectors") await assertMcpConnectorsMigration(client, schema)
      if (migration.name === "068_follows_notifications") await assertFollowsNotificationsMigration(client, schema)
      if (migration.name === "074_portal_home_layout") await assertPortalHomeLayoutMigration(client, schema)
      if (migration.name === "113_doc_publishing") await assertDocPublishingMigration(client, schema)
      if (migration.name === "114_portal_home_template") await assertPortalHomeTemplateMigration(client, schema)
      if (migration.name === "125_portal_session_workspace") await assertPortalSessionWorkspaceMigration(client, schema)
      if (migration.name === "117_doc_kind") await assertDocKindMigration(client, schema)
      if (migration.name === "113_custom_field_inheritance_rules") await assertCustomFieldInheritanceRulesMigration(client, schema)
      if (migration.name === "075_roadmap_item_provenance") await assertRoadmapItemProvenanceMigration(client, schema)
      if (migration.name === "079_roadmap_views") await assertRoadmapViewsMigration(client, schema)
      if (migration.name === SAVED_VIEWS_SURFACE_MIGRATION) {
        // Data half: stamp the surface on legacy rows, then prove it. Before the receipt, so a failure leaves an unfinished attempt.
        await backfillSavedViewsSurface(client, schema, log)
        await assertSavedViewsSurfaceMigration(client, schema)
      }
      if (migration.name === "080_agent_sessions") await assertAgentSessionsMigration(client, schema)
      if (migration.name === "081_agent_web_searches") await assertAgentWebSearchesMigration(client, schema)
      if (migration.name === "082_agent_conversation_participants") await assertAgentConversationParticipantsMigration(client, schema)
      if (migration.name === "098_agent_kind_and_workspace_owner") await assertAgentKindAndWorkspaceOwnerMigration(client, schema)
      if (migration.name === "099_agent_owner_user_nullable") await assertAgentOwnerUserNullableMigration(client, schema)
      if (migration.name === "100_agent_runs_agent_attribution") await assertAgentRunAttributionMigration(client, schema)
      if (migration.name === "101_agent_default_selection") await assertAgentDefaultSelectionMigration(client, schema)
      if (migration.name === "102_agent_run_caps") await assertAgentRunCapsMigration(client, schema)
      if (migration.name === AGENT_RETENTION_INDEXES_MIGRATION) await assertAgentRetentionIndexesMigration(client, schema)
      if (migration.name === AGENT_CONVERSATION_REVIEWS_MIGRATION) await assertAgentConversationReviewsMigration(client, schema)
      if (migration.name === AGENT_BOARD_RICH_CARDS_MIGRATION) await assertAgentBoardRichCardsMigration(client, schema)
      if (migration.name === AGENT_CHILD_RUNS_MIGRATION) await assertAgentChildRunsMigration(client, schema)
      if (migration.name === AGENT_INTERACTIVE_CONTROLS_MIGRATION) await assertAgentInteractiveControlsMigration(client, schema)
      if (migration.name === AGENT_ORCHESTRATOR_SUPERVISION_MIGRATION) await assertAgentOrchestratorSupervisionMigration(client, schema)
      if (migration.name === AGENT_ORCHESTRATOR_WAKEUPS_MIGRATION) await assertAgentOrchestratorWakeupsMigration(client, schema)
      if (migration.name === AGENT_WEB_FETCHES_MIGRATION) await assertAgentWebFetchesMigration(client, schema)
      if (migration.name === EXTERNAL_LINKS_MIGRATION) await assertExternalLinksMigration(client, schema)
      if (migration.name === UNIFIED_CONVERSATIONS_MIGRATION) await assertUnifiedConversationsMigration(client, schema)
      if (migration.name === "110_artifact_external_share") await assertArtifactExternalShareMigration(client, schema)
      if (migration.name === AGENT_SANDBOX_CLASS_MIGRATION) await assertAgentSandboxClassMigration(client, schema)
      if (migration.name === "126_doc_version_numbers" || migration.name === "128_task_start_date") {
        await assertSchemaFirstNullableColumn(client, schema, SCHEMA_FIRST_NULLABLE_COLUMNS[migration.name])
      }
      if (migration.name === DECISION_VOTES_MIGRATION) await assertDecisionVotesMigration(client, schema)
      if (migration.name === AGENT_MESSAGE_RUN_ID_MIGRATION) await assertAgentMessageRunIdMigration(client, schema)
      if (migration.name === AGENT_SANDBOX_OPERATIONS_MIGRATION) await assertAgentSandboxOperationsMigration(client, schema)
      if (migration.name === AGENT_RUN_CHANNELS_MIGRATION) await assertAgentRunChannelsMigration(client, schema)
      if (migration.name === WORKSPACE_ID_MIGRATION || migration.name === WORKSPACE_ID_RESIDUAL_MIGRATION) {
        // Data half: backfill from the parent in bounded batches, then prove it.
        // Both run before the receipt below, so a failure leaves an unfinished
        // attempt and the next POST resumes from the remaining NULL rows.
        await backfillWorkspaceIdOnSolutionObjective(client, schema, log)
        await assertWorkspaceIdOnSolutionObjective(client, schema, migration.name)
      }
      if (!legacySourceGone && (migration.name === TYPED_LINK_TABLES_MIGRATION || migration.name === TYPED_LINK_RESIDUAL_MIGRATION)) {
        // Data half: backfill links from the legacy pointer (orphans are
        // quarantined, not linked), then prove integrity. Both run before the
        // receipt below; a failure leaves an unfinished attempt and the next
        // POST resumes from the remaining unlinked rows. 072 runs the very same
        // idempotent function after the dual-writing code is live.
        await backfillOpportunityObjectiveLinks(client, schema, log, undefined, migration.name)
        await assertTypedLinkTables(client, schema, migration.name)
      }
      if (migration.name === OBJECTIVE_OPTIONAL_CYCLE_MIGRATION) await assertObjectiveCycleIdNullable(client, schema)
      if (migration.name === "077_artifact_screenshots") await assertArtifactScreenshotsMigration(client, schema)
      if (migration.name === "069_background_agent_runs") await assertBackgroundAgentRunsMigration(client, schema)
      if (migration.name === "091_entity_links") await assertEntityLinksMigration(client, schema)
      if (migration.name === WORK_ITEM_IDS_MIGRATION) await assertWorkItemIdsMigration(client, schema)
      if (migration.name === WORK_ITEM_IDS_BACKFILL_MIGRATION || migration.name === WORK_ITEM_IDS_RESIDUAL_MIGRATION) {
        // Data half: fill workspace_id from the parent, number the existing rows from the shared counter, then prove it.
        // Both run before the receipt below, so a failure leaves an unfinished attempt and the next POST resumes.
        await backfillWorkItemIds(client, schema, log)
        await assertWorkItemIdsBackfill(client, schema, migration.name)
      }
      if (!legacySourceGone && (migration.name === ENTITY_LINKS_OPPORTUNITY_BACKFILL_MIGRATION || migration.name === ENTITY_LINKS_OPPORTUNITY_RESIDUAL_MIGRATION)) {
        // Data half: mirror the legacy rows (quarantining the inconsistent ones), then prove it. Before the receipt below, so a failure
        // leaves an unfinished attempt and the next POST resumes.
        await backfillEntityLinksOpportunity(client, schema, log)
        await assertEntityLinksOpportunityBackfill(client, schema)
      }
      if (!legacySourceGone && migration.name === ENTITY_LINKS_ARTIFACT_BACKFILL_MIGRATION) {
        // Data half: mirror the artifact_links rows (quarantining the inconsistent ones), then prove it. Before the receipt below, so a failure
        // leaves an unfinished attempt and the next POST resumes.
        await backfillEntityLinksArtifact(client, schema, log)
        await assertEntityLinksArtifactBackfill(client, schema)
      }
      if (!legacySourceGone && migration.name === ENTITY_LINKS_TASK_BACKFILL_MIGRATION) {
        // Data half: mirror the legacy task links (quarantining the inconsistent ones), then prove it. Before the receipt below, so a failure
        // leaves an unfinished attempt and the next POST resumes.
        await backfillEntityLinksTask(client, schema, log)
        await assertEntityLinksTaskBackfill(client, schema)
      }
      if (!legacySourceGone && migration.name === ENTITY_LINKS_TASK_LINK_MOVE_MIGRATION) {
        // Data half: copy the COMMENT and AGENT_CONVERSATION task links into entity_links (insert-only, quarantining the inconsistent ones), then
        // prove per-type pair-set and row-count equality. Before the receipt below, so a failure leaves an unfinished attempt and the next POST resumes.
        await moveTaskLinksToEntityLinks(client, schema, log)
        await assertEntityLinksTaskLinkMove(client, schema)
      }
      if (migration.name === ENTITY_LINKS_LEGACY_DROP_MIGRATION) {
        // IRREVERSIBLE. The hook runs its read-only preflight first and throws (dropping nothing) unless every check passes, then drops the four
        // legacy tables and the pointer column (one DDL per autocommit statement), then proves they are gone. Before the receipt below, so a
        // failure leaves an unfinished attempt and the next POST resumes (every drop is IF EXISTS).
        await dropLegacyLinkRelations(client, schema, log)
        await assertLegacyDropped(client, schema)
      }
      if (!legacySourceGone && migration.name === ENTITY_LINKS_CONVERSATION_BACKFILL_MIGRATION) {
        // Data half: link the legacy AGENT_CONVERSATION task links as CONVERSATION_CREATED (quarantining the inconsistent ones), then prove it. Before
        // the receipt below, so a failure leaves an unfinished attempt and the next POST resumes.
        await backfillEntityLinksConversation(client, schema, log)
        await assertEntityLinksConversationBackfill(client, schema)
      }
      if (!legacySourceGone && migration.name === ENTITY_LINKS_SOLUTION_KEY_RESULT_BACKFILL_MIGRATION) {
        // Data half: mirror the legacy Solution-Key Result links (quarantining the inconsistent ones), then prove it. Before the receipt below, so a
        // failure leaves an unfinished attempt and the next POST resumes.
        await backfillEntityLinksSolutionKeyResult(client, schema, log)
        await assertEntityLinksSolutionKeyResultBackfill(client, schema)
      }
      if (migration.name === SHARED_COMPASS_AGENT_BOOTSTRAP_MIGRATION) {
        // Data half: create the shared Compass Agent in the NAMED workspaces, then prove it. Before the receipt below, so a failure leaves an
        // unfinished attempt and the next POST resumes.
        await runSharedCompassAgentBootstrap(client, schema, log)
      }
      if (migration.name === WORKSPACE_MODULES_MIGRATION) {
        // Data half: carry workspaces.launch_workflow_enabled into launch_workflow rows, then prove the table and the carry-over.
        // Before the receipt below, so a failure leaves an unfinished attempt and the next POST resumes.
        await backfillLaunchWorkflowModules(client, schema, log)
        await assertWorkspaceModulesMigration(client, schema)
      }
      if (migration.name === DOC_KIND_BACKFILL_MIGRATION) {
        // Data half only (explicit-only): classify existing docs from their title and parent page, then prove no classifiable doc is still NULL.
        // Before the receipt below, so a failure leaves an unfinished attempt and the next POST resumes.
        await backfillDocKinds(client, schema, log)
        await assertDocKindBackfill(client, schema)
      }
      if (migration.name === WORKSPACE_MODULES_LEGACY_FLAG_BACKFILL_MIGRATION) {
        // Data half only (explicit-only): enable the modules whose legacy env flag is "1" here, then prove every workspace has the row.
        await backfillLegacyFlagModules(client, schema, log)
        await assertLegacyFlagBackfill(client, schema)
      }
      if (migration.name === "090_v0_chat_artifacts") {
        const columns = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM information_schema.columns WHERE table_schema=$1 AND ((table_name='artifacts' AND column_name='v0_chat_id') OR (table_name='artifact_revisions' AND column_name='v0_version_id'))", [schema])
        if (columns.rows[0]?.count !== "2") throw new Error("Migration 090 postcondition failed: v0 artifact columns missing")
      }

      if (migration.name === "105_workspace_agent_github_repos") {
        const column = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM information_schema.columns WHERE table_schema=$1 AND table_name='workspaces' AND column_name='agent_github_repos'", [schema])
        if (column.rows[0]?.count !== "1") throw new Error("Migration 105 postcondition failed: workspaces.agent_github_repos missing")
      }

      if (migration.name === "110_workspace_anthropic_api_key") {
        const columns = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM information_schema.columns WHERE table_schema=$1 AND table_name='workspaces' AND column_name IN ('anthropic_api_key_encrypted','anthropic_api_key_last4')", [schema])
        if (columns.rows[0]?.count !== "2") throw new Error("Migration 110 postcondition failed: workspaces.anthropic_api_key_encrypted/anthropic_api_key_last4 missing")
      }

      // Only this distinct attempt becomes a successful receipt. A failed
      // attempt remains unfinished as forensic evidence and is never relabeled.
      await client.query(
        `UPDATE "${schema}"._prisma_migrations SET finished_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [attemptId]
      );

      log.push(`  ✅ ${migration.name} applied`);
    }

    const researchCaptureHardening = await getResearchCaptureHardeningReport(
      client,
      schema,
      researchCaptureAsyncIndexJobIds
    );
    const researchGuidedUx = await getResearchGuidedUxReport(client, schema, researchGuidedUxAsyncIndexJobIds);
    const researchBlobCleanup = await getResearchBlobCleanupReport(client, schema, researchBlobCleanupAsyncIndexJobIds);
    const researchVoiceControlPlane = await getResearchVoiceControlPlaneReport(client, schema);
    return NextResponse.json({ message: log.join("\n"), schema, ...(skippedExplicit.length ? { skippedExplicitOnly: skippedExplicit } : {}), researchCaptureHardening, researchGuidedUx, researchBlobCleanup, researchVoiceControlPlane });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: msg, log: log.join("\n"), schema }, { status: 500 });
  } finally {
    client.release();

  }
}
