import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Reviewed SQL at main 254cbe2. These are intentional approval pins, not generated
 * runtime metadata. Any manifest/file change requires another complete migration
 * audit and an explicit code review of these pins; never refresh automatically.
 * The only runtime SQL exception is runner's exact001 CREATE SCHEMA public skip.
 *
 * `062_mcp_connectors` is pinned by the ADR-0018 connector PR and has NOT been
 * through that audit yet — it is here because `assertReviewedManagedManifest`
 * pins membership as well as digests, so a new migration cannot be registered
 * without touching this map. Treat the pin as a review request, not a pass:
 * re-read the SQL and confirm the digest before merging.
 *
 * The same caveat applies to `064_embed_feedback_sources`, added by this PR. Its
 * digest was recorded from the shipped SQL rather than produced by a fresh audit,
 * and it is here for the same reason: membership and ordering are pinned, so the
 * MIGRATIONS array cannot load without it. Please review that line.
 *
 * Same caveat again for `065_org_member_workspace_readonly` (org-wide member
 * read-only workspace access): a single nullable ADD COLUMN + backfill UPDATE
 * on `organizations`, following the exact shape of `055_workspace_launch_workflow_flag`.
 * Digest recorded from the shipped SQL; please review that line too.
 *
 * And again for `066_agent_org_admin_grants` (ADR 0020): creates the org-scoped
 * `agent_org_admin_grants` table plus one nullable ADD COLUMN on `agent_tool_calls`,
 * following the shape of `049_agent_identity`. The SQL was re-read for this pin:
 * additive DDL only, IF NOT EXISTS throughout, no data writes. Please review that line.
 */
const REVIEWED_SQL_SHA256: Readonly<Record<string, string>> = {
  "001_init": "f22fed1ed336c56fbfb3380e0497c45ba355efd14906f0e4c8f4c1a5279eb12e",
  "002_custom_fields": "261b31bfd4bbbaa05c5be06a5e9371b64a10d725975e70a2ba751173fa6cdb01",
  "003_fix_custom_field_tables": "3442152b672af6780400a6032fc4bbb04f940663ee4779285accdc76db73081e",
  "004_squads": "19ffcee2b5035e313cc2ae270563c0e0a0792e7998a000fc524902796449c048",
  "005_cross_links": "8b3163d3b70704e9976b1d8d654825a1f9531c7230a848f8010d4d7c3b61768e",
  "006_api_keys": "7db783507f62d45df99f688a49e44a4135c13ef215232ff9cdea24014f0e0d3c", // gitleaks:allow -- reviewed public SQL SHA256, not a credential
  "007_sort_order": "d5496ae9c21b799426461569e736882bfea9dd48e61912796dc6c009178905a9",
  "008_roadmap_experiment_link": "209936570e4d408ed285a3b1f2347bf3dfabf72195e1fec0d6a6e652a67e8fe5",
  "009_feedback_voting": "fd10a5cbfd4c86c687e37508b95d1093fb11db1370f18d0e6cf45da14b616f59",
  "010_feedback_indexes": "54a28ba14cf19bf66c07a8d6aae4ada97b468eaa71465aa44910e01167b52339",
  "011_docs": "4574ea446771a375db10305e6c813b6af874ca264b4b3f47df63b5c4e5d91a2c",
  "012_doc_metadata": "de01e0397efe5a1bad24c105058389c8c3e8415903f7134b5918bb5b296c3290",
  "013_portal_auth": "b04fff5bcc4f39d79e8c2f501e468fe1c3aa527b8b658657220914b6f225ac1b", // gitleaks:allow -- reviewed public SQL SHA256, not a credential
  "014_feedback_type": "ce125e2bb5c7039952713adeb04fd78bca3b788d34d414e5e8057481e064eba2",
  "015_roadmap_dates": "016543bef52421de347ab0b01049e8b1a3332d3dcfe001b711cd66e88347a913",
  "016_audit_fields_source_tracking": "6a47017a3531dd08ca00fb8e7ca4172dd4b985e562ea983a1926055d594f4e1c",
  "017_evidence_graph": "06c6c2bcf29297dc5407a2f3f6999ab1827fb85a0eff48c269c8d377057f57c9",
  "018_workspace_branding": "435486ee3a98831ce1065a74d9c73b7c844cd16b122e9d39d01fd15d306f3990",
  "019_scoring_models": "36c62b583c4e947a2a606f2a1797c0af98c562ed7f6e5e55c4fa532d5d72ec8b",
  "020_portal_sso": "7bc2a19d895f69b7d8237720f9a9939e432648c31c5e4c18e2c80a6f3176d385",
  "021_feedback_attachments": "7c4f8b729aebd11a57710334e0b7d9faaf05f89d125b61d6f9f69f68b1c861f1",
  "022_solution_comments": "85076367c39f31675e37f6159e2b355c844bacf38e48513cc956d67423cee3a3",
  "023_solution_comment_plan_status": "d7284ae661ba86117829e3cc54a45b9b8ddb3ecc08189d7dba7151baf69df9f6",
  "024_canvas_node_positions": "6a23af825d1cf9335de92ed11e4974b9def0fc9841ba9651eb23964467cc6c50",
  "024_launch_tiers_checklists": "17b66d6a85ba2fd828461bdf2d348df11b85899d09c29748ea2a0f7b5b18252f",
  "025_doc_gtm_positioning_brief": "a6320a7b862d6d7a5c361b1588a10b4ebc22f471bb276753b5697c5bb787c6ba",
  "026_roadmap_private_items": "c0b414730567ea551068eff112779a1c5b4faa7e8bf6e66402dcf70704a37a6e",
  "027_tasks": "b11fd0d0c1e93dfb3e1cf5e95097c4bcb44c85665feeed92aa18be8c84cf6e37",
  "028_agent_runtime_config": "e2209021519ab7bcac27662943c9a364531d5e806467b7ffb949cd1e8932ea42",
  "029_agent_conversations": "c5eaceed42f79ea99ee79d430b592c9ed95c63357884465b70f645d23a510a10",
  "030_agent_audit_log": "c99fa5544169962706449e9c2e13f91554566b7285da37041339e99ce9b99cc2",
  "031_doc_versions": "8352baff9ed76058e4903fba88f350c162ccac87f5248f80a9ed4b52912ab8bd",
  "032_doc_comments": "18f593b641254eba2b1fd397f68b2780ca501b830beb5b4173607710fc41a80e",
  "033_feedback_grid_indexes": "49615a033efce35f82b03482f3a26914bed6ff8da53f043e916b5592dd51eeef",
  "034_artifacts": "64ea0b977fcfb306c12f18c635c69e15e36e0dca4a4229146c4c0f98ee18bf27",
  "034_research_capture": "1a392f231c01552af7b09273e3947dc720c5113ca462fe05ad8daa869a55023c",
  "035_research_agent_scope": "5d109bf9a2fb90688e13399d7c3a82d00057de9a45dd9d7f9ec7f06a3959e3cd",
  "036_research_capture_hardening": "5a26bdc0a79056cf2c3e50bffa188f5073b2101be91dda043cb28fa6a7f4e588",
  "037_research_guided_ux": "8eb7aad049ad1230b34a75767829c4f865886a4b04a318534eeb6c399d85a82a",
  "038_research_blob_cleanup": "8e78c5c68af7f77982cdf297c78582bf9eaabe4d8df3ea36aa52c2f1cd36286a",
  "039_native_decision_gates": "6b3963c37005235997e41a31f2dfa0535ab400dd706191499902c03edba4b610",
  "040_release_authorization": "9db00fee6b83b010452d681b13cbb5dee560d1a586f59a1194ccf0d57680d014",
  "041_portfolio_capacity_ledger": "76c0ea3abd587f02fefc9c3c85dc119375308c1d9db54618e6dcbbf544c58265",
  "042_native_decision_gates_repair": "bb5bbb11b5328bb6f7597d4c8a8962ced34758931183b7aa3376df13bbdddaf5",
  "043_decision_evidence_refs": "3f44d0a1fed267e29ea5d181f9e157e7c1bae3dbdf86b9de4cd2863d8656c934",
  "044_now_policy_application_evidence": "a9b456ac3910857af87560fce575deb7ba838b6a6d230f26fc345986447eb2b2",
  "045_now_gate_shadow_evaluations": "12b8c5ca4f1c3351c15511e70621e8fb177097e7a95679bcd557f9d438ad137c",
  "046_shared_comments": "68bcda249d3e43dc7034c47c6f63e2af7644105d80829986840993104b14ed3c",
  "047_preview_automation": "2ce87c1346089fc97054a43768de37dadf7c64397e1092c982031e1e8f7456ca",
  "047_capability_packs": "637622567408a78427d51b4fbd1bb5abe2462199b3a90270710bf93fc430eb8e",
  "048_legacy_decision_review_repair": "4fb4dc31290dd1536082fdf3213daff5ed6383030c52a418e128535c57778e3b",
  "047_research_voice_control_plane": "b918c8990abc623a879dec25fc4d9c31902d31b12bc4eab424d8805d6fe9614a",
  "049_agent_identity": "5daabb7a1061edf7d8c11eb552afe98d7b721d1db7d8092fe076330d7f9a7ace",
  "049_research_participant_voice": "6ada9f5d922284dd2c598729cb7219b0fc18aaa51f6632c64e9bb94550e4713f",
  "050_pm_interviews": "7e838e1363500475277250eb72a16b5e116b51c3dd2a170742a1f502dda809e0",
  "051_pm_agent_handoff": "1782216a98e13cfe480c71860936a208686efd72783be4070ac1f84278875c5e",
  "050_experiment_not_pursued": "0d407b27e5cf477d257f80b8c278ba266a17dd4b66e6e4802ff1dd312182d021",
  "051_decision_task_bridge": "8e7f9e0a2ef68cec4baa85545b90a01970844afda52842a31e0fe3f8f0946538",
  "052_research_evidence_promotion": "509fa22736df7537b8361b7c9822544aff05096b281220fc8a71a1aa9ff28855",
  "053_shared_field_option_sets": "91a336907579271ad3c5528fb64646f61abcb15f0f3646dacdb16a6f1632208a",
  "054_research_study_artifact": "bdf36e038fe4c9df102d466f7c4c937cb3192428f01452d9a7dab64051cb8569",
  "054_workspace_wip_limits": "ae716b17ae7217d7ed4dd1f97cc5cdccf8cdef0b4f498a9e1d7d6079d2e04651",
  "054_webauthn_authenticators": "c564faa1d652b5bbaecd542d15a0111f745393c9c5e2283eb0e7dcee0182dacb", // gitleaks:allow -- reviewed public SQL SHA256, not a credential
  "055_workspace_launch_workflow_flag": "057618e3cbf1a452088adc7fae16144b022578fd58694f90dfeb91926288ed63",
  "055_oauth_authorization_server": "04e23b11d8094473649718a2038200c1743dfeeb7c077befb8ce78112d77af6f",
  "056_agent_scoped_oauth_binding": "e640c9d9f1280fbd7bd87ee230db79682c33d1b9e7b8d754d36b5b033ac7583a", // gitleaks:allow -- reviewed public SQL SHA256, not a credential
  "057_oauth_forced_reconsent": "200fadbc2dd8890aab94c7fed5fa1b6b36268cdbf7a03ea03934008fb11d9afe", // gitleaks:allow -- reviewed public SQL SHA256, not a credential
  "058_oauth_authorization_events": "3c9d762d52ed8e0cbe907cb84ab1ae7d38afdbcfbcdfac3b5f092eac018f3ff8",
  "059_geode_document_storage": "6d4b1d6d2ef578cfc313b0eb5e788bfdaf65401e1e740dd7c38e986871d9b628",
  "060_workspace_updates": "3479312bcae3d33fce394a47d05b16223f68fd4c62ac471dc9a4aeea1a90e41f",
  "061_product_analytics": "5ec89b960a7c08a86e8f37f25c41be2c9f418ff83c2cedb6855bede43911edea",
  "062_mcp_connectors": "7f66846956a857f8e4df816b3a99c35714176193d2619e82b51fc587c195d43d",
  "063_metrics_dashboard": "06d66304c5b88e7ef7f57a2e0d8d401e0bb5b2267281604ef4d841df21869947",
  "064_solution_scoring": "21f12a454e74c576b421be93f5fd65228126682d46ffb21eb7baf5f4d9a5456b",
  // Embedded feedback widget (RFC #298). Last, matching its MIGRATIONS position.
  "064_embed_feedback_sources": "767145991806adc79c0867428a513a14410fd8e6bd0a5023e3541bd73078643e",
  // Review option description (question/options on tracked decisions). Last, matching its MIGRATIONS position.
  "065_review_option_description": "bfd2f9f0dc95b85477bc83fc104c1d48cba82b3e20b0809d39ec17f14bad3b70",
  // Org-wide member read-only workspace access. Last, matching its MIGRATIONS position.
  "065_org_member_workspace_readonly": "23494bba1b038c15392f9f8d1d7c41be858dc33bebbd96b5f2185d2675676f5c",
  "066_agent_org_admin_grants": "083b64d82e25724c5827a34c8eea97c1a63c21be6ead6c9caeaf3eac89288371",
  // Per-question answers on decision records (multi-question tracked decisions). Last, matching its MIGRATIONS position.
  "067_decision_answers": "d79f88798ff1764d42fd8e0a08dc65510fb39bef6f8d9bdf32aec1abe13ce14f",
  // Card sort rounds and proposals (two additive CREATE TABLEs, three ASYNC indexes;
  // no ALTER, no backfill). Last, matching its MIGRATIONS position. The SQL was audited
  // by a read-only reviewer other than its author on 2026-09-30 (DSQL compatibility,
  // schema parity, digest match) with no blocking findings, and applied to production
  // the same day.
  "067_card_sort_rounds": "dcc4a678a63bd6d8dd46f33338f06ccb4acd4fc54a932417f3656ab5a8689285",
  // Proposed new entries for card sort rounds (one additive CREATE TABLE, one ASYNC
  // index; no ALTER, no backfill). Same 2026-09-30 audit and production apply as 067.
  "068_card_sort_new_entries": "133d41beb53cbab557ab9075df6bdc4a9bc625c3f46b93dc7979cbba2d75d6e7",
  // Following and in-app notifications (ADR, slice 1): two new tables and five async indexes,
  // IF NOT EXISTS throughout, no data writes. Digest recorded from the shipped SQL; please review it.
  "068_follows_notifications": "0ba97ca0929c09a07c15a82404d5e41fac407fca6f4171aebda50c76e60f533c",
  // Direct workspace_id on solutions and objectives (ADR Phase 0). The pinned SQL is DDL only;
  // the batched backfill and its postconditions run in the runner hook, which is pinned
  // separately in REVIEWED_MIGRATION_CODE_SHA256.
  "068_workspace_id_on_solution_objective": "efc74d966e413e3cd5ad211f41ac96bbc6bcb6fa5cd230c9ac3e6a050ffbe9e1",
  // DDL-free residual backfill: the SQL file is comments only, the work is the pinned hook below.
  "069_workspace_id_residual_backfill": "9edcc2e6020df3065bde0bf0e2fd836f710adceef6f5ba0a018347ff8bdba74d",
  // objectives.cycle_id DROP NOT NULL (ADR Phase 1): one DDL statement, no data writes.
  // Digest recorded from the shipped SQL; please review that line.
  "070_objective_optional_cycle": "4a6c14548f4cd58efe6509ad21976ac7728b364a619e644c208492fd12e56dfe",
  // Typed link tables (ADR Phase 2, PR-1). DDL only here; the precondition, backfill with orphan
  // quarantine and integrity postconditions are pinned in REVIEWED_MIGRATION_CODE_SHA256.
  "071_typed_link_tables": "ed2bbdf524c02436eceba30b20b73a32111ddec3a4dbf9011f389984be189606",
  // DDL-free residual pass of the typed link backfill (ADR Phase 2, PR-2). Comments only; the work is the pinned hook below.
  "072_typed_links_residual_backfill": "7aed4ba070ff8e99b5d2207d76bcad9ee0cdb14d56ca2f343c44c340551a27a0",
  // Workspace thinking model (two nullable ADD COLUMNs on workspaces; no index, no
  // backfill, no hook). Last, matching its MIGRATIONS position. Migration only: no code
  // reads the columns yet.
  "073_workspace_thinking_model": "8c412a4c999568bc8ea2e802a3214ae5710f0721506d36eb3636afdd8574b7c6",
  // Portal Home widget layout: one new table plus one unique ASYNC index, IF NOT EXISTS throughout,
  // no data writes. Digest recorded from the shipped SQL; please review it. The postcondition hook
  // (lib/migrations/portal-home-layout.ts) is pinned in REVIEWED_MIGRATION_CODE_SHA256 below.
  "074_portal_home_layout": "a55135642d04825fc221b2ae1992972bdd118d8cbf8dc4289db75b1af5e80b3b",
  // Roadmap item provenance: two nullable ADD COLUMNs on roadmap_items (auto_created, schedule_edited_at); no
  // index, no backfill, no data writes. The postcondition hook (lib/migrations/roadmap-item-provenance.ts) is
  // pinned in REVIEWED_MIGRATION_CODE_SHA256 below. Digest recorded from the shipped SQL; please review it.
  "075_roadmap_item_provenance": "2d4d390790ff8cb20c7918e0b56b2a37ccbc99eddc5216622668ba50602ed0e6",
  // External / manual research studies: five nullable ADD COLUMNs (research_studies and
  // research_sessions), no index, no backfill, no hook. Digest recorded from the shipped SQL; please review it.
  "076_research_external_studies": "01cc40f387b9171fc6761f598db0ce20e0dae1df9ca58f9755bdbe481bd97cb0",
  // Artifact screenshots: seven nullable ADD COLUMN IF NOT EXISTS statements on artifact_revisions, no DEFAULT, no
  // index, no backfill. The postcondition hook (lib/migrations/artifact-screenshots.ts) is pinned in
  // REVIEWED_MIGRATION_CODE_SHA256 below. Digest recorded from the shipped SQL; please review it.
  "077_artifact_screenshots": "cf897fc83af5b5f42ebb23923717060e45e1c5757f833b36d588d7d38eb98067",
  // Slide-deck Artifacts (nullable artifacts.kind + comment_element_anchors.slide_index;
  // no index, no backfill, no hook). Last, matching its MIGRATIONS position.
  "078_artifact_slide_decks": "aa214ce3c2fcc1ce8055e0e9417bda69189aff99794d3bb3b2c14d0a562b3db9",
  // Saved roadmap views: one new table plus one non-unique async index, no backfill.
  // Digest recorded from the shipped SQL; please review it.
  "079_roadmap_views": "0575ee815ac4c66181d213a7b6f495c77bb62a05271b4fb25d3c92f98df64d5b",
  // Durable background agent runs: two additive CREATE TABLEs (agent_runs, agent_run_events)
  // and six ASYNC indexes, two of them unique (worker-token lookup, (run_id, seq) idempotency).
  // No ALTER, no backfill, no foreign keys. Digest recorded from the shipped SQL; please review it.
  "069_background_agent_runs": "256c8f3f53066f7ded9c896ce36f0ccb8674729d2debdfea83ebe665367f3301",
  // Agent SDK session pointer: one new table keyed by conversation_id, no index, no backfill.
  // Digest recorded from the shipped SQL; please review it.
  "080_agent_sessions": "f82aa43816ea5e1f5d393c2e244d4e2b0e41f3ce21e42494c99a587ce78f4475",
  // Audit + per-turn budget for web_search: one new table keyed by (credential_id, seq), no index, no backfill.
  // Digest recorded from the shipped SQL; please review it.
  "081_agent_web_searches": "c2e0c3445770c5fb5adf24c4f043af46fa13472895023b4206993800715c3218",
  // Multi-user agent conversations: one new table, a unique and a non-unique async index, and
  // a nullable agent_messages.author_user_id. No backfill. Digest recorded from the shipped SQL; please review it.
  "082_agent_conversation_participants": "0d72de736539ef65fd48f9111b9b3b9f99a7213d08bc123848335319cc67656b",
  // v0 chat Artifacts: two nullable ADD COLUMNs (artifacts.v0_chat_id, artifact_revisions.v0_version_id),
  // IF NOT EXISTS, no DEFAULT, no backfill, no index. Digest recorded from the shipped SQL; please review it.
  "090_v0_chat_artifacts": "1a2098fa1c19b8257200cf0b00c6d7b9da763d9a13afbf7b1486b95ed3c297e3",
  // Generic entity_links table (ADR phase 1): one new empty table, a unique pair index and two non-unique
  // async indexes. No backfill, no readers or writers. Digest recorded from the shipped SQL; please review it.
  "091_entity_links": "35ea5cfb70d4eb7df705c59441638946f209893fca1cfa0b33a17db6fad68b61",
  // Human-readable work item IDs, schema half: nullable ADD COLUMNs (seq_prefix, seq_number on 14 tables; workspace_id on
  // key_results and assumptions), the workspace_sequences counter table and one async index per table. No backfill (093).
  // Digest recorded from the shipped SQL; please review it.
  "092_work_item_ids": "fc3cdc691a69a668c81ff8afc35fab4558171d25a7ebc4814a4154485a448d8a",
  // Work item IDs data half: no DDL, the work is the hook (lib/migrations/work-item-ids-backfill.ts). 094 is its explicit-only residual pass.
  "093_work_item_ids_backfill": "abe86fa984f96be2b172e32910156c6f24c0087a4bda6798eafbdeb0faa5879d",
  "094_work_item_ids_residual_backfill": "69479580a318817b5c806ce70fbad399dcec1fa2ea8d93e7e02456ec3219d932",
  // entity_links data half for Opportunity <-> Objective and the Opportunity -> Key Result pointer (ADR phase 5): no DDL, EXPLICIT-ONLY, the
  // work is the hook (lib/migrations/entity-links-opportunity-backfill.ts).
  "095_entity_links_backfill_opportunity": "ea4edb5e798b215e9796b504090d185c0fe4d172531aed495653a15d0ef07350",
  // entity_links data half for ArtifactLink (Artifact -> Solution and Artifact -> Decision; ADR phase 6): no DDL, EXPLICIT-ONLY, the work is the
  // hook (lib/migrations/entity-links-artifact-backfill.ts).
  "096_entity_links_backfill_artifact": "8b79a111405e48d39cb6d8afc65ffea3ec7d0612b2a7e140f76d2fa00b02edad",
  // entity_links data half for task links (ADR phase 7): no DDL, EXPLICIT-ONLY, the work is the hook (lib/migrations/entity-links-task-backfill.ts).
  "097_entity_links_backfill_task": "ac22c83a1b21508ca49189ffbf1cda1a8c64e426c7bcb808538e0a3a85e6ecbf",
  // Cloud agents PR1: six nullable agents columns and one async owner_workspace_id index. No backfill.
  "098_agent_kind_and_workspace_owner": "239b13f323e305a41820e7e8c12cc6af06a723b9355cb1fb00aeaa6393cf0fe0",
  // Cloud agents PR1: owner_user_id DROP NOT NULL (as 070), split from 098 so a DSQL refusal cannot block 098's receipt.
  "099_agent_owner_user_nullable": "9587f0d2c28ca41c92a4217c068966639aac72f722cca8943180751940ab231d",
  // entity_links data half for Solution <-> Key Result (ADR phase 4): no DDL, EXPLICIT-ONLY, the work is the hook
  // (lib/migrations/entity-links-solution-key-result-backfill.ts). Shares the numeric prefix 098 with the agent migration; the name is unique.
  "098_entity_links_backfill_solution_key_result": "795934c658367a187f400eec3068e1e946d13ecf37b71daf758fb1c87ba4697f", // gitleaks:allow -- reviewed public SHA256, not a credential
  // Generic saved views step 2: nullable surface column + async index; the backfill and postcondition are the hook in lib/migrations/saved-views-surface.ts (pinned below). Digest recorded from the shipped SQL; please review it.
  "100_saved_views_surface": "7bc32104f7e6be93aa09b8b9b14431773eda273f8b8f17dfa6cdd347b8e64fb3",
  // Cloud agents phase 2: nullable agent_id and invoked_by_user_id on agent_runs plus two async indexes. No backfill.
  "100_agent_runs_agent_attribution": "a83ebc36920078d9d6c54eae6fd7338c41e1bcd2a0b36d6c3d77de24a35b5545",
  // Cloud agents phase 3: workspace_default_agents and user_default_agents tables, each with one unique async index. No backfill.
  "101_agent_default_selection": "23b59fe17c4914070c5562b7ebff24332e92266c6deddadbad369beee9bddf06",
  // Cloud agents phase 4: nullable max_concurrent_runs and max_runs_per_day on agents. No index, no backfill.
  "102_agent_run_caps": "7eed74c5027f19acdb1aa1fea30d99afa1915842ccfca5ec9d8f22619db6b8a2",
  // Cloud agents phase 3: no DDL, EXPLICIT-ONLY and TARGETED; the work is the hook (lib/migrations/shared-compass-agent-bootstrap.ts).
  "103_shared_compass_agent_bootstrap": "5eaf5543ac6be12db4b69a3d2250d095e48f361b33e683f1752c0ca7527f0929",
  // Two ASYNC created_at indexes (agent_run_events, agent_messages) for the agent-data retention job. Additive and optional: no table change,
  // no backfill, one DDL statement per transaction. The 104 postcondition proves both indexes exist and are valid.
  "104_agent_retention_indexes": "2c6da24d861aa569f3ea44aca15f2ac98718ec13c3985a3a8997a1e7a65a1813",
  // Per-workspace agent GitHub repo allowlist: one nullable TEXT column on workspaces (JSON array of "owner/name"). No index, no backfill.
  // Digest recorded from the shipped SQL, not a fresh audit: please review this line.
  "105_workspace_agent_github_repos": "ed1b4077170a09220767762c3756c763bd6db1031896dd7f6e44da07b17bdd80",
  // Residual entity_links pass for Opportunity (095 is the first pass): no DDL, EXPLICIT-ONLY, the work is the 095 hook.
  "106_entity_links_residual_opportunity": "f9f553644f14b68a81c3ebb2df46f1b8348eb7db3a45adbdf1c3f8d90857c71c",
  // Workspace modules (docs/adr-workspace-modules.md): one table plus one unique ASYNC index, IF NOT EXISTS, no foreign key. The hook carries
  // workspaces.launch_workflow_enabled into launch_workflow rows (insert-if-missing) and is pinned in REVIEWED_MIGRATION_CODE_SHA256.
  "107_workspace_modules": "0b29bd1bb85b4691225fece68f3f176692a990388490a53eee6a9a62012258a4",
  // No DDL, EXPLICIT-ONLY; the work is the hook (lib/migrations/workspace-modules.ts): enables modules from the legacy env flags that are exactly "1".
  "108_workspace_modules_legacy_flag_backfill": "7feab31f2a3d7456db6d3439b631621cb3dace106b1885efc8894346d42cce8d",
  // Per-user "reviewed" flag for the agent board: one new table plus two ASYNC indexes (unique (conversation, user), non-unique (user, workspace)).
  // Additive: no existing table touched, no backfill, one DDL statement per transaction. The 109 postcondition proves the columns and both indexes.
  // Digest recorded from the shipped SQL, not a fresh audit: please review this line.
  "109_agent_conversation_reviews": "bde4475d8cd9ce2284029356db322a96967573dee058a963f76a147ce94595a9",
  // Workspace BYOK Anthropic API key: two nullable TEXT columns on workspaces (ciphertext, last four). No index, no backfill, no FK.
  // Digest recorded from the shipped SQL, not a fresh audit: please review this line.
  "110_workspace_anthropic_api_key": "10eeaf45578415a34a20c7616318231957a2ac76e8c7f438d75796ef751499be", // gitleaks:allow -- reviewed public SHA256, not a credential
  // Agent UI control: two new tables plus ASYNC indexes, additive only (IF NOT EXISTS, no data writes, no FKs). Digest recorded from the shipped SQL; please review this line.
  "110_agent_ui_control": "77d6623c31b682918b954421e3957b8b3c8eef6c1bc665a60d8e5817d6e77587",
  // Developer sandbox class: two nullable ADD COLUMNs (agents, workspaces) plus the agent_runtime_snapshots table and one unique ASYNC index. Additive, no backfill.
  "110_agent_sandbox_class": "3756f4a2853f5b8a9d09322c94b24bfd220ea7def3d4809afecd385196a03f1e",
  // External artifact share: four new tables plus their ASYNC indexes (no foreign keys, IF NOT EXISTS, one DDL per statement). Additive: nothing
  // touches `artifacts`. The 110 postcondition proves the columns and that every index is valid and ready.
  "110_artifact_external_share": "f68abc7262d4152869d68a11b41451384caa4ab0f8377d0759daec98782e3cd7",
  // Per-agent git author: two nullable ADD COLUMNs on agents. Additive, no backfill, no index, no postcondition hook.
  // Digest recorded from the shipped SQL, not a fresh audit: please review this line.
  "111_agent_git_author": "933a63e17f38f7439fce166e524609d1982ee81fd4f83574197cb13e0fe784fe",
  // Agent conversation archive: one nullable ADD COLUMN (agent_conversations.archived_at), no default, no backfill, no index, no FK. Additive.
  // Digest recorded from the shipped SQL after reading it (single ALTER TABLE ... ADD COLUMN IF NOT EXISTS).
  "112_agent_conversation_archive": "5b9d029dd2de58f7e91adc163491fd2d56616de655ebeecaaae0ddc5b27eeba7",
  // Agent conversation links (RM-19): no executable SQL (comments only). The work is the TypeScript hook pinned in REVIEWED_MIGRATION_CODE_SHA256.
  "113_entity_links_backfill_conversation": "76e164fc94afd8ac2a69e0be16121c0955b22ec0c2955ab89f6873d088daab66",
  // Doc publishing: two nullable ADD COLUMNs on docs (published_at, published_by_id), no default, no backfill, no index, no FK. Additive; NULL = private.
  // The 113 postcondition (both columns exist, typed, nullable) is pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "113_doc_publishing": "a4b32cc07df478c2f228264697b039dbc42140e83519417180b7f43c81da5d0d",
  // Portal home template: two nullable VARCHAR(20) ADD COLUMNs on portal_home_layouts (draft_template, published_template); NULL = editorial. No default, backfill, index or FK.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "114_portal_home_template": "009701f53d716a8eb9ae81d0e208631a592c4b2b643ebf8811d75be566698421",
  // Task link move: no executable SQL (comments only). The work is the TypeScript hook pinned in REVIEWED_MIGRATION_CODE_SHA256.
  "115_entity_links_task_link_move": "48f1b5362241d301cb0cef3065862f778acf89a1f540900e2ba8b2f4198d427b",
  // Legacy link drop: no executable SQL (comments only). The DDL and the preflight are the TypeScript hook pinned in REVIEWED_MIGRATION_CODE_SHA256.
  "116_entity_links_drop_legacy_tables": "faa6e1761453ebef09e53fb111e7a05f894500142d1059af8c2b4fd84857854e",
  // Docs library kind: one nullable VARCHAR(30) ADD COLUMN on docs (kind); NULL = no type. No default, backfill, index, FK or enum. Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256.
  // Digest recorded from the shipped SQL after reading it.
  "117_doc_kind": "b38d87998e1e318942d22e15ca6a67b24b0a42a90da6da23528ef02737624f4d",
  // Docs library kind backfill: no executable SQL (comments only), EXPLICIT-ONLY. The work is the TypeScript hook and classifier pinned in REVIEWED_MIGRATION_CODE_SHA256.
  "118_doc_kind_backfill": "cf98889cac84ca6e077b36ae237146dc4b1e77f3b85d00a96e6599b90d15926b",
  // Rich agent board cards: five nullable ADD COLUMN IF NOT EXISTS statements across agent_conversations and agent_runs; no default, backfill, index or FK.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "119_agent_board_rich_cards": "19cfe2458c83ee662c87834c6a64d31e22a5e7172f73ddaef4f7339fabb53285",
  // Durable child-agent runs: one additive CREATE TABLE IF NOT EXISTS (agent_child_runs) plus three ASYNC indexes; no existing table altered, no backfill, no FK.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "120_agent_child_runs": "48b46872dca4695083f6eb7ea3c0c17886ac78a8da4a0484ec0bbbf6c55eaf27",
  // Interactive agent run controls: two additive CREATE TABLE IF NOT EXISTS (agent_inbox_items, agent_scheduled_wakeups) plus six ASYNC indexes; no existing table altered, no backfill, no FK.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "121_agent_interactive_controls": "535b29c20a5c1ea489b8d6757fbe0beae1bdc06751a31940bc9d60cc65b43d52",
  // Personal Workspace/Squad orchestrator configuration & conversation supervision: two additive CREATE TABLE IF NOT EXISTS (agent_orchestrators, agent_conversation_supervision) plus five ASYNC indexes; no existing table altered, no backfill, no FK.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "122_agent_orchestrator_supervision": "363fc87c38ba6222071967aa801e0e8a18992f5f5f9d1ac25f02988848d406be",
  // Durable two-stage wakeup state machine for an AgentOrchestrator: one additive CREATE TABLE IF NOT EXISTS (agent_orchestrator_wakeups) plus four ASYNC indexes; no existing table altered, no backfill, no FK.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "123_agent_orchestrator_wakeups": "f12e35032531b7866494511ceb935d2db17f6d715de85a335be7eaca71cc3170",
  // Audit + per-turn budget for web_fetch: one additive CREATE TABLE IF NOT EXISTS (agent_web_fetches) keyed by (credential_id, seq); no index, no ALTER, no backfill, no FK.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "124_agent_web_fetches": "21b066340191c00b6953436ff6f77b6fa6b7faa9bf07146eb4f3b3d068470cf4",
  // Binds portal sessions to their issuing workspace (GHSA-8734-6xx5-cwf6): two additive nullable `ADD COLUMN IF NOT EXISTS workspace_id UUID` (portal_sessions, portal_verification_tokens); no default, index, FK, backfill or delete.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "125_portal_session_workspace": "07af994b06775fc37afa98e6c1be6bef7d1d2d42d8cd511ad85b5a21a21b2e5e",
  // Custom field inheritance rules (TASK-101): one new table (custom_field_inheritance_rules) plus three ASYNC indexes, two unique; IF NOT EXISTS, no data writes, no FK.
  // The 113 postcondition (columns, nullability, index validity/readiness) is pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "113_custom_field_inheritance_rules": "7d92b8fae877505e117ea311c88dd56b3e08025ce38915b6a8617118c7fdb373",
  // Unified Conversations model (OPP-67 / SOL-117): twelve nullable ADD COLUMN IF NOT EXISTS statements across agent_conversations and agent_messages; no default, backfill, index or FK.
  // Postcondition pinned in REVIEWED_MIGRATION_CODE_SHA256. Digest recorded from the shipped SQL after reading it.
  "125_unified_conversations": "dc6968e7f3573b5bc5aa9982f59c2f147643c807764c7c2ad768b21182333faf",
  // External links (ADR-0028): one additive CREATE TABLE IF NOT EXISTS (external_links) plus two ASYNC indexes (one unique); no existing table altered, no backfill, no FK.
  // Fresh-install revision uses bounded SHA-256 hex index keys. Existing receipts require a separate reviewed recovery path.
  "126_external_links": "537bceb830cab509929d7258864e7c3af544fe6c3cea19d02379d5a3524a8fa0",
  "126_doc_version_numbers": "e1082457e986ef1968b13f7460aec087f595fc3e7dfd35f38610d1902f1da58b",
  "127_decision_votes": "acb304bf3fcb4288c2fa0d3298cc04e51bef8958108176b7f3930649d83f0691",
  "128_task_start_date": "e357da11f90dbf6030030ee0ba16df9153e2ef2e85bbb5c53ef7db666e5ce66e",
  "129_agent_message_run_id": "f82b208a7648bac31ef3917a3080efeb350730cd485bb347b64f615007a4c9bd",
  "130_agent_sandbox_operations": "a19322f4022bfe3e0595788943adb4bb04320b3ea568a6dea5b09180d33c97d4",
  "131_workspace_import_recovery": "d440137382b5ac3de292aa7af321f9e1627aecd4082959ded66afeda4271ce25",
  "132_agent_run_channels": "663b9769f13ab0efef1b95f991281e5099892b5d42f7c1eb2f790af6d44880ea",
  // Per-agent execution harness: one nullable VARCHAR(30) ADD COLUMN on agents. Additive, DSQL-safe, no backfill, no index.
  "133_agent_harness": "da0ff3131be94400ce592c1a62a2077f1670990b2b794e29b526537713ff66c9",
  // Per-user idle-thread recap view and dismissal watermarks: three nullable ADD COLUMNs on agent_conversation_reviews. Additive, DSQL-safe, no backfill, no index.
  "134_agent_thread_recap": "3588c0713df866d8bf4d66ff14a9866c1ef6b295629a07ed746f0bb9217f404c",
};

/**
 * Migrations whose data half lives in TypeScript run by the runner (a backfill
 * hook plus its postconditions). The SQL pin above cannot see that code, so the
 * hook file is pinned here too: changing it requires the same explicit review.
 */
export const REVIEWED_MIGRATION_CODE_SHA256: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "068_workspace_id_on_solution_objective": {
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  "069_workspace_id_residual_backfill": {
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 070 postcondition (objectives.cycle_id must really be nullable before the receipt).
  "070_objective_optional_cycle": {
    "lib/migrations/objective-optional-cycle.ts": "a81fe680f7a4e1510df7fda78997760d9c1bcf4168eeb4691feff5a49e7f30dc",
  },
  // 071 pins only its own hook: it carries a private copy of withOccRetry rather than importing the 068 hook.
  // 071 and 072 run the very same hook file, so they carry the same digest: editing it re-reviews both.
  "071_typed_link_tables": {
    "lib/migrations/typed-link-tables.ts": "e5c230a29b094608fa3a2d0a5cc94f2b1e31c65307f1cb93e7d6a7afc41160df",
  },
  "072_typed_links_residual_backfill": {
    "lib/migrations/typed-link-tables.ts": "e5c230a29b094608fa3a2d0a5cc94f2b1e31c65307f1cb93e7d6a7afc41160df",
  },
  // The 074 postcondition (table shape plus a valid, ready, unique workspace index before the receipt).
  "074_portal_home_layout": {
    "lib/migrations/portal-home-layout.ts": "4ad0279c979c9e90971958e475e521c5eda0ef043c6bd1fb1461b9482f94700d",
  },
  // The 075 postcondition (both roadmap_items columns present, typed and nullable before the receipt).
  "075_roadmap_item_provenance": {
    "lib/migrations/roadmap-item-provenance.ts": "6f99f4829eccd6864d7dd476a01299bb3027246f4d6e6d2fdbd255980b88f4f5",
  },
  // The 077 postcondition (all seven artifact_revisions thumbnail columns present, typed and nullable before the receipt).
  "077_artifact_screenshots": {
    "lib/migrations/artifact-screenshots.ts": "0ad4f77ef18ee68fcef5422d2d43040b2ec0ee2ac0c6107c90ac7bff53e05c78",
  },
  // The 079 postcondition (table shape plus a valid, ready, non-unique org/workspace index before the receipt).
  "079_roadmap_views": {
    "lib/migrations/roadmap-views.ts": "6afd1be2429b929b643e3ab50de8b5fd9b94fe350a4e49f76987e1b80fa9e5eb",
  },
  // The 082 postcondition (column shape plus a primary key on conversation_id alone before the receipt).
  "080_agent_sessions": {
    "lib/migrations/agent-sessions.ts": "8d4fdc83ab62c345ca0fe00be983904c14495def605ed2e7fc42f4bdcfa6d404",
  },
  // The 081 postcondition (column shape plus the composite (credential_id, seq) primary key before the receipt).
  "081_agent_web_searches": {
    "lib/migrations/agent-web-searches.ts": "0df81423dd87944c656f88e01ca6b4598f9e6c6fce02974e72819ec3102698c2",
  },
  // The 082 postcondition (participants table shape, nullable author column, both indexes valid and ready before the receipt).
  "082_agent_conversation_participants": {
    "lib/migrations/agent-conversation-participants.ts": "f7192dade000eae4d957d91711021dda072b0bae7718ec1f29aa1daeae83dbfe",
  },
  // The 091 postcondition (entity_links table shape and all three indexes valid and ready before the receipt).
  "091_entity_links": {
    "lib/migrations/entity-links.ts": "bcf8ffa729fb67b56792f709223c53c630a55a383262d8d3bc27d6e925169c76",
  },
  // The 092 postcondition (columns on 14 tables, the counter table and every unique index valid and ready before the receipt).
  "092_work_item_ids": {
    "lib/migrations/work-item-ids.ts": "b18c0f7f38436fd8a37caf5e15626bcda5f288e0d3cce4ad59d1e490c64a4f47",
  },
  "094_work_item_ids_residual_backfill": {
    "lib/migrations/work-item-ids-backfill.ts": "bfb0533167f1c9fac0d0ab72da59adb559eccb1c6ac169f83091a69642a46c5a",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  "093_work_item_ids_backfill": {
    "lib/migrations/work-item-ids-backfill.ts": "bfb0533167f1c9fac0d0ab72da59adb559eccb1c6ac169f83091a69642a46c5a",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 095 backfill hook and the OCC retry it imports; editing either re-reviews the migration.
  "095_entity_links_backfill_opportunity": {
    "lib/migrations/entity-links-opportunity-backfill.ts": "81b1f10701393117185dbb76f052ff7dd8aa57fdbb4f678747373fd0298fdc41",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 106 residual pass runs the same hook as 095.
  "106_entity_links_residual_opportunity": {
    "lib/migrations/entity-links-opportunity-backfill.ts": "81b1f10701393117185dbb76f052ff7dd8aa57fdbb4f678747373fd0298fdc41",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 096 backfill hook and the OCC retry it imports; editing either re-reviews the migration.
  "096_entity_links_backfill_artifact": {
    "lib/migrations/entity-links-artifact-backfill.ts": "2e7e71c55577617408b590e5c6565ec0efdf191894d672ff77447f4ff6794343",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 097 backfill hook and the OCC retry it imports; editing either re-reviews the migration.
  "097_entity_links_backfill_task": {
    "lib/migrations/entity-links-task-backfill.ts": "90ee98823171cf7e1ac43aed2427ab6733a26d1b863ed7fa763ee8f6cd932d54",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 113 backfill hook and the OCC retry it imports; editing either re-reviews the migration.
  "113_entity_links_backfill_conversation": {
    "lib/migrations/entity-links-conversation-backfill.ts": "9b887fc619b3a615eac2905e4ec343f3e75512215915588b0ddd975daf1e56a7",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 098 and 099 postconditions (098: six nullable columns, owner_workspace_id index valid and ready; 099: owner_user_id really nullable).
  "098_agent_kind_and_workspace_owner": {
    "lib/migrations/agent-kind-and-workspace-owner.ts": "c91e3e799fe030d2f11066e8cac55da25844ffcd03c27686d3b7dab66dd4d7e8",
  },
  "099_agent_owner_user_nullable": {
    "lib/migrations/agent-kind-and-workspace-owner.ts": "c91e3e799fe030d2f11066e8cac55da25844ffcd03c27686d3b7dab66dd4d7e8",
  },
  // The 098 solution-key-result backfill hook and the OCC retry it imports; editing either re-reviews the migration.
  "098_entity_links_backfill_solution_key_result": {
    "lib/migrations/entity-links-solution-key-result-backfill.ts": "e61171d6fd196cacbb79708691aef6610a3adf6340c189a516738db498a7665d", // gitleaks:allow -- reviewed public SHA256, not a credential
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 100 backfill + postcondition hook and the OCC retry it imports; editing either re-reviews the migration.
  "100_saved_views_surface": {
    "lib/migrations/saved-views-surface.ts": "05fff4ffc6e1c19769dc4b6b56451ffb263a6dc31c39928cf62183ed6e1fadf2",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 100 postcondition (agent_id and invoked_by_user_id nullable uuid; both indexes valid and ready).
  "100_agent_runs_agent_attribution": {
    "lib/migrations/agent-run-attribution.ts": "c0967e0232aca1524e54a91098a1be886b6d2869f2fca171535bf28094cd7fd5",
  },
  // The 101 postcondition (both tables' columns; both unique indexes valid and ready).
  "101_agent_default_selection": {
    "lib/migrations/agent-default-selection.ts": "344d4dadc297d98f6a65afafdf0a96c2c43f3205976ff7f92e7b6bab7213ae3a",
  },
  // The 102 postcondition (both cap columns are nullable integers).
  "102_agent_run_caps": {
    "lib/migrations/agent-run-caps.ts": "b3f416406fcddcd94b82b48a8aba4a111d1e7f7458b86cefb85cf7ae3624fdf9",
  },
  // The 103 hook and the refusal type it imports; editing either re-reviews the migration.
  "103_shared_compass_agent_bootstrap": {
    "lib/migrations/shared-compass-agent-bootstrap.ts": "1d729847d0855d68748684c8c4339dbfbd52b533098c2bb43b883594b292247e",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 104 postcondition (both created_at indexes exist and are valid); editing it re-reviews the migration.
  "104_agent_retention_indexes": {
    "lib/migrations/agent-retention-indexes.ts": "02b0e57b758b7c42122e199580f4ce1f9bb4e40a77841590595ca16f056faa2f",
  },
  // The 107 hook (launch carry-over + postcondition) and the refusal type it imports; editing either re-reviews the migration.
  "107_workspace_modules": {
    "lib/migrations/workspace-modules.ts": "10dbe1f96ce6cf5813a942569095b672355d50b2436a5b4fcac4373ed418a4d1",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 108 hook (legacy env flag backfill + postcondition); same file as 107's hook.
  // The 109 postcondition (columns, plus both indexes valid, ready, and the right shape); editing it re-reviews the migration.
  // The 110 postcondition (columns on all three tables, plus the unique index valid, ready, and the right shape); editing it re-reviews the migration.
  "110_agent_sandbox_class": {
    "lib/migrations/agent-sandbox-class.ts": "b13ec90b93946d87cd60772420b47d5a52b067fa6f85e859ccd262525a91d3f1",
  },
  "109_agent_conversation_reviews": {
    "lib/migrations/agent-conversation-reviews.ts": "970ff2d900951977feefd21dc9592b49b5d59dc0819c9b2e66e0e911718503ed",
  },
  // The 110 postcondition (columns, plus every index valid and ready); editing it re-reviews the migration.
  "110_artifact_external_share": {
    "lib/migrations/artifact-external-share.ts": "b8b882fe110ef9d7b3e633d4910df18a577642fd8d5bf81cf95c5199facb36f8",
  },
  "108_workspace_modules_legacy_flag_backfill": {
    "lib/migrations/workspace-modules.ts": "10dbe1f96ce6cf5813a942569095b672355d50b2436a5b4fcac4373ed418a4d1",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 113 postcondition (docs.published_at / published_by_id exist, typed, nullable); editing it re-reviews the migration.
  "113_doc_publishing": {
    "lib/migrations/doc-publishing.ts": "10fafd1a573ddd2bfb97371eed663e8db7f9bec4899299d91d677d7a6b6ddb32",
  },
  // The 114 postcondition (portal_home_layouts.draft_template / published_template exist, varchar, nullable); editing it re-reviews the migration.
  "114_portal_home_template": {
    "lib/migrations/portal-home-template.ts": "c0e5cd9b2c05e8da4dad6d79162458799ee2c7beeeaa0569cccfc31d988edaf0",
  },
  // The 115 hook (task link move) and the OCC retry it imports; editing either re-reviews the migration.
  "115_entity_links_task_link_move": {
    "lib/migrations/entity-links-task-link-move.ts": "a0151baf165cd82d228de052b05a2337c5bd437df0b3a824b87e0b7133c4cd2f",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 116 hook (preflight + drop), the legacy-relation catalog it shares with the older hooks, and the parity query its preflight runs; editing any re-reviews the migration.
  "116_entity_links_drop_legacy_tables": {
    "lib/migrations/entity-links-legacy-drop.ts": "af35c04bd7c46f836f8839d6cb079ca08a891428ee6c06d36e6179faf12c6933",
    "lib/migrations/legacy-link-relations.ts": "60ffe4aed01d764fb5fe7eca8b6e45822684ce16fa63ffdb715c3f4fff9ececa",
    "lib/migrations/entity-links-read-parity.ts": "94f366faa71f247aba57d16d7be127ddf864791d52b8a3247425cf3bb589aca0",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 117 postcondition (docs.kind exists, varchar, nullable); editing it re-reviews the migration.
  "117_doc_kind": {
    "lib/migrations/doc-kind.ts": "479ad7e54f8b9061dc4c4b67065b77286c3f44dde765520441363cef196295bb",
  },
  // The 118 hook, the pure classifier it applies, the kind vocabulary it writes, and the OCC retry it imports; editing any re-reviews the migration.
  "118_doc_kind_backfill": {
    "lib/migrations/doc-kind-backfill.ts": "2edb5b282ea735694f8e95cdfad5831a26dffaa811c74f086a73c9970ac1cfa2",
    "lib/doc-kind-backfill.ts": "c2d4a339c39d3a123bec472d508c940c4ae95c6d3ef710de569dbdc5bdbd0225",
    "lib/doc-kinds.ts": "7bcf6c377962ca7769c941049712015c6401ac8a4835e63c5b57b9b13c97ee71",
    "lib/migrations/doc-kind.ts": "479ad7e54f8b9061dc4c4b67065b77286c3f44dde765520441363cef196295bb",
    "lib/migrations/workspace-id-on-solution-objective.ts": "43295c27b84b319d6cfcada757c7dab6c598c930e237aa642c8d05fa94a3f8c7",
  },
  // The 119 postcondition (five nullable columns across agent_conversations and agent_runs exist and carry expected types); editing it re-reviews the migration.
  "119_agent_board_rich_cards": {
    "lib/migrations/agent-board-rich-cards.ts": "e75d5fb573400513a13cdc1df8269da1060dc5646be60bd76bb894eec098db93",
  },
  // The 120 postcondition (all agent_child_runs columns + types + nullability, plus all three indexes valid, ready, and unpredicated); editing it re-reviews the migration.
  "120_agent_child_runs": {
    "lib/migrations/agent-child-runs.ts": "811cb7bb53b604cc3183b7bc0dfebd9f6ff800dc06a793909dddaaa2f190f581",
  },
  // The 121 postcondition (all columns + types + nullability on agent_inbox_items and agent_scheduled_wakeups, plus all six indexes valid, ready, and unpredicated); editing it re-reviews the migration.
  "121_agent_interactive_controls": {
    "lib/migrations/agent-interactive-controls.ts": "cf3e136b495f2e203d7969181fe3cdf39f0217611253df0477c198366e3dccb0",
  },
  // The 122 postcondition (all columns + types + nullability on agent_orchestrators and agent_conversation_supervision, plus all five indexes valid, ready, and unpredicated); editing it re-reviews the migration.
  "122_agent_orchestrator_supervision": {
    "lib/migrations/agent-orchestrator-supervision.ts": "0cc90fcb63e8eddaa357db82c9dc23741eae379d20261320c9f2ae4b38065ea5",
  },
  // The 123 postcondition (all columns + types + nullability on agent_orchestrator_wakeups, plus all four indexes valid, ready, and unpredicated); editing it re-reviews the migration.
  "123_agent_orchestrator_wakeups": {
    "lib/migrations/agent-orchestrator-wakeups.ts": "b20dde3d4ef9a62f91fe843633d3ec7f84f3203e6b4a214dd8e3b1df07861426",
  },
  // The 124 postcondition (column shape plus the composite (credential_id, seq) primary key before the receipt); editing it re-reviews the migration.
  "124_agent_web_fetches": {
    "lib/migrations/agent-web-fetches.ts": "14aeaf113aeb27aabe2dd92914c353a3316c4a6c9f884d2036c9fa1453afc0c4",
  },
  // The 125 postcondition (both workspace_id columns exist as nullable uuid before the receipt); editing it re-reviews the migration.
  "125_portal_session_workspace": {
    "lib/migrations/portal-session-workspace.ts": "e50ff3e7c74c707935bd5def743b0858c2542e6a28ce56784fe8183fbe9a82fc",
  },
  // The 113 postcondition (table shape plus valid, ready indexes with the expected columns and uniqueness); editing it re-reviews the migration.
  "113_custom_field_inheritance_rules": {
    "lib/migrations/custom-field-inheritance-rules.ts": "276075b4ed353da2eb3e5ade2746145449cab01fbcaf8863a3a844ff087658c2",
  },
  // The 125 postcondition (twelve nullable columns across agent_conversations and agent_messages exist and carry expected types); editing it re-reviews the migration.
  "125_unified_conversations": {
    "lib/migrations/unified-conversations.ts": "5160ebc0955373c955f3c781c2d08089b9b2cd42730ad9a5d7a6e0e6f0ea85ef",
  },
  // Candidate pin: requires explicit code review before adoption.
  "126_external_links": {
    "lib/migrations/external-links.ts": "26b233e3a2231c515cf7cb13155a8968d955d3f8a65c52630fe46394e293e2f4",
  },
  "126_doc_version_numbers": {
    "lib/migrations/schema-first-columns.ts": "8cb404f5e3005487345e2aa4b4f521a37db1f54e972a89ef0d7803f7275765dd",
  },
  "127_decision_votes": {
    "lib/migrations/decision-votes.ts": "322fecc3f8d99029f8670ff96c6e52d12b1fcf131b616d9e07f8ca7890bcd2ce",
  },
  "128_task_start_date": {
    "lib/migrations/schema-first-columns.ts": "8cb404f5e3005487345e2aa4b4f521a37db1f54e972a89ef0d7803f7275765dd",
  },
  "129_agent_message_run_id": {
    "lib/migrations/agent-message-run-id.ts": "d9b3a9ae84b5a61f52e919c29d51d83bf9268dbbb15ad79f87e6d6727de7921d",
  },
  "130_agent_sandbox_operations": {
    "lib/migrations/agent-sandbox-operations.ts": "116056a42465597b0d83003ba39be4b6cfb6d2c5115e09c2dfe66435bc76d233",
  },
  "132_agent_run_channels": {
    "lib/migrations/agent-run-channels.ts": "f291c4f5d80ece10e8559cef8cbfca359da5a721ab63a1bfa4b3257bcc4f27fe",
  },
};

export function assertReviewedMigrationCode(name: string, read: (relativePath: string) => Buffer = (relativePath) => readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), relativePath))): void {
  for (const [relativePath, expected] of Object.entries(REVIEWED_MIGRATION_CODE_SHA256[name] ?? {})) {
    const digest = createHash("sha256").update(read(relativePath)).digest("hex");
    if (digest !== expected) throw new Error(`Reviewed managed manifest code digest changed: ${name} ${relativePath}`);
  }
}

export function assertReviewedManagedManifest(migrations: readonly { name: string; filePath: string }[]): void {
  const names = migrations.map(migration => migration.name);
  const reviewed = Object.keys(REVIEWED_SQL_SHA256);
  if (names.length !== reviewed.length || names.some((name, index) => name !== reviewed[index])) {
    throw new Error("Reviewed managed manifest membership changed");
  }
  for (const migration of migrations) {
    const filePath = path.join(process.cwd(), "prisma/migrations", migration.name, "migration.sql");
    if (path.resolve(migration.filePath) !== filePath) throw new Error("Reviewed managed manifest path changed");
    const digest = createHash("sha256").update(readFileSync(filePath)).digest("hex");
    if (digest !== REVIEWED_SQL_SHA256[migration.name]) throw new Error(`Reviewed managed manifest digest changed: ${migration.name}`);
    assertReviewedMigrationCode(migration.name);
  }
}
