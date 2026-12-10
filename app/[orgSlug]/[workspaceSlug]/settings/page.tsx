import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { buttonVariants } from "@/components/ui/button";
import getPrisma from "@/lib/db";
import { ManageFieldsPanel } from "@/components/custom-fields/manage-fields-panel";
import { SharedOptionSetsPanel } from "@/components/custom-fields/shared-option-sets-panel";
import { toCustomFieldDefinitionData } from "@/lib/custom-field-definitions";
import { listInheritanceRules } from "@/lib/custom-field-inheritance-admin";
import { readIfInheritanceTableExists } from "@/lib/feature-tables";
import { InheritanceRulesPanel } from "@/components/custom-fields/inheritance-rules-panel";
import { parseSelectOptions } from "@/lib/shared-field-options";
import { ManageSquadsPanel } from "@/components/squads/manage-squads-panel";
import { ManageMembersPanel } from "@/components/settings/manage-members-panel";
import { OrgReadOnlyAccessPanel } from "@/components/settings/org-readonly-access-panel";
import { ManageApiKeysPanel } from "@/components/settings/manage-api-keys-panel";
import { PortalSettingsPanel } from "@/components/settings/portal-settings-panel";
import { DeliveryLimitsPanel } from "@/components/settings/delivery-limits-panel";
import { parseStoredConfig } from "@/lib/agent-github-repos";
import { AgentGithubReposPanel } from "@/components/settings/agent-github-repos-panel";
import { AnthropicKeyPanel } from "@/components/settings/anthropic-key-panel";
import { readAnthropicKeyLast4 } from "@/lib/workspace-anthropic-key";
import { AgentDeveloperSandboxPanel } from "@/components/settings/agent-developer-sandbox-panel";
import { AgentOrchestratorsPanel } from "@/components/settings/agent-orchestrators-panel";
import { loadPersonalOrchestratorSettings } from "@/lib/orchestrator/wakeups";
import { loadAgentGitAuthors } from "@/lib/agent-git-author";
import { loadAgentSandboxClasses, readWorkspaceDeveloperSandboxEnabled } from "@/lib/agent-sandbox-class";
import { loadAgentHarnesses } from "@/lib/agent-harness-store";
import { AGENT_HARNESS_LABELS, enabledAgentHarnesses, resolveAgentHarness } from "@/lib/agent-harness";
import { WorkspaceBrandingPanel } from "@/components/settings/workspace-branding-panel";
import { ThinkingModelPanel } from "@/components/settings/thinking-model-panel";
import { inspectStoredLabels, resolveThinkingModel } from "@/lib/thinking-model/resolve";
import { DeleteWorkspacePanel } from "@/components/settings/delete-workspace-panel";
import { ExportWorkspacePanel } from "@/components/settings/export-workspace-panel";
import { ScopedOpportunityTransferPanel } from "@/components/settings/scoped-opportunity-transfer-panel";
import { WorkspaceScoringPanel } from "@/components/scoring-models/workspace-scoring-panel";
import type { ApiKeyRow } from "@/components/settings/manage-api-keys-panel";
import type {
  CustomFieldDefinitionData,
  CustomFieldObjectType,
  SharedFieldOptionSetData,
  SquadData,
  MemberData,
} from "@/lib/types";
import { isOrgAdminRole, normalizeWorkspaceRole } from "@/lib/roles";
import { canChangeThinkingModel } from "@/lib/thinking-model/permissions";
import { PageHeader } from "@/components/patterns/page-header";
import { SettingsSection } from "@/components/patterns/settings-section";
import { CapabilityPacksPanel, type CapabilityPackSettingsRow } from "@/components/settings/capability-packs-panel";
import { ThemePreferenceControl } from "@/components/theme/theme-preference-control";
import { WorkspaceAgentsPanel } from "@/components/settings/workspace-agents-panel";
import { AgentActivity } from "@/components/settings/agent-activity";
import { invokedByForAgentActivity } from "@/lib/agent-activity";
import type { AgentInvokePolicy } from "@/lib/agent-ownership";
import { loadConfiguredAgentRunCaps } from "@/lib/agent-limits";
import { agentKind, agentOwner, canInvokeAgent, isUserOwnedBy, listAgentsForWorkspace } from "@/lib/agent-ownership";
import { getStoredDefaultAgentIds } from "@/lib/agent-defaults";
import { agentModelPicker } from "@/lib/agent-model-catalog";
import { AnalyticsSettingsPanel } from "@/components/analytics/analytics-settings-panel";
import { listConnections } from "@/lib/analytics/service";
import {
  FeedbackSourcesPanel,
  type ArtifactOption,
  type FeedbackSourceRow,
} from "@/components/settings/feedback-sources-panel";
import { resolveEmbedAuthMode } from "@/lib/embed-auth-mode";
import { optionalCompassUrl, trustedCompassBaseUrl } from "@/lib/compass-url";

export const metadata = { title: "Workspace Settings" };

type Props = {
  params: Promise<{ orgSlug: string; workspaceSlug: string }>;
};

export default async function SettingsPage({ params }: Props) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");

  const { orgSlug, workspaceSlug } = await params;
  const prisma = getPrisma();

  const workspace = await prisma.workspace.findFirst({
    where: { slug: workspaceSlug, organization: { slug: orgSlug }, members: { some: { userId: session.user.id } } },
    select: {
      id: true,
      organizationId: true,
      organization: {
        select: {
          name: true,
          members: { where: { userId: session.user?.id }, select: { role: true } },
          memberWorkspaceReadOnlyAccess: true,
        },
      },
      name: true,
      feedbackEnabled: true,
      roadmapPublic: true,
      nowLimit: true,
      nextLimit: true,
      portalAuthRequired: true,
      artifactFeedbackPublic: true,
      ssoEnabled: true,
      agentGithubRepos: true,
      ssoSecretEncrypted: true,
      ssoSecretUpdatedAt: true,
      brandingPaletteId: true,
      brandingPrimaryHex: true,
      brandingFontPresetId: true,
      brandingFontFamily: true,
      brandingLogoUrl: true,
      thinkingModel: true,
      thinkingModelLabels: true,
    },
  });

  if (!workspace) redirect("/dashboard");

  const [rawFields, rawSharedOptionSets, rawSquads, rawApiKeys, rawMembers, rawScoringModels, scoringConfig, rawCapabilityPacks] = await Promise.all([
    prisma.customFieldDefinition.findMany({
      where: { workspaceId: workspace.id },
      orderBy: [{ objectType: "asc" }, { order: "asc" }],
      include: { sharedOptionSet: { select: { id: true, name: true, options: true } } },
    }),
    prisma.sharedFieldOptionSet.findMany({
      where: { workspaceId: workspace.id },
      orderBy: { name: "asc" },
      include: {
        fields: {
          select: { id: true, name: true, objectType: true },
          orderBy: [{ objectType: "asc" }, { order: "asc" }],
        },
      },
    }),
    prisma.squad.findMany({
      where: { workspaceId: workspace.id },
      orderBy: { createdAt: "asc" },
    }),
    session.user?.id
      ? prisma.apiKey.findMany({
          where: { userId: session.user.id, agentId: null },
          orderBy: { createdAt: "desc" },
        })
      : Promise.resolve([]),
    prisma.workspaceMember.findMany({
      where: { workspaceId: workspace.id },
      include: { user: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.scoringModel.findMany({
      where: { organizationId: workspace.organizationId, status: "ACTIVE" },
      select: { id: true, name: true, formulaType: true },
      orderBy: { name: "asc" },
    }),
    prisma.workspaceScoringConfig.findUnique({
      where: { workspaceId: workspace.id },
      select: { opportunityScoringModelId: true, solutionScoringModelId: true },
    }),
    prisma.workspaceCapabilityPack.findMany({
      where: { workspaceId: workspace.id },
      include: { capabilityPackVersion: { include: { capabilityPack: { include: { versions: { orderBy: { createdAt: "desc" } } } } } } },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const fields: CustomFieldDefinitionData[] = rawFields.map(toCustomFieldDefinitionData);

  // A missing table (migration 113 not applied yet) reads as "no rules", never a broken page.
  const loadedInheritanceRules = await readIfInheritanceTableExists(prisma, () => listInheritanceRules(prisma, workspace.id));
  const inheritanceAvailable = loadedInheritanceRules !== undefined;
  const inheritanceRules = loadedInheritanceRules
    ? loadedInheritanceRules.map((rule) => ({
        id: rule.id,
        priority: rule.priority,
        enabled: rule.enabled,
        status: rule.status,
        inactiveReason: rule.inactiveReason,
        sourceObjectType: rule.sourceObjectType,
        sourceFieldId: rule.sourceFieldId,
        sourceFieldName: rule.sourceFieldName,
        targetFieldId: rule.targetFieldId,
        targetFieldName: rule.targetFieldName,
      }))
    : [];

  const sharedOptionSets: SharedFieldOptionSetData[] = rawSharedOptionSets.map((set) => ({
    id: set.id,
    name: set.name,
    options: parseSelectOptions(set.options),
    fieldCount: set.fields.length,
    usedBy: set.fields.map((field) => ({
      id: field.id,
      name: field.name,
      objectType: field.objectType as CustomFieldObjectType,
    })),
    updatedAt: set.updatedAt.toISOString(),
  }));

  const squads: SquadData[] = rawSquads.map((s) => ({
    id: s.id,
    name: s.name,
    color: s.color,
  }));

  const apiKeys: ApiKeyRow[] = rawApiKeys.map((k) => ({
    id: k.id,
    name: k.name,
    keyPrefix: k.keyPrefix,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt,
    revokedAt: k.revokedAt,
  }));

  const members: MemberData[] = rawMembers.map((m) => ({
    id: m.id,
    userId: m.userId,
    email: m.user.email,
    name: m.user.name,
    role: normalizeWorkspaceRole(m.role),
  }));

  const currentUserMembershipId =
    rawMembers.find((m) => m.userId === session.user?.id)?.id ?? null;
  const currentWorkspaceRole = rawMembers.find((m) => m.userId === session.user?.id)?.role;
  const thinkingModel = resolveThinkingModel(workspace);
  // Same code path as the resolver: the form shows only what is actually applied,
  // and anything stored but not applied is surfaced rather than silently dropped.
  const storedLabels = inspectStoredLabels(workspace);
  const modelPicker = await agentModelPicker();
  const canManageCapabilityPacks = normalizeWorkspaceRole(currentWorkspaceRole) === "ADMIN" || isOrgAdminRole(workspace.organization.members[0]?.role);
  // Deliberately NOT combined with canManageCapabilityPacks/workspace-admin
  // above: the Organization section below controls
  // Organization.memberWorkspaceReadOnlyAccess, which reaches every
  // workspace the org owns, not just this one. A workspace admin who is not
  // also an org OWNER/ADMIN must not see or use it, even though they pass
  // every other admin gate on this page.
  const isOrgAdmin = isOrgAdminRole(workspace.organization.members[0]?.role);
  // A workspace member who is an admin of the workspace or org. An org admin who is only here through the read-only
  // fallback (no membership) cannot change it: updateThinkingModel would answer "Workspace not found".
  const canEditThinkingModel = canChangeThinkingModel({ workspaceRole: currentWorkspaceRole, orgRole: workspace.organization.members[0]?.role });
  const analyticsActor = { userId: session.user.id, purpose: "USER" as const, scopeWorkspaceId: workspace.id };
  const analyticsConnections = await listConnections(analyticsActor, workspace.id);
  const grants = await prisma.agentWorkspaceGrant.findMany({ where: { workspaceId: workspace.id, revokedAt: null } });
  const workspaceAgents = await listAgentsForWorkspace(prisma, workspace.id, { memberUserIds: rawMembers.map((m) => m.userId), grantedAgentIds: grants.map((g) => g.agentId), includeGrantable: canManageCapabilityPacks });
  // Only the cloud agents this viewer may edit are sent their limits, but one tolerant query covers the lot.
  const runCaps = await loadConfiguredAgentRunCaps(prisma, workspaceAgents.filter((a) => agentKind(a) === "CLOUD").map((a) => a.id));
  // Both read tolerantly: the settings page must keep rendering on a deployment where migration 110 is not applied yet.
  const developerSandboxEnabled = await readWorkspaceDeveloperSandboxEnabled(prisma, workspace.id);
  const cloudWorkspaceAgentIds = workspaceAgents.filter((a) => agentKind(a) === "CLOUD").map((a) => a.id);
  const sandboxClasses = await loadAgentSandboxClasses(prisma, cloudWorkspaceAgentIds);
  const agentHarnesses = await loadAgentHarnesses(prisma, cloudWorkspaceAgentIds);
  const defaultHarness = resolveAgentHarness(process.env.AGENT_HARNESS);
  const harnessOptions = enabledAgentHarnesses(process.env).map((h) => ({ value: h, label: AGENT_HARNESS_LABELS[h] }));
  const gitAuthors = await loadAgentGitAuthors(prisma, workspaceAgents.filter((a) => agentKind(a) === "CLOUD").map((a) => a.id));
  const storedDefaults = await getStoredDefaultAgentIds(prisma, { userId: session.user.id, workspaceId: workspace.id });
  const usableAgentIds = new Set((await Promise.all(workspaceAgents.map(async (a) => (agentKind(a) === "CLOUD" && a.status === "ACTIVE" && grants.some((g) => g.agentId === a.id) && (await canInvokeAgent(prisma, { userId: session.user!.id }, a)) ? a.id : null)))).filter((id): id is string => !!id));
  const agentActivity = canManageCapabilityPacks ? await prisma.agentToolCall.findMany({ where: { workspaceId: workspace.id }, orderBy: { createdAt: "desc" }, take: 25 }) : [];
  const agentActivityInvokedBy = await invokedByForAgentActivity(agentActivity);
  // Embed tokens are a public write credential, so the panel below is gated on
  // the same bar its server actions enforce (resolveWorkspaceAdmin: workspace
  // admin or org admin) — which is exactly what canManageCapabilityPacks is.
  // Skipping the queries for non-admins also keeps two round-trips off the page
  // for the majority of viewers who will never see the section.
  const [rawFeedbackSources, rawFeedbackArtifacts, rawExportOpportunities] = canManageCapabilityPacks
    ? await Promise.all([
        prisma.feedbackSource.findMany({
          where: { workspaceId: workspace.id },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            name: true,
            artifactId: true,
            allowedOrigins: true,
            enabled: true,
            authMode: true,
            artifact: { select: { title: true } },
            tokens: {
              orderBy: { createdAt: "asc" },
              select: {
                id: true,
                tokenPrefix: true,
                label: true,
                createdAt: true,
                lastUsedAt: true,
                revokedAt: true,
                expiresAt: true,
              },
            },
          },
        }),
        prisma.artifact.findMany({
          where: { workspaceId: workspace.id, status: "ACTIVE" },
          orderBy: { updatedAt: "desc" },
          select: { id: true, title: true },
        }),
        prisma.opportunity.findMany({
          where: { workspaceId: workspace.id },
          orderBy: { updatedAt: "desc" },
          select: { id: true, title: true, seqPrefix: true, seqNumber: true },
        }),
      ])
    : [[], [], []];
  const exportableOpportunities = rawExportOpportunities.map((opp) => ({
    id: opp.id,
    title: opp.title,
    displayId: opp.seqPrefix && opp.seqNumber != null ? `${opp.seqPrefix}-${opp.seqNumber}` : null,
  }));
  const feedbackSources: FeedbackSourceRow[] = rawFeedbackSources.map((source) => ({
    id: source.id,
    name: source.name,
    artifactId: source.artifactId,
    artifactTitle: source.artifact?.title ?? null,
    // `allowedOrigins` is a Json column; anything that is not an array of strings
    // did not come from normalizeAllowedOrigins and is not something the widget
    // would honor either, so it is dropped rather than rendered.
    allowedOrigins: Array.isArray(source.allowedOrigins)
      ? source.allowedOrigins.filter((entry): entry is string => typeof entry === "string")
      : [],
    enabled: source.enabled,
    // Normalized here rather than in the panel, so the client never has to decide
    // what a NULL means. A row written before this column existed reads as
    // INTERNAL_SSO — see lib/embed-auth-mode.ts for why that is the safe default.
    authMode: resolveEmbedAuthMode(source.authMode),
    tokens: source.tokens,
  }));
  const feedbackArtifacts: ArtifactOption[] = rawFeedbackArtifacts;
  // Resolved here rather than from window.location so the first client render
  // matches the server's, and optional because a deployment without a configured
  // URL should still render the panel — just without a copyable snippet.
  const embedBaseUrl = optionalCompassUrl(() => trustedCompassBaseUrl().origin);

  const capabilityPacks: CapabilityPackSettingsRow[] = rawCapabilityPacks.map((attachment) => ({
    packId: attachment.capabilityPackVersion.capabilityPack.packId,
    sourceRepository: attachment.capabilityPackVersion.sourceRepository,
    sourcePath: attachment.capabilityPackVersion.sourcePath,
    displayName: attachment.capabilityPackVersion.capabilityPack.displayName,
    enabled: attachment.enabled,
    selectedVersionId: attachment.capabilityPackVersionId,
    enabledSkillIds: JSON.parse(attachment.enabledSkillIds) as string[],
    versions: attachment.capabilityPackVersion.capabilityPack.versions.map((version) => ({
      id: version.id, version: version.semanticVersion, commit: version.sourceCommit, digest: version.artifactSha256,
      skills: (JSON.parse(version.manifestJson) as { skills: Array<{ id: string; enabledByDefault?: boolean }> }).skills,
    })),
  }));

  return (
    <main className="flex w-full min-w-0 flex-1 flex-col gap-8 p-4 sm:p-6 md:max-w-3xl md:p-8">
      <PageHeader title="Settings" description={workspace.name} />

      <SettingsSection title="Appearance" description="Choose how Compass looks on this device. System follows your operating system setting.">
        <ThemePreferenceControl />
      </SettingsSection>

      <SettingsSection title="Squads" description={`Teams within this workspace. Squads can be assigned to ${thinkingModel.labels.objective.lowerPlural}, ${thinkingModel.labels.opportunity.lowerPlural}, experiments, and roadmap items.`}>
        <ManageSquadsPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialSquads={squads}
        />
      </SettingsSection>

      <SettingsSection title="Members" description="People with access to this workspace. Admins can manage settings, squads, and members; members have standard access.">
        <ManageMembersPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialMembers={members}
          currentUserMembershipId={currentUserMembershipId}
        />
      </SettingsSection>

      {isOrgAdmin && (
        <SettingsSection
          title="Organization"
          description={`Settings here apply to the whole "${workspace.organization.name ?? "organization"}" organization — every workspace it owns, not just ${workspace.name}. Visible only to organization owners/admins.`}
        >
          <OrgReadOnlyAccessPanel
            orgSlug={orgSlug}
            workspaceSlug={workspaceSlug}
            memberWorkspaceReadOnlyAccess={workspace.organization.memberWorkspaceReadOnlyAccess ?? false}
          />
        </SettingsSection>
      )}

      <SettingsSection title="Shared option sets" description="One editable picklist that any select or multi-select field can borrow — across different object types. Edit the list here and every field using it updates at once.">
        <SharedOptionSetsPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          sets={sharedOptionSets}
        />
      </SettingsSection>

      <SettingsSection title="Custom Fields" description="Add fields to any object type. Click any field value on a record to edit it. Select fields can draw their options from a shared option set instead of keeping their own list.">
        <ManageFieldsPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialFields={fields}
          sharedOptionSets={sharedOptionSets}
        />
        <div className="mt-8 border-t border-border pt-6">
          <InheritanceRulesPanel
            orgSlug={orgSlug}
            workspaceSlug={workspaceSlug}
            fields={fields}
            rules={inheritanceRules}
            available={inheritanceAvailable}
          />
        </div>
      </SettingsSection>

      <SettingsSection title="Scoring" description={`Choose which org-level scoring model this workspace uses to rank ${thinkingModel.labels.opportunity.plural} and ${thinkingModel.labels.solution.plural}. The two picks are independent of each other. Templates are managed by organization admins in Org Settings.`}>
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">{thinkingModel.labels.opportunity.plural}</p>
            <WorkspaceScoringPanel
              orgSlug={orgSlug}
              workspaceSlug={workspaceSlug}
              entityType="OPPORTUNITY"
              availableModels={rawScoringModels}
              currentScoringModelId={scoringConfig?.opportunityScoringModelId ?? null}
            />
          </div>
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">{thinkingModel.labels.solution.plural}</p>
            <WorkspaceScoringPanel
              orgSlug={orgSlug}
              workspaceSlug={workspaceSlug}
              entityType="SOLUTION"
              availableModels={rawScoringModels}
              currentScoringModelId={scoringConfig?.solutionScoringModelId ?? null}
            />
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title="API Keys" description="Generate personal API keys for MCP / programmatic access. Each key is tied to your account and can be revoked independently.">
        <ManageApiKeysPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialKeys={apiKeys}
        />
      </SettingsSection>

      <SettingsSection title="Analytics" description="Bring aggregate usage evidence into product decisions without exposing credentials or customer identities.">
        <AnalyticsSettingsPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialConnections={analyticsConnections}
          canManage={canManageCapabilityPacks}
        />
      </SettingsSection>

      <SettingsSection title="Workspace agents" description="Agents explicitly authorized in this workspace, including cloud agents that run inside Compass. Assignment does not grant access; assigning a task to a cloud agent from the app starts a run, within the limits set on that agent.">
        <WorkspaceAgentsPanel orgSlug={orgSlug} workspaceSlug={workspaceSlug} canManage={canManageCapabilityPacks} developerSandboxEnabled={developerSandboxEnabled} models={modelPicker.models} modelUi={{ searchable: modelPicker.searchable, note: modelPicker.note }} harnessOptions={harnessOptions} defaultHarness={defaultHarness} agents={workspaceAgents.map((a) => {
          const owner = agentOwner(a);
          const ownerMember = owner?.type === "USER" ? rawMembers.find((m) => m.userId === owner.userId) : undefined;
          // Editing follows canManageAgent: the owner of a personal agent, an administrator for a shared one. Only editors receive the instructions.
          const canEdit = owner?.type === "WORKSPACE" ? canManageCapabilityPacks : isUserOwnedBy(a, session.user!.id);
          return {
            id: a.id, name: a.name, status: a.status,
            ownerName: owner?.type === "WORKSPACE" ? "Shared" : ownerMember?.user.name ?? ownerMember?.user.email ?? "Former member",
            eligible: owner?.type === "WORKSPACE" || !!ownerMember,
            access: grants.find((g) => g.agentId === a.id)?.access ?? null,
            kind: agentKind(a), shared: owner?.type === "WORKSPACE", description: a.description ?? null,
            ...(canEdit && agentKind(a) === "CLOUD" ? { instructions: a.instructions ?? null, model: a.model ?? null, harness: agentHarnesses.get(a.id) ?? null, invokePolicy: (a.invokePolicy as AgentInvokePolicy | null) ?? null, ...(runCaps.get(a.id) ?? {}), sandboxClass: sandboxClasses.get(a.id) ?? "STANDARD", gitAuthorName: gitAuthors.get(a.id)?.name ?? null, gitAuthorEmail: gitAuthors.get(a.id)?.email ?? null } : {}),
            canEdit: canEdit && agentKind(a) === "CLOUD",
            canUse: usableAgentIds.has(a.id),
            isWorkspaceDefault: storedDefaults.workspaceDefaultAgentId === a.id,
            isMyDefault: storedDefaults.userDefaultAgentId === a.id,
          };
        })} />
      </SettingsSection>
      {canManageCapabilityPacks && <SettingsSection title="Workspace agent activity"><AgentActivity rows={agentActivity.map((r) => ({ ...r, invokedByName: agentActivityInvokedBy.get(r) ?? null, agentName: workspaceAgents.find((a) => a.id === r.agentId)?.name ?? "Former workspace agent", workspaceName: workspace.name }))} /></SettingsSection>}

      {canManageCapabilityPacks && <SettingsSection title="Agent capability packs" description="Install validated skills-only packs for the in-app agent. Packs add instructions, never tools or credentials.">
        <CapabilityPacksPanel orgSlug={orgSlug} workspaceSlug={workspaceSlug} initialPacks={capabilityPacks} />
      </SettingsSection>}

      <SettingsSection title="Delivery limits" description="Optional WIP limits for the NOW and NEXT roadmap columns.">
        <DeliveryLimitsPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          nowLimit={workspace.nowLimit ?? null}
          nextLimit={workspace.nextLimit ?? null}
        />
      </SettingsSection>

      <SettingsSection title="Portal" description="Control which parts of this workspace are publicly accessible without login.">
        <PortalSettingsPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          feedbackEnabled={workspace.feedbackEnabled ?? false}
          roadmapPublic={workspace.roadmapPublic ?? false}
          portalAuthRequired={workspace.portalAuthRequired ?? false}
          ssoEnabled={workspace.ssoEnabled ?? false}
          ssoSecretConfigured={Boolean(workspace.ssoSecretEncrypted)}
          ssoSecretUpdatedAt={workspace.ssoSecretUpdatedAt}
        />
      </SettingsSection>

      {/* Links to the Modules page. No switch here, so it cannot shift the positional switch indices the Portal specs rely on. */}
      <SettingsSection title="Modules" description="Turn product modules on or off for this workspace: research, voice, notifications, the marketing launch workflow and more. Workspace administrators only.">
        <Link href={`/${orgSlug}/${workspaceSlug}/settings/modules`} className={buttonVariants({ variant: "outline" })}>Manage modules</Link>
      </SettingsSection>

      <SettingsSection title="Anthropic API key" description="Use your own Anthropic account for this workspace's cloud agent. When set, agent runs use this key instead of the Compass platform key.">
        <AnthropicKeyPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialLast4={await readAnthropicKeyLast4(prisma, workspace.id)}
          canEdit={canManageCapabilityPacks}
        />
      </SettingsSection>

      <SettingsSection title="Developer sandbox" description="Let shared agents in this workspace run in the developer sandbox, with a local PostgreSQL, pnpm and build tools. Workspace administrators only.">
        <AgentDeveloperSandboxPanel orgSlug={orgSlug} workspaceSlug={workspaceSlug} initialEnabled={developerSandboxEnabled} canEdit={canManageCapabilityPacks} />
      </SettingsSection>

      <SettingsSection title="Agent GitHub access" description="Repositories agents in this workspace may work with, read-only or with push and pull request access. Agents get a short-lived token limited to exactly these repos.">
        <AgentGithubReposPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialConfig={parseStoredConfig(workspace.agentGithubRepos)}
          canEdit={canManageCapabilityPacks}
        />
      </SettingsSection>

      <SettingsSection
        title="Agent orchestrators"
        description="Your personal Workspace and Squad orchestrators supervise your threads, coalesce completed turns across a 60s quiet wait and 12s batch window, and stage human-gated proposed replies or decisions."
      >
        <AgentOrchestratorsPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialSettings={await loadPersonalOrchestratorSettings(
            prisma,
            workspace.id,
            session.user.id,
            squads
          )}
        />
      </SettingsSection>

      {/*
        Also after Portal, for the positional-index reason documented above: this
        section's per-source toggles would otherwise shift the indices those
        specs rely on.
      */}
      {canManageCapabilityPacks && <SettingsSection title="Embedded feedback" description="Let a prototype hosted elsewhere collect element-anchored feedback against an artifact in this workspace. Each source carries its own token and its own list of sites allowed to use it.">
        <FeedbackSourcesPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialSources={feedbackSources}
          artifacts={feedbackArtifacts}
          embedBaseUrl={embedBaseUrl}
          artifactFeedbackPublic={workspace.artifactFeedbackPublic ?? false}
          ssoIdentifyEnabled={workspace.ssoEnabled ?? false}
        />
      </SettingsSection>}

      {/* Admin only, enforced again by updateThinkingModel (resolveWorkspaceAdmin).
          Has no switches, so its position cannot shift the positional-index specs. */}
      {canEditThinkingModel && (
        <SettingsSection title="Thinking model" description="What this workspace calls its goals and measures. Names only: your data is the same under every choice, so you can switch back at any time.">
          <ThinkingModelPanel
            orgSlug={orgSlug}
            workspaceSlug={workspaceSlug}
            initialKey={thinkingModel.key}
            initialOverrides={storedLabels.applied}
            unappliedStored={storedLabels.unapplied}
          />
        </SettingsSection>
      )}

      <SettingsSection title="Branding" description="Customize the accent color, font, and logo shown across this workspace and its public portal.">
        <WorkspaceBrandingPanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          initialPaletteId={workspace.brandingPaletteId}
          initialPrimaryHex={workspace.brandingPrimaryHex}
          initialFontPresetId={workspace.brandingFontPresetId}
          initialFontFamily={workspace.brandingFontFamily}
          initialLogoUrl={workspace.brandingLogoUrl}
        />
      </SettingsSection>

      {canManageCapabilityPacks && (
        <SettingsSection title="Export &amp; Import" description="Download a portable copy of this workspace, or export and stage-import a single bounded subtree.">
          <div className="flex flex-col gap-5">
            <ExportWorkspacePanel orgSlug={orgSlug} workspaceSlug={workspaceSlug} />
            <ScopedOpportunityTransferPanel
              orgSlug={orgSlug}
              workspaceSlug={workspaceSlug}
              opportunities={exportableOpportunities}
            />
          </div>
        </SettingsSection>
      )}

      <SettingsSection danger title="Danger Zone" description="Destructive actions that cannot be undone.">
        <DeleteWorkspacePanel
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          workspaceName={workspace.name}
        />
      </SettingsSection>
    </main>
  );
}
