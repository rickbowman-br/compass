// In-app agent turn service (ADR 0001, Phase 3; docs materialization/
// reconciliation added by ADR 0019 — Docs as a Virtual Filesystem).
//
// Session-authed. One POST = one agent turn in a workspace-scoped conversation:
//   1. authenticate the user (NextAuth session) + authorize workspace membership
//   2. persist the user message (creating the conversation if needed)
//   3. mint an ephemeral per-user MCP key (agent acts AS the user → Phase 1
//      per-user authorization scopes every tool it can touch)
//   4. boot a fresh sandbox from the golden snapshot (~200ms, deps pre-installed)
//   5. capture the workspace's doc tree as a reconciliation baseline, and
//      materialize it into the sandbox as real `_doc.md` files (ADR 0019 §2.4)
//   6. write + start the turn entry script
//   7. return 202 { runId } — the run reports its own events and result back
//      through /api/internal/agent/runs/:runId/*, so it survives this request,
//      this tab, and this function's timeout. The browser reattaches by polling
//      GET /api/agent/runs/:runId/stream.
//
// Two paths live here on purpose. When `069_background_agent_runs` has not been
// applied yet, `agentRunsAvailable()` is false and the route falls back to the
// original behavior: drain the sandbox's stdout inside this request and stream it
// as SSE, four-minute ceiling and all. That is what makes deploying this code
// before running its migration safe (the same approach as the workspace-updates migration), and it is the only
// reason the stdout half of the entry script's contract still matters.
//
// Doc reconciliation (ADR 0019 §2.4) follows the same split. Detached: this
// request is gone by the time the agent finishes, so the sandbox itself posts its
// final doc tree, together with the host-signed baseline manifest it was handed,
// to /api/internal/agent/runs/:runId/docs BEFORE its terminal event
// (lib/agent-docs-callback.ts). Synchronous: this request holds the baseline in
// memory and reconciles the AGENT_DOC_STATE stdout line itself.
//
// Auth: session only (NOT the MCP bearer). The route is allowlisted in
// lib/route-access.ts so the middleware doesn't 302 it, then it enforces the
// session itself (401 otherwise).

import { randomUUID } from "node:crypto"
import { NextRequest, after } from "next/server"
import { auth } from "@/auth"
import getPrisma from "@/lib/db"
import { ARTIFACT_REVISION_TITLE_PREFIX, artifactRevisionConversationId } from "@/lib/artifact-revision-conversation"
import { resolveWorkspaceAgentModel } from "@/lib/workspace-anthropic-key"
import { agentRunCredentialSource, logAgentRunCredentialSource } from "@/lib/agent-credential-source"
import { resolveAgentHandoffContext } from "@/lib/agent-context"
import { resolveAgentPageContext } from "@/lib/agent-page-context"
import { isClosedToNewTurns, resolveConversationAccess } from "@/lib/agent-conversation-access"
import { clearConversationPendingQuestions } from "@/lib/agent-inbox-questions"
import { cancelAllPendingConversationWakeups } from "@/lib/agent-scheduled-wakeups"
import { getOrchestratorSkillAppendixForConversation } from "@/lib/orchestrator/skill"
import { deriveConversationSummary, extractLatestPrUrl } from "@/lib/agent-card-derive"
import { plainTextOf } from "@/lib/comment-mentions"
import {
  defaultAgentModeForVisibility,
  isAgentParticipationMode,
  isConversationVisibility,
  normalizeAgentParticipationMode,
  shouldInvokeAgentOnTurn,
  type AgentParticipationMode,
} from "@/lib/agent-participation-mode"
import { isConversationLinkTarget, recordConversationLink } from "@/lib/links/conversation-links"
import { getGoldenSnapshotId } from "@/lib/agent-runtime-config"
import { resolveRunSnapshot } from "@/lib/agent-sandbox-class"
import { agentCapReachedBody, checkAgentRunCaps, checkAgentUsageLimit, remainingAgentSpendUsd } from "@/lib/agent-limits"
import { planSubagentRun, subagentsEnabled } from "@/lib/agent-subagents"
import { isMutationTool, bareToolName } from "@/lib/agent-mutations"
import { acquireConversationSandbox, bootSandboxFromSnapshot } from "@/lib/agent-sandbox"
import {
  dispatchPersistentSandboxLaunch,
  PERSISTENT_SANDBOX_LOOKUP_FAILED,
  releasePersistentSandboxLaunch,
  reservePersistentSandboxLaunch,
} from "@/lib/agent-sandbox-fence"
import { AGENT_SANDBOX_IDLE_MS, agentSandboxReuseEnabled, sandboxNetworkProfile } from "@/lib/agent-sandbox-reuse"
import { resolveGatewayCredential, agentModelForHarness, parseAgentHarness, type AgentHarness } from "@/lib/agent-harness"
import { resolveRunHarness } from "@/lib/agent-harness-store"
import { allowedAgentModels } from "@/lib/agent-models"
import { isAcpHarness } from "@/lib/agent-acp-profiles"
import { resolveAcpHarnessAuth, seedAcpAuthIntoSandbox, syncRefreshedAcpAuthFromSandbox, type ResolvedAcpAuth } from "@/lib/agent-acp-auth"
import { sandboxProviderId } from "@/lib/sandbox-provider-select"
import { DockerSandboxImageMissingError } from "@/lib/sandbox-provider-docker"
import { AgentSelectionError, resolveRunAgent } from "@/lib/agent-run-identity"
import { effectiveTurnModel, parseRequestedTurnModel } from "@/lib/agent-turn-model"
import { BUILT_IN_AGENT_SELECTION } from "@/lib/agent-defaults"
import { agentMayUseOwnerConnectors, type AgentRecord } from "@/lib/agent-ownership"
import { mintAgentMcpKey, revokeAgentMcpKey } from "@/lib/agent-mcp-key"
import { readWorkspaceAgentGithub } from "@/lib/agent-github-repos"
import { mintAgentGithubEnv } from "@/lib/github-app-token"
import { gitAuthorEnv, readAgentGitAuthor } from "@/lib/agent-git-author"
import { turnEgressPolicy, developerNpmToken, githubShellEnabled } from "@/lib/agent-github-access"
import { getCapabilityPackArtifactStorage } from "@/lib/artifact-storage"
import { prepareCapabilityPacksForTurn, type ActiveCapabilityPack } from "@/lib/capability-pack-runtime"
import { claimInterviewProcessing, DEFAULT_INTERVIEW_CLAIM_LEASE_MS, finishInterviewProcessing, failPendingInterviewProcessing, reportPmAgentFailure } from "@/lib/pm-agent-service"
import { analysisStep } from "@/lib/research-analysis-deadline"
import { handoffKind, parseProcessingState, processingStatus } from "@/lib/pm-agent-processing"
import { HANDOFF_POLICIES } from "@/lib/agent-handoff-kinds"
import { trustedCompassBaseUrl } from "@/lib/compass-url"
import { sandboxAppOrigin } from "@/lib/sandbox-provider-select"
import { connectorDefinition } from "@/lib/mcp-connectors/config"
import { listConnections } from "@/lib/mcp-connectors/vercel-connect"
import {
  AgentRunError,
  DEFAULT_AGENT_RUN_BUDGET_MS,
  agentConversationSandboxName,
  agentRunAttributionAvailable,
  agentRunsAvailable,
  attachAgentRunKey,
  createAgentRun,
  findPreviousRunForSandboxReuse,
  finalizeAgentRun,
  markAgentRunStarted,
  type AgentRunKind,
} from "@/lib/agent-runs"
import { buildResumePrompt, commitAgentSession, isSessionUuid, planAgentSession } from "@/lib/agent-session"
import { BoundedStderr } from "@/lib/agent-sandbox-stderr"
import { watchDetachedRunStartup } from "@/lib/agent-run-bootstrap-watch"
import { buildAgentEnv, readEntryModules, readEntryScript, RUN_INFRA_GRACE_MS, workspaceFraming } from "@/lib/agent-run-sandbox"
import { shouldStartRunChannel, startRunChannel } from "@/lib/agent-run-channel-runtime"
import { authorColumn, loadConversationAttribution, type ConversationAttribution } from "@/lib/agent-attribution"
import { labelUserTurn } from "@/lib/agent-author-label"
import * as docFs from "@/lib/doc-fs"
import { coerceFinalState, reconcileAgentDocs, type DocBaselineEntry, type DocFinalState } from "@/lib/agent-doc-reconciliation"
import { selectMaterializable } from "@/lib/agent-doc-materialize"
import { GOOGLE_DRIVE_CONNECTOR_SLUG, buildGoogleResourcesContext, parseGoogleResourceUrls } from "@/lib/agent-google-resources"
import { parseContextItems, parseUploadRefs, resolveTurnAttachments } from "@/lib/agent-turn-attachments"
import { signDocManifest, DOC_MANIFEST_FILE } from "@/lib/agent-doc-manifest"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const runtime = "nodejs"
// Still 300 for the synchronous fallback path, which holds the request open for
// the whole turn. The detached path returns in seconds and does not depend on it;
// once the fallback is removed this can go with it.
export const maxDuration = 300

const MAX_HISTORY_MESSAGES = 20

/**
 * Captures the reconciliation baseline (ADR 0019 §2.4) and the sandbox files
 * to materialize it from -- one `_doc.md` per doc, at
 * `docs/<doc-fs path>/_doc.md` relative to the sandbox root (DOCS_ROOT
 * resolves to the same location as an absolute path; see turn-entry.ts).
 * Read once, up front: this is the "before" state the final AGENT_DOC_STATE
 * is diffed against after the turn finishes.
 */
async function materializeDocTree(workspaceId: string): Promise<{
  baseline: DocBaselineEntry[]
  files: { path: string; content: string }[]
}> {
  const nodes = await docFs.listPaths(workspaceId)
  const read: (DocBaselineEntry & { content: string })[] = []
  for (const node of nodes) {
    const doc = await docFs.readDocById(workspaceId, node.docId)
    if (!doc) continue // raced with a concurrent delete between listPaths and readDocById; skip it, it's gone
    read.push({ path: node.path, docId: doc.docId, revision: doc.revision, content: doc.content })
  }
  // Docs the sandbox could not enumerate or read back stay out of BOTH the files
  // and the baseline, so reconciliation can never mistake them for deletions.
  const { included } = selectMaterializable(read)
  const baseline = included.map((e) => ({ path: e.path, docId: e.docId, revision: e.revision, content: e.content }))
  const files = included.map((e) => ({ path: `docs/${e.path}/_doc.md`, content: e.content }))
  return { baseline, files }
}

/** Assemble the agent prompt from prior turns + the new user message. */
type WorkspaceContext = {
  id: string
  name: string
  orgSlug: string
  workspaceSlug: string
}

function assemblePrompt(
  ws: WorkspaceContext,
  history: { role: string; content: string; authorUserId?: string | null }[],
  userMessage: string,
  seedContextBlock?: string,
  attribution?: ConversationAttribution,
  currentUserId?: string,
  pageContextBlock?: string
): string {
  const framing = workspaceFraming(ws)
  // "Send to agent" hand-off (turn 1 of a new conversation only — see
  // resolveAgentHandoffContext in lib/agent-context.ts). Purely additive:
  // omitted entirely when there's no seed context, so existing callers see
  // an unchanged prompt.
  const seedSection = seedContextBlock ? `### Context you're starting from\n${seedContextBlock}\n` : ""
  const shared = attribution?.shared ? attribution : null
  const userTurn = (text: string, authorUserId: string | null | undefined) =>
    shared ? labelUserTurn(shared.labelFor(authorUserId), text) : `User: ${text}`
  const transcript = history
    .map((m) => (m.role === "assistant" ? `Assistant: ${m.content}` : userTurn(m.content, m.authorUserId)))
    .join("\n")
  return [framing, seedSection, transcript, pageContextBlock, userTurn(userMessage, currentUserId), "Assistant:"]
    .filter(Boolean)
    .join("\n\n")
}

/** 404 like a lost-access conversation (existence is not newly revealed: the caller can already read it), but marked so the client can show "archived" instead of an error. */
function archivedConversationResponse() {
  return new Response("Conversation archived.", { status: 404, headers: { "x-conversation-state": "archived" } })
}

/**
 * Joins (creating if absent) the artifact's single shared revision conversation, after checking the artifact is in this
 * workspace and the caller may use the conversation. Returns its id, or the Response to send back.
 */
async function joinArtifactRevisionConversation(
  prisma: ReturnType<typeof getPrisma>,
  { workspaceId, userId, artifactId }: { workspaceId: string; userId: string; artifactId: string },
): Promise<string | Response> {
  const artifact = await prisma.artifact.findFirst({ where: { id: artifactId, workspaceId }, select: { id: true } })
  if (!artifact) return new Response("Artifact not found.", { status: 404 })
  const revisionId = artifactRevisionConversationId(workspaceId, artifact.id)
  await prisma.agentConversation.upsert({
    where: { id: revisionId },
    update: {},
    create: { id: revisionId, workspaceId, userId, title: ARTIFACT_REVISION_TITLE_PREFIX, targetType: "ARTIFACT", targetId: artifact.id, visibility: "WORKSPACE", status: "OPEN", agentMode: "MENTION_ONLY", source: "BROWSER", updatedAt: new Date() },
  })
  const access = await resolveConversationAccess(prisma, { conversationId: revisionId, workspaceId, userId })
  if (!access) return new Response("Conversation not found or access denied.", { status: 404 })
  if (isClosedToNewTurns(access)) return archivedConversationResponse()
  return revisionId
}

export async function POST(request: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) {
    return new Response("Unauthorized", { status: 401 })
  }
  const userId = session.user.id
  const prisma = getPrisma()

  // ── Input ────────────────────────────────────────────────────────────────
  const body = await request.json().catch(() => ({}))
  const workspaceId: unknown = body.workspaceId
  const message: unknown = body.message
  const conversationId: unknown = body.conversationId
  if (typeof workspaceId !== "string" || typeof message !== "string" || !message.trim()) {
    return new Response("workspaceId and a non-empty message are required.", { status: 400 })
  }
  let turnMessage = message.trim()

  // "Send to agent" hand-off (see lib/agent-context.ts). Only ever honored on
  // turn 1 of a brand-new conversation — a client-supplied conversationId
  // means this is a continuation, and any seedContext it sends is ignored
  // server-side, not just by client discipline.
  const isNewConversationRequest = typeof conversationId !== "string"
  const seedContextRaw = body.seedContext as unknown
  let seedContext: { entityType: string; entityId: string } | undefined
  if (
    isNewConversationRequest &&
    seedContextRaw &&
    typeof seedContextRaw === "object" &&
    typeof (seedContextRaw as Record<string, unknown>).entityType === "string" &&
    typeof (seedContextRaw as Record<string, unknown>).entityId === "string"
  ) {
    seedContext = {
      entityType: (seedContextRaw as Record<string, unknown>).entityType as string,
      entityId: (seedContextRaw as Record<string, unknown>).entityId as string,
    }
  }

  // ── Authorize: caller must be a member of the workspace ─────────────────────
  const workspace = await prisma.workspace.findFirst({
    where: { id: workspaceId, members: { some: { userId } } },
    select: { id: true, name: true, slug: true, thinkingModel: true, thinkingModelLabels: true, organization: { select: { slug: true } } },
  })
  if (!workspace) {
    return new Response("Workspace not found or access denied.", { status: 404 })
  }

  // ── Which agent runs this turn: explicit pick > conversation's last agent > personal default > workspace default > built-in ─────
  // Resolved before anything is written (no conversation, no message, no claim), and every check runs here on the
  // server: a hand-edited agent id gets exactly what the picker would have given it. `"builtin"` is the picker's way to
  // choose the built-in agent on purpose. A DEFAULT that cannot run is dropped below instead of failing the turn.
  const requestedAgentId: unknown = body.agentId
  const agentPickedExplicitly = requestedAgentId !== undefined && requestedAgentId !== null
  if (agentPickedExplicitly && (typeof requestedAgentId !== "string" || !(requestedAgentId === BUILT_IN_AGENT_SELECTION || UUID_RE.test(requestedAgentId)))) {
    return Response.json({ error: "agentId must be a UUID.", code: "INVALID_AGENT_ID" }, { status: 400 })
  }
  let runAgent: AgentRecord | null = null
  try {
    runAgent = await resolveRunAgent(prisma, { userId, workspaceId, requestedAgentId: agentPickedExplicitly ? (requestedAgentId as string) : null, ...(typeof body.conversationId === "string" && body.conversationId ? { conversationId: body.conversationId } : {}) })
  } catch (error) {
    if (error instanceof AgentSelectionError) return Response.json({ error: error.message, code: error.code }, { status: error.status })
    throw error
  }

  // ── Optional explicit harness override & model syntax check (before passive turns or DB writes) ───────────────────
  let requestedHarness: AgentHarness | null = null
  if (body.harness !== undefined && body.harness !== null && body.harness !== "") {
    const parsed = parseAgentHarness(body.harness)
    if (!parsed) {
      return Response.json({ error: "harness must be one of the recognized harnesses.", code: "INVALID_HARNESS" }, { status: 400 })
    }
    requestedHarness = parsed
  }
  let rawRequestedModel: string | null = null
  if (body.model !== undefined && body.model !== null) {
    if (typeof body.model !== "string") {
      return Response.json({ error: "model must be one of the available models.", code: "INVALID_MODEL" }, { status: 400 })
    }
    const trimmedModel = body.model.trim()
    if (trimmedModel) {
      if (!allowedAgentModels(process.env).some((option) => option.value === trimmedModel)) {
        return Response.json({ error: `"${trimmedModel.slice(0, 60)}" is not an available model.`, code: "INVALID_MODEL" }, { status: 400 })
      }
      rawRequestedModel = trimmedModel
    }
  }

  // ── Unified Conversations (OPP-67 / SOL-117): explicit agent participation mode & passive human turns ───────────────
  const requestedTargetType =
    typeof body.targetType === "string" && body.targetType.trim()
      ? body.targetType.trim()
      : seedContext?.entityType
  const requestedTargetId =
    typeof body.targetId === "string" && UUID_RE.test(body.targetId)
      ? body.targetId
      : seedContext?.entityId && UUID_RE.test(seedContext.entityId)
        ? seedContext.entityId
        : undefined
  const hasObjectTarget = Boolean(requestedTargetType && requestedTargetId)
  const requestedVisibility = isConversationVisibility(body.visibility)
    ? body.visibility
    : hasObjectTarget
      ? "WORKSPACE"
      : undefined
  let storedAgentMode: AgentParticipationMode | undefined
  if (
    !isAgentParticipationMode(body.agentMode) &&
    typeof conversationId === "string" &&
    typeof (prisma.agentConversation as { findUnique?: unknown })?.findUnique === "function"
  ) {
    try {
      const existingModeRow = await prisma.agentConversation.findUnique({
        where: { id: conversationId },
        select: { agentMode: true },
      })
      if (isAgentParticipationMode(existingModeRow?.agentMode)) {
        storedAgentMode = existingModeRow.agentMode
      }
    } catch {
      // Pre-125 fallback
    }
  }
  const effectiveAgentMode: AgentParticipationMode = isAgentParticipationMode(body.agentMode)
    ? body.agentMode
    : storedAgentMode ??
      normalizeAgentParticipationMode(undefined, defaultAgentModeForVisibility(requestedVisibility, hasObjectTarget))
  const invokeAgent = shouldInvokeAgentOnTurn({
    agentMode: effectiveAgentMode,
    message: turnMessage,
    agentName: runAgent?.name,
  })

  if (!invokeAgent) {
    let passiveConvo: { id: string } | null = null
    if (typeof conversationId === "string") {
      const access = await resolveConversationAccess(prisma, { conversationId, workspaceId, userId })
      if (access && isClosedToNewTurns(access)) return archivedConversationResponse()
      if (!access) {
        return new Response("Conversation not found or access denied.", { status: 404 })
      }
      passiveConvo = { id: conversationId }
    }
    // A plain (mention-less) post on an artifact is still artifact feedback, so it joins the one revision conversation.
    if (!passiveConvo && requestedTargetType === "ARTIFACT" && requestedTargetId) {
      const joined = await joinArtifactRevisionConversation(prisma, { workspaceId, userId, artifactId: requestedTargetId })
      if (joined instanceof Response) return joined
      passiveConvo = { id: joined }
    }
    const nowPassive = new Date()
    const cleanPassiveTitle = plainTextOf(turnMessage).slice(0, 80)
    const passiveSummary = deriveConversationSummary(plainTextOf(turnMessage))
    if (!passiveConvo) {
      try {
        passiveConvo = await prisma.agentConversation.create({
          data: {
            workspaceId,
            userId,
            title: cleanPassiveTitle,
            ...(passiveSummary ? { summary: passiveSummary } : {}),
            ...(requestedTargetType && requestedTargetId
              ? { targetType: requestedTargetType, targetId: requestedTargetId }
              : {}),
            visibility: requestedVisibility ?? "WORKSPACE",
            status: "OPEN",
            agentMode: effectiveAgentMode,
            source: "BROWSER",
            updatedAt: nowPassive,
          },
          select: { id: true },
        })
      } catch {
        passiveConvo = await prisma.agentConversation.create({
          data: {
            workspaceId,
            userId,
            title: cleanPassiveTitle,
            updatedAt: nowPassive,
          },
          select: { id: true },
        })
      }
    } else {
      try {
        await prisma.agentConversation.update({
          where: { id: passiveConvo.id },
          data: {
            updatedAt: nowPassive,
            ...(passiveSummary ? { summary: passiveSummary } : {}),
            ...(isAgentParticipationMode(body.agentMode) ? { agentMode: body.agentMode } : {}),
          },
          select: { id: true },
        })
      } catch {
        await prisma.agentConversation.update({
          where: { id: passiveConvo.id },
          data: { updatedAt: nowPassive },
          select: { id: true },
        })
      }
    }
    const authorData = await authorColumn(prisma, userId)
    const savedPassive = await prisma.agentMessage.create({
      data: {
        conversationId: passiveConvo.id,
        role: "user",
        content: turnMessage,
        ...authorData,
      },
      select: { id: true },
    })
    if (requestedTargetType && requestedTargetId && isConversationLinkTarget(requestedTargetType)) {
      await recordConversationLink(prisma, {
        conversationId: passiveConvo.id,
        workspaceId,
        entityType: requestedTargetType,
        entityId: requestedTargetId,
        kind: "MENTIONS",
      }).catch(() => {})
    }
    return Response.json(
      {
        passive: true,
        conversationId: passiveConvo.id,
        messageId: savedPassive?.id ?? null,
        agentMode: effectiveAgentMode,
      },
      { status: 200 },
    )
  }

  // ── Harness & model resolution (before usage limits or DB writes) ───────────
  // Precedence: explicit conversation/turn override > agent.harness > infer from model id > deployment default AGENT_HARNESS.
  // Fails closed on disabled harnesses or cross-family model/harness mismatches (never silently runs a different model family).
  const harnessPicked = await resolveRunHarness(prisma, {
    agentId: runAgent?.id ?? null,
    conversationHarness: requestedHarness,
    model: rawRequestedModel ?? runAgent?.model ?? null,
  })
  if (!harnessPicked.ok) {
    if (typeof conversationId === "string") await failPendingInterviewProcessing(conversationId, userId, workspaceId)
    const code =
      rawRequestedModel && !requestedHarness && harnessPicked.code === "HARNESS_DISABLED" && harnessPicked.source === "model"
        ? "INVALID_MODEL"
        : harnessPicked.code
    return Response.json({ error: harnessPicked.message, code }, { status: 400 })
  }
  const harness = harnessPicked.harness
  const requestedModel = parseRequestedTurnModel(rawRequestedModel, harness)
  if (!requestedModel.ok) {
    if (typeof conversationId === "string") await failPendingInterviewProcessing(conversationId, userId, workspaceId)
    return Response.json({ error: requestedModel.message, code: requestedModel.code }, { status: 400 })
  }
  const explicitModel = requestedModel.model

  // ── Rate + cost guardrail (Phase 5): cap turns/spend per user per day ───────
  const limit = await checkAgentUsageLimit(userId, { workspaceId, harness }).catch(async error => {
    if (typeof conversationId === "string") await failPendingInterviewProcessing(conversationId, userId, workspaceId)
    throw error
  })
  if (!limit.allowed) {
    if (typeof conversationId === "string") await failPendingInterviewProcessing(conversationId, userId, workspaceId)
    return new Response(limit.reason, { status: 429 })
  }

  // ── Resolve/verify the conversation (must belong to this user + workspace) ──
  let convo: { id: string } | null = null
  if (typeof conversationId === "string") {
    const access = await resolveConversationAccess(prisma, { conversationId, workspaceId, userId })
    if (access && isClosedToNewTurns(access)) return archivedConversationResponse()
    if (!access) {
      return new Response("Conversation not found or access denied.", { status: 404 })
    }
    convo = { id: conversationId }
    if (
      isAgentParticipationMode(body.agentMode) &&
      typeof (prisma.agentConversation as { update?: unknown })?.update === "function"
    ) {
      await prisma.agentConversation
        .update({
          where: { id: conversationId },
          data: { agentMode: body.agentMode, updatedAt: new Date() },
          select: { id: true },
        })
        .catch(() => {})
    }
  }
  // A new conversation targeted at an artifact joins the artifact's single revision conversation instead of starting a
  // parallel one (lib/artifact-revision-conversation.ts), so two agents never edit the same artifact at once.
  if (!convo && requestedTargetType === "ARTIFACT" && requestedTargetId) {
    const joined = await joinArtifactRevisionConversation(prisma, { workspaceId, userId, artifactId: requestedTargetId })
    if (joined instanceof Response) return joined
    convo = { id: joined }
  }
  if (!convo) {
    const cleanTitle = plainTextOf(message.trim()).slice(0, 80)
    const hasUnifiedMeta = Boolean(
      (requestedTargetType && requestedTargetId) || isConversationVisibility(body.visibility) || isAgentParticipationMode(body.agentMode),
    )
    if (hasUnifiedMeta) {
      try {
        convo = await prisma.agentConversation.create({
          data: {
            workspaceId,
            userId,
            title: cleanTitle,
            ...(requestedTargetType && requestedTargetId
              ? { targetType: requestedTargetType, targetId: requestedTargetId }
              : {}),
            ...(requestedVisibility ? { visibility: requestedVisibility } : {}),
            status: "OPEN",
            agentMode: effectiveAgentMode,
            source: "BROWSER",
            updatedAt: new Date(),
          },
          select: { id: true },
        })
      } catch {
        convo = await prisma.agentConversation.create({
          data: {
            workspaceId,
            userId,
            title: cleanTitle,
            updatedAt: new Date(),
          },
          select: { id: true },
        })
      }
    } else {
      convo = await prisma.agentConversation.create({
        data: {
          workspaceId,
          userId,
          title: cleanTitle,
          updatedAt: new Date(),
        },
        select: { id: true },
      })
    }
  }
  const conversationIdResolved = convo.id
  if (requestedTargetType && requestedTargetId && isConversationLinkTarget(requestedTargetType)) {
    await recordConversationLink(prisma, {
      conversationId: conversationIdResolved,
      workspaceId,
      entityType: requestedTargetType,
      entityId: requestedTargetId,
      kind: "MENTIONS",
    }).catch(() => {})
  }

  // ── Resolve the "Send to agent" hand-off, if any (turn 1 only) ──────────────
  // Never trust anything the client claims about the entity beyond its type/id
  // — re-resolve fresh, scoped to this workspace + user, server-side. A stale
  // or rejected entity degrades to no context block rather than failing the turn.
  let seedContextBlock: string | undefined
  if (seedContext) {
    const handoff = await resolveAgentHandoffContext({
      workspaceId: workspace.id,
      userId,
      entityType: seedContext.entityType,
      entityId: seedContext.entityId,
    })
    if (handoff) {
      seedContextBlock = handoff.promptBlock
    } else {
      console.warn(
        `[agent-turn] seedContext did not resolve (entityType=${seedContext.entityType}, entityId=${seedContext.entityId}); proceeding without it.`
      )
    }
  }

  // ── Runtime prerequisites ──────────────────────────────────────────────────
  let sandboxClass: "STANDARD" | "DEVELOPER" = "STANDARD"
  let snapshotId = await getGoldenSnapshotId().catch(async error => {
    await failPendingInterviewProcessing(conversationIdResolved, userId, workspaceId)
    throw error
  })
  if (!snapshotId) {
    await failPendingInterviewProcessing(conversationIdResolved, userId, workspaceId)
    return new Response(
      "Agent runtime is not initialized (no golden snapshot). Run POST /api/admin/rebuild-agent-snapshot.",
      { status: 503 }
    )
  }
  // HARNESS was resolved above (conversation override > agent.harness > model inference > AGENT_HARNESS fallback).
  // Only the Claude harness consults the model provider (AGENT_MODEL_PROVIDER); a Bedrock selection is ignored for
  // opencode and ACP harnesses. A workspace's own Anthropic key (BYOK, TASK-89) beats the platform key and forces the
  // Anthropic provider; absent one, the platform resolution is unchanged.
  const resolved = harness === "claude" ? await resolveWorkspaceAgentModel(prisma, workspaceId) : null
  if (resolved && !resolved.ok) {
    await failPendingInterviewProcessing(conversationIdResolved, userId, workspaceId)
    return new Response(resolved.message, { status: 500 })
  }
  // opencode requires the gateway credential; ACP harnesses resolve subscription auth (Docker) or gateway fallback.
  const acpAuth: ResolvedAcpAuth | null = isAcpHarness(harness) ? await resolveAcpHarnessAuth(harness, process.env) : null
  if (acpAuth && !acpAuth.ok) {
    await failPendingInterviewProcessing(conversationIdResolved, userId, workspaceId)
    return new Response(acpAuth.message, { status: acpAuth.code === "AUTH_REQUIRED" ? 503 : 400 })
  }
  const gatewayApiKey =
    harness === "opencode"
      ? await resolveGatewayCredential(process.env)
      : acpAuth?.ok
        ? acpAuth.gatewayApiKey
        : undefined
  if (harness === "opencode" && !gatewayApiKey) {
    await failPendingInterviewProcessing(conversationIdResolved, userId, workspaceId)
    return new Response("No AI Gateway credential available (set AI_GATEWAY_API_KEY, or enable Vercel OIDC) for AGENT_HARNESS=opencode.", { status: 500 })
  }

  // Detached or synchronous? Decided here, before the claim, because the claim's
  // lease has to cover however long the run is allowed to take: `scopedHandoff`
  // rejects every MCP tool call once the lease expires, so a four-minute lease on
  // a twenty-minute run would start failing the agent's own tool calls a quarter
  // of the way in.
  const detached = await agentRunsAvailable(prisma)
  const budgetMs = DEFAULT_AGENT_RUN_BUDGET_MS
  // Read-only subagent fan-out: default OFF, Claude harness and detached (durable, event-reporting) runs only. The spend ceiling is
  // the deployment cap limited by what this user may still spend today; if that cannot be read, the run simply has no subagents.
  const subagentPlan =
    detached && subagentsEnabled(process.env, harness)
      ? planSubagentRun({ env: process.env, harness, remainingUserUsd: await remainingAgentSpendUsd(userId, { workspaceId, harness }).catch(() => undefined), runBudgetMs: budgetMs })
      : undefined

  let interviewClaim: Awaited<ReturnType<typeof claimInterviewProcessing>> = null
  // Only linked interviews use handoff claims. Ordinary conversations keep their existing behavior.
  const linkedConversation = await prisma.agentConversation.findFirst({ where: { id: conversationIdResolved, userId, workspaceId }, select: { interviewProcessingJson: true } })
  const linkedState = parseProcessingState(linkedConversation?.interviewProcessingJson)
  // A named agent runs only ordinary conversations over background runs. Claim-scoped interview/handoff turns keep their
  // narrower built-in credential, and the synchronous fallback has no run row to prove an agent key against.
  // A DEFAULT agent never turns a working chat into an error: where a named agent cannot run (no background runs, or the
  // attribution migration is not applied) a default quietly yields to the built-in agent; only an explicit pick is refused.
  if (runAgent && !agentPickedExplicitly && (!detached || !(await agentRunAttributionAvailable(prisma)))) runAgent = null
  const explicitContinuation = body.continue === true && linkedState && !["PENDING", "RUNNING"].includes(processingStatus(linkedState))
  if (runAgent && !agentPickedExplicitly && linkedConversation?.interviewProcessingJson && !explicitContinuation) runAgent = null
  if (runAgent && !detached) {
    await failPendingInterviewProcessing(conversationIdResolved, userId, workspaceId)
    return Response.json({ error: "Running as a named agent needs background runs, which are not available yet.", code: "AGENT_RUN_UNAVAILABLE" }, { status: 503 })
  }
  if (runAgent && linkedConversation?.interviewProcessingJson && !explicitContinuation) {
    return Response.json({ error: "Interview processing cannot run as a named agent.", code: "AGENT_RUN_UNSUPPORTED" }, { status: 400 })
  }
  // The named agent's own caps (concurrent and daily runs), on top of the per-user limit above. A default agent is refused
  // too rather than quietly swapped for the built-in one: the user would otherwise get a different identity than the one
  // they were told would answer.
  if (runAgent) {
    const capped = await checkAgentRunCaps(prisma, runAgent.id)
    if (!capped.allowed) {
      await failPendingInterviewProcessing(conversationIdResolved, userId, workspaceId)
      return Response.json(agentCapReachedBody(capped), { status: 429 })
    }
  }
  // A named agent can run on the developer snapshot instead of the golden one (lib/agent-sandbox-class.ts). Refused, not downgraded.
  if (runAgent) {
    const picked = await resolveRunSnapshot(prisma, { workspaceId, agentId: runAgent.id })
    if (!picked.ok) {
      await failPendingInterviewProcessing(conversationIdResolved, userId, workspaceId)
      return Response.json({ error: picked.message, code: picked.code }, { status: 503 })
    }
    snapshotId = picked.snapshotId
    sandboxClass = picked.sandboxClass
  }
  const developer = { enabled: sandboxClass === "DEVELOPER", npmToken: developerNpmToken() }
  // Final now (a default agent may have yielded to the built-in one above): what the run really runs on, recorded on the run.
  const turnModel = effectiveTurnModel({ explicit: explicitModel, agentModel: runAgent?.model, harness })
  if (linkedConversation?.interviewProcessingJson && !explicitContinuation) {
    const leaseMs = detached ? budgetMs + RUN_INFRA_GRACE_MS : DEFAULT_INTERVIEW_CLAIM_LEASE_MS
    try { interviewClaim = await claimInterviewProcessing(conversationIdResolved, userId, workspaceId, body.retry === true, leaseMs) }
    catch { return new Response("Interview processing changed; reopen the conversation", { status: 409 }) }
    if (interviewClaim && !interviewClaim.claimed) return Response.json({ status: interviewClaim.state.status, receipt: interviewClaim.state.receipt ?? null }, { status: 409 })
    turnMessage = HANDOFF_POLICIES[handoffKind(interviewClaim!.state)].instruction(interviewClaim!.state)
  }

  try {
  // Persist the user message up front (survives a failed turn).
  // Who is in this conversation decides how it is labelled and who the message is
  // attributed to. Both degrade to the pre-sharing behaviour until migration 080 lands.
  const attribution = await loadConversationAttribution(prisma, { conversationId: conversationIdResolved, workspaceId })
  const authorData = await authorColumn(prisma, userId)
  // Files and workspace items the user attached to this message. Machine-driven (claimed) turns ignore them.
  const attached = interviewClaim?.claimed
    ? null
    : await resolveTurnAttachments({
        workspace,
        userId,
        contextItems: parseContextItems(body.contextItems),
        uploadRefs: parseUploadRefs(body.uploads),
      })
  // Google Drive links the user pasted as chips. Nothing is fetched here: the agent reads them through the
  // user's own Drive connection, and is told plainly when there is none. A shared agent never borrows its invoker's connectors; a personal agent run by its owner does.
  const googleRefs = interviewClaim?.claimed ? [] : parseGoogleResourceUrls(body.googleLinks)
  const driveConnected = googleRefs.length > 0 && (!runAgent || agentMayUseOwnerConnectors(runAgent, userId))
    ? (await listConnections(userId, trustedCompassBaseUrl().origin, prisma).catch(() => [] as Array<{ slug: string }>)).some(grant => grant.slug === GOOGLE_DRIVE_CONNECTOR_SLUG)
    : false
  const google = buildGoogleResourcesContext(googleRefs, { driveConnected })
  const attachedLabels = [...(attached?.labels ?? []), ...google.labels]
  if (attachedLabels.length) turnMessage = turnMessage + "\n\n[Attached: " + attachedLabels.join("; ") + "]"
  const savedMessage = await prisma.agentMessage.create({
    data: { conversationId: conversationIdResolved, role: "user", content: turnMessage, ...authorData },
    // Not the default RETURNING-everything: naming no columns would ask for author_user_id.
    select: { id: true },
  })
  if (!isNewConversationRequest) {
    await Promise.all([
      clearConversationPendingQuestions(prisma, { conversationId: conversationIdResolved }),
      cancelAllPendingConversationWakeups(prisma, { conversationId: conversationIdResolved }),
    ])
  }

  // Load recent history (excluding the just-added message is fine — it's the tail).
  const historyRows = await prisma.agentMessage.findMany({
    where: { conversationId: conversationIdResolved, ...(savedMessage?.id ? { id: { not: savedMessage.id } } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_HISTORY_MESSAGES,
    select: attribution.shared ? { role: true, content: true, authorUserId: true } : { role: true, content: true },
  })
  // Where the user is right now (agent rail only — the client sends `pageUrl` from the rail).
  // Unlike the seed context above this is re-resolved on EVERY turn, because the page changes
  // between turns, and it is never saved as a message. Machine-driven interview/handoff turns
  // are reproducible by design and ignore it. Resolution failure degrades to no block.
  const pageContextBlock = interviewClaim?.claimed
    ? undefined
    : (await resolveAgentPageContext({
        pageUrl: body.pageUrl,
        workspace: {
          id: workspace.id,
          orgSlug: workspace.organization.slug,
          workspaceSlug: workspace.slug,
          thinkingModel: workspace.thinkingModel,
          thinkingModelLabels: workspace.thinkingModelLabels,
        },
      }))?.promptBlock
  const turnContextBlock = [pageContextBlock, attached?.promptBlock, google.promptBlock].filter(Boolean).join("\n\n") || undefined
  const prompt = assemblePrompt(
    {
      id: workspace.id,
      name: workspace.name,
      orgSlug: workspace.organization.slug,
      workspaceSlug: workspace.slug,
    },
    historyRows.reverse(),
    turnMessage,
    seedContextBlock,
    attribution,
    userId,
    turnContextBlock
  )

  // Session resume. Handoff/interview turns never use
  // it: they are machine-driven, scoped to a claim, and must stay reproducible.
  // Every failure inside planAgentSession degrades to `enabled: false`, i.e. the
  // text prompt above — the turn is never worse off than before this feature.
  // A stored session from the other harness is not resumed (planAgentSession checks the tag).
  const sessionPlan = interviewClaim?.claimed
    ? ({ enabled: false } as const)
    : await planAgentSession({ prisma, conversationId: conversationIdResolved, workspaceId, currentMessageId: savedMessage.id, attribution, harness })
  const sessionFiles: { path: string; content: Buffer }[] = [...(attached?.files ?? [])]
  let turnPrompt = prompt
  let sessionEnv: { sessionId: string; mode: "new" | "resume" } | undefined
  if (sessionPlan.enabled) {
    if (sessionPlan.resume) {
      turnPrompt = buildResumePrompt(sessionPlan.resume.gap, turnMessage, attribution.shared ? attribution.labelFor(userId) : undefined, turnContextBlock)
      sessionFiles.push(
        { path: "session-in.jsonl.gz", content: Buffer.from(sessionPlan.resume.bytes) },
        { path: "fallback-prompt.txt", content: Buffer.from(prompt, "utf8") },
      )
      sessionEnv = { sessionId: sessionPlan.sessionId, mode: "resume" }
    } else {
      sessionEnv = { sessionId: sessionPlan.sessionId, mode: "new" }
    }
  }

  const attachments = await prisma.workspaceCapabilityPack.findMany({
    where: { workspaceId, enabled: true },
    include: { capabilityPackVersion: { include: { capabilityPack: true } } },
    orderBy: { createdAt: "asc" },
  })
  const activePacks: ActiveCapabilityPack[] = attachments.map((attachment) => ({
    packId: attachment.capabilityPackVersion.capabilityPack.packId,
    version: attachment.capabilityPackVersion.semanticVersion,
    commit: attachment.capabilityPackVersion.sourceCommit,
    digest: attachment.capabilityPackVersion.artifactSha256,
    pathname: attachment.capabilityPackVersion.artifactPathname,
    enabledSkills: JSON.parse(attachment.enabledSkillIds) as string[],
    manifestJson: attachment.capabilityPackVersion.manifestJson,
  }))

  // The origin the sandbox calls back to; the request origin unless the docker provider names an address its containers can reach.
  const mcpBaseUrl = sandboxAppOrigin(request.nextUrl.origin)
  const bypassSecret = process.env.MCP_BYPASS_SECRET

  // Third-party MCP servers this user has connected (ADR-0018). Resolved under
  // `trustedCompassBaseUrl().origin` rather than `request.nextUrl.origin` because
  // that is the origin the gateway itself resolves the grant under — a turn
  // reached via some other host must not silently see a different grant set.
  //
  // Failure is non-fatal on purpose: a connector lookup that throws must not cost
  // the user their turn, so it degrades to "no connectors" and the turn proceeds
  // exactly as it did before this feature existed.
  const connectedGrants = await listConnections(userId, trustedCompassBaseUrl().origin, prisma).catch(error => {
    console.error("[agent-turn] could not list connected MCP connectors", error)
    return [] as Array<{ slug: string; scope: string }>
  })
  // A shared agent never borrows its invoker's connected third-party accounts. A personal agent run by its owner is the
  // owner acting through their own agent, so it does (the gateway re-checks this against the live chat run).
  const connectorSlugs = runAgent && !agentMayUseOwnerConnectors(runAgent, userId) ? [] : connectedGrants.map(grant => grant.slug)
  const connectorScopes = Object.fromEntries(connectedGrants.map(grant => [grant.slug, grant.scope]))
  const connectors = connectorSlugs
    .map(slug => connectorDefinition(slug))
    .filter((definition): definition is NonNullable<typeof definition> => definition !== null)
  const entryScript = readEntryScript(harness)
  const entryModules = readEntryModules(harness)

  // Hoisted above both paths: the MCP key's scope, the run's `claimId`, and the
  // synchronous path's audit redaction all key off the same claim.
  const scope = interviewClaim?.claimed
    ? { scopeConversationId: conversationIdResolved, scopeClaimId: interviewClaim.state.claimId! }
    : undefined

  // ── Detached path ────────────────────────────────────────────────
  //
  // Everything this branch does, it does *before* returning: prepare packs,
  // create the run row, mint the key, boot the sandbox, start the command. What
  // it deliberately does not do is read a single line of stdout or stop anything.
  // The sandbox now reports to /api/internal/agent/runs/:runId/events on its own
  // schedule, and `finalizeAgentRun` — reached either by the worker's terminal
  // event or by the sweeper — owns the cleanup that used to live in a `finally`
  // that only ran while a browser stayed connected.
  if (detached) {
    const preparedPacks = await prepareCapabilityPacksForTurn(activePacks, {
      get: (pathname) => getCapabilityPackArtifactStorage().get(pathname),
    })
    const orchestratorAppendix = await getOrchestratorSkillAppendixForConversation(prisma, {
      workspaceId,
      userId,
      conversationId: conversationIdResolved,
    }).catch(() => null)
    const systemPromptAppendices = [
      ...preparedPacks.systemPromptAppendices,
      ...(orchestratorAppendix ? [orchestratorAppendix] : []),
    ]
    const kind: AgentRunKind = interviewClaim?.claimed ? handoffKind(interviewClaim.state) : "CHAT"

    // Pack provenance is an argument to run creation, not something stamped on
    // afterwards: the audit rows derived from this run's events read it off the
    // row, and those can start landing before this request has even returned.
    let created: Awaited<ReturnType<typeof createAgentRun>>
    try {
      created = await createAgentRun({
        prisma,
        conversationId: conversationIdResolved,
        workspaceId,
        userId,
        agentId: runAgent?.id ?? null,
        invokedByUserId: userId,
        model: turnModel,
        kind,
        claimId: scope?.scopeClaimId ?? null,
        packProvenance: preparedPacks.provenanceJson,
        budgetMs,
      })
    } catch (error) {
      // RUN_IN_FLIGHT is the common one and it is a 409, not a 500 — a second tab
      // hitting send while the first tab's run is still going should be told that,
      // not handed a generic failure.
      if (error instanceof AgentRunError) {
        if (scope) await finishInterviewProcessing(conversationIdResolved, scope.scopeClaimId, false).catch(() => {})
        return Response.json({ error: error.message, code: error.code }, { status: error.status })
      }
      throw error
    }
    const { run, workerToken, sandboxName } = created
    // One log line per run naming which credential pays for it (a closed label, never the key). Search "agent-run credential source".
    logAgentRunCredentialSource({ runId: run.id, workspaceId, source: agentRunCredentialSource({ harness, model: resolved?.ok ? resolved : undefined }) })

    let apiKeyId: string | undefined
    let launchReservation: string | null = null
    let launchMayBeInFlight = false
    try {
      // The key and the sandbox both have to outlive `deadlineAt`, or a run that
      // finishes in its last second loses its tool access mid-sentence. The
      // sandbox gets a wider margin still, so the platform's own timeout is the
      // last line of defense rather than the first.
      const minted = await mintAgentMcpKey(
        userId,
        workspaceId,
        scope,
        new Date(run.deadlineAt.getTime() + RUN_INFRA_GRACE_MS),
        { agentId: runAgent?.id ?? null },
      )
      apiKeyId = minted.apiKeyId
      // An agent-scoped key is honoured only while a live run names it, so the run must name it before the sandbox exists.
      if (runAgent && !(await attachAgentRunKey({ prisma, runId: run.id, apiKeyId }))) throw new Error("agent run ended before its key could be attached")
      // A named agent may commit as a configured identity (migration 111); otherwise the sandbox keeps the bot author.
      const githubConfig = await readWorkspaceAgentGithub(prisma, workspaceId)
      const githubEnv = { ...(await mintAgentGithubEnv(githubConfig.repos, githubConfig.access)), ...(runAgent ? gitAuthorEnv(await readAgentGitAuthor(prisma, runAgent.id)) : {}) }
      // Bash + GitHub only when the docs tree will be materialized (same condition as docMaterial below). Every sandbox, shell or not, is created with a deny-by-default
      // egress allowlist, so there is never a moment where the agent can run with open egress.
      const githubShell = githubShellEnabled({ githubEnv, harness, docs: !scope && harness === "claude", developer: developer.enabled })
      const networkPolicy = turnEgressPolicy({ mcpBaseUrl, model: resolved?.ok ? resolved : undefined, githubShell, developer: developer.enabled, opencode: harness === "opencode" || harness === "opencode-acp" })
      // Interactive chat turns of the claude harness share one sandbox per conversation (kill switch AGENT_SANDBOX_REUSE=0).
      // Everything else keeps its own sandbox named for the run. DEVELOPER-class agents reuse too (their clones and
      // node_modules are the point), but under their own name so a persisted disk is never resumed under a different class
      // (different snapshot, egress policy, npm token).
      const reuseSandbox =
        agentSandboxReuseEnabled() &&
        kind === "CHAT" &&
        (harness === "claude" || (isAcpHarness(harness) && sandboxProviderId() === "docker")) &&
        !scope
      const runSandboxName = reuseSandbox ? agentConversationSandboxName(conversationIdResolved, { developer: developer.enabled }) : sandboxName
      // ADR 0019: materialize the doc tree and hand the sandbox a host-signed
      // manifest of what it was shown. This request will be gone before the agent
      // finishes, so the manifest is what lets the sandbox's own post-turn call to
      // /api/internal/agent/runs/:runId/docs be reconciled without any server-side
      // baseline storage. Skipped for claim-scoped runs (see buildAgentEnv).
      // Non-Claude harnesses use Compass MCP tools for docs (no materialized tree).
      const docMaterial = scope || harness !== "claude" ? undefined : await materializeDocTree(workspaceId)
      const manifestFiles = docMaterial
        ? [{ path: DOC_MANIFEST_FILE, content: JSON.stringify(signDocManifest(run.id, workspaceId, docMaterial.baseline)) }]
        : []
      let sandbox: Awaited<ReturnType<typeof bootSandboxFromSnapshot>>
      if (!reuseSandbox) {
        sandbox = await bootSandboxFromSnapshot(snapshotId, {
          timeoutMs: budgetMs + 2 * RUN_INFRA_GRACE_MS,
          name: sandboxName,
          tags: { runId: run.id, workspaceId },
          ...(networkPolicy ? { networkPolicy } : {}),
        })
      } else {
        const previous = await findPreviousRunForSandboxReuse(prisma, conversationIdResolved, run.id)
        launchReservation = await reservePersistentSandboxLaunch(prisma, conversationIdResolved, run.id, runSandboxName)
        if (!launchReservation || !(await dispatchPersistentSandboxLaunch(prisma, conversationIdResolved, run.id, runSandboxName, launchReservation))) {
          throw new Error("The persistent sandbox launch could not be reserved")
        }
        launchMayBeInFlight = true
        const requiredMs = budgetMs + 2 * RUN_INFRA_GRACE_MS
        const profile = sandboxNetworkProfile(networkPolicy)
        const acquired = await acquireConversationSandbox({
          name: runSandboxName,
          snapshotId,
          profile,
          previous,
          requiredMs,
          // A cold boot also has to outlive the idle window the next turn may reuse it in.
          boot: { timeoutMs: requiredMs + AGENT_SANDBOX_IDLE_MS, tags: { runId: run.id, workspaceId, snapshotId, profile }, networkPolicy },
        })
        sandbox = acquired.sandbox
      }
      await sandbox.writeFiles([
        { path: "entry.ts", content: entryScript },
        ...entryModules,
        ...(docMaterial?.files ?? []),
        ...manifestFiles,
        ...sessionFiles,
        // Pack plugin dirs are Claude SDK plugins; non-Claude harnesses get pack skills via the system prompt only.
        ...(harness === "claude" ? preparedPacks.files : []),
      ])
      if (acpAuth?.ok) {
        await seedAcpAuthIntoSandbox(sandbox, acpAuth)
      }
      // Never awaited, by design. `timeoutMs` is enforced sandbox-side, so the
      // command is bounded whether or not anyone is listening.
      const command = await sandbox.runCommand({
        cmd: "node",
        args: ["entry.ts"],
        env: buildAgentEnv({
          harness,
          model: resolved?.ok ? resolved : undefined,
          gatewayApiKey,
          connectors,
          connectorScopes,
          mcpBaseUrl,
          mcpToken: minted.token,
          prompt: turnPrompt,
          session: sessionEnv,
          workspaceId: workspace.id,
          systemPromptAppendices,
          pluginPaths: preparedPacks.pluginPaths,
          skillIds: preparedPacks.skillIds,
          bypassSecret,
          run: { runId: run.id, workerToken, budgetMs },
          shared: attribution.shared,
          docs: Boolean(docMaterial),
          agent: runAgent ? { name: runAgent.name, instructions: runAgent.instructions ?? null, model: agentModelForHarness(runAgent.model, harness) } : undefined,
          modelOverride: explicitModel,
          githubEnv,
          developer,
          subagents: subagentPlan,
        }),
        detached: true,
        timeoutMs: budgetMs,
      })
      launchMayBeInFlight = false
      if (launchReservation) {
        await releasePersistentSandboxLaunch(prisma, conversationIdResolved, launchReservation)
        launchReservation = null
      }
      // QUEUED → RUNNING only now: before this, there was nothing to revoke or
      // stop, and a run that dies short of here is collected off `statusChangedAt`.
      await markAgentRunStarted({ prisma, runId: run.id, apiKeyId, sandboxName: runSandboxName })
      const watchStartup = () =>
        watchDetachedRunStartup({ prisma, runId: run.id, command }).catch((watchError) => {
          console.warn("[agent-turn] bootstrap startup watch failed", {
            runId: run.id,
            error: watchError instanceof Error ? watchError.message : String(watchError),
          })
        })
      try {
        after(watchStartup)
      } catch {
        void watchStartup()
      }
      // Experimental run channel (AGENT_RUN_CHANNEL=1): this container also reads the run's events over a WebSocket it opens to the
      // sandbox. Needs the flag AND a provider handle that can host a run server; the Vercel handle has none, so nothing starts there.
      if (shouldStartRunChannel(sandbox)) startRunChannel(run.id)
    } catch (error) {
      const imageMissing = error instanceof DockerSandboxImageMissingError
      if (launchReservation && (!launchMayBeInFlight || imageMissing || (error instanceof Error && error.name === PERSISTENT_SANDBOX_LOOKUP_FAILED))) {
        await releasePersistentSandboxLaunch(prisma, conversationIdResolved, launchReservation).catch((releaseError) => {
          console.error("[agent-turn] launch reservation release failed", { runId: run.id, releaseError })
        })
      }
      console.error("[agent-turn] detached run failed to start", { runId: run.id, persistentSandboxReserved: Boolean(launchReservation), error })
      // `apiKeyId` is not on the row yet, so finalize's own revocation cannot see
      // it — revoke here, then let finalize write the failure transcript, release
      // the interview claim, and stop the sandbox by its derived name.
      if (apiKeyId) await revokeAgentMcpKey(apiKeyId)
      await finalizeAgentRun({
        prisma,
        runId: run.id,
        status: "FAILED",
        error: imageMissing ? error.message : "The agent run could not start.",
        errorCode: imageMissing ? error.code : "RUN_START_FAILED",
      }).catch(() => {})
      if (imageMissing) {
        return Response.json({ error: error.message, code: error.code }, { status: error.status })
      }
      return new Response("Agent request could not start; retry from the conversation", { status: 500 })
    }

    return Response.json(
      {
        runId: run.id,
        conversationId: conversationIdResolved,
        status: "RUNNING",
        deadlineAt: run.deadlineAt.toISOString(),
      },
      { status: 202, headers: { "cache-control": "no-store" } }
    )
  }

  const encoder = new TextEncoder()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sse = (event: string, data: unknown) => {
        try { controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) } catch { /* Persist results even when the browser disconnects. */ }
      }

      let apiKeyId: string | undefined
      const abort = new AbortController()
      const deadline = Date.now() + 240_000
      const step = <T>(fn: () => Promise<T>) => analysisStep(fn, deadline, abort)
      let sandbox: Awaited<ReturnType<typeof bootSandboxFromSnapshot>> | undefined
      let assistantText: string | undefined
      let endedSessionId: string | undefined
      let successful = false
      let packProvenance = "[]"
      const auditRows: { toolName: string; argsSummary: string | null }[] = []
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let usage: any
      let docState: DocFinalState | undefined
      let rejectedDocFiles = 0
      let baseline: DocBaselineEntry[] = []
      const turnId = randomUUID()

      try {
        const minted = await analysisStep(() => mintAgentMcpKey(userId, workspaceId, scope), deadline, abort, late => revokeAgentMcpKey(late.apiKeyId))
        apiKeyId = minted.apiKeyId
        const token = minted.token
        const githubConfig = await readWorkspaceAgentGithub(prisma, workspaceId)
        const githubEnv = await mintAgentGithubEnv(githubConfig.repos, githubConfig.access)
        const preparedPacks = await step(() => prepareCapabilityPacksForTurn(activePacks, { get: (pathname) => getCapabilityPackArtifactStorage().get(pathname) }))
        packProvenance = preparedPacks.provenanceJson
        sse("status", { phase: "booting", conversationId: conversationIdResolved })
        const githubShell = githubShellEnabled({ githubEnv, harness, docs: !scope && harness === "claude", developer: developer.enabled })
        sandbox = await analysisStep(() => bootSandboxFromSnapshot(snapshotId, { networkPolicy: turnEgressPolicy({ mcpBaseUrl, model: resolved?.ok ? resolved : undefined, githubShell, developer: developer.enabled, opencode: harness === "opencode" || harness === "opencode-acp" }) }), deadline, abort, async late => { await analysisStep(() => late.stop(), Date.now() + 5_000, new AbortController()) })

        // ADR 0019 §2.4: read the doc tree's current state BEFORE writing
        // anything into the sandbox, so the baseline this turn reconciles
        // against reflects exactly what the agent was shown, not a state a
        // concurrent human edit could have already moved past. Not for
        // claim-scoped runs (see buildAgentEnv).
        const docMaterial = scope || harness !== "claude" ? undefined : await step(() => materializeDocTree(workspaceId))
        baseline = docMaterial?.baseline ?? []

        await step(() => sandbox!.writeFiles([{ path: "entry.ts", content: entryScript }, ...entryModules, ...(docMaterial?.files ?? []), ...sessionFiles, ...(harness === "claude" ? preparedPacks.files : [])]))
        if (acpAuth?.ok) {
          await step(() => seedAcpAuthIntoSandbox(sandbox!, acpAuth))
        }
        sse("status", { phase: "running" })

        const run = await step(() => sandbox!.runCommand({
          cmd: "node",
          args: ["entry.ts"],
          // No `run`: without AGENT_RUN_ID/AGENT_RUN_TOKEN the entry script skips
          // the callback channel entirely and stdout is its only product, which is
          // exactly what this path drains below.
          env: buildAgentEnv({
            harness,
            model: resolved?.ok ? resolved : undefined,
            gatewayApiKey,
            connectors,
            connectorScopes,
            mcpBaseUrl,
            mcpToken: token,
            prompt: turnPrompt,
            session: sessionEnv,
            workspaceId: workspace.id,
            systemPromptAppendices: preparedPacks.systemPromptAppendices,
            pluginPaths: preparedPacks.pluginPaths,
            skillIds: preparedPacks.skillIds,
            bypassSecret,
            shared: attribution.shared,
            docs: Boolean(docMaterial),
            modelOverride: explicitModel,
            githubEnv,
            developer,
          }),
          detached: true,
          timeoutMs: 4 * 60_000,
        }))

        // The entry script writes one JSON object per line, prefixed with a
        // kind. Stdout may arrive in partial chunks, so buffer and split on \n.
        // Accumulate the agent's mutation tool calls for the audit log (Phase 5).
        //
        // Stderr is captured rather than dropped, and folded into whichever
        // error this turn ends up throwing — see lib/agent-sandbox-stderr.ts for
        // why it is buffered instead of treated as a failure signal on arrival.
        let buffer = ""
        const stderr = new BoundedStderr()
        const logs = run.logs()[Symbol.asyncIterator]()
        while (true) {
          const entry = await step(() => logs.next())
          if (entry.done) break
          const log = entry.value
          if (log.stream === "stderr") {
            stderr.push(log.data)
            continue
          }
          if (log.stream !== "stdout") continue
          buffer += log.data
          if (buffer.length > 1_000_000) throw new Error("Agent event exceeded the transport limit")
          let nl: number
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).trim()
            buffer = buffer.slice(nl + 1)
            if (!line) continue
            const sp = line.indexOf(" ")
            const kind = sp === -1 ? line : line.slice(0, sp)
            const rest = sp === -1 ? "" : line.slice(sp + 1)
            if (kind === "AGENT_EVENT") {
              try {
                const parsed = JSON.parse(rest)
                sse("agent", parsed)
                // Record mutating tool calls (tool_use blocks in assistant messages).
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const content = (parsed?.message?.message?.content ?? []) as any[]
                if (Array.isArray(content)) {
                  for (const block of content) {
                    if (block?.type === "tool_use" && typeof block.name === "string" && isMutationTool(block.name)) {
                      auditRows.push({
                        toolName: bareToolName(block.name),
                        argsSummary: scope ? null : block.input ? JSON.stringify(block.input).slice(0, 1000) : null,
                      })
                    }
                  }
                }
              } catch {
                /* ignore malformed intermediate line */
              }
            } else if (kind === "AGENT_DOC_STATE") {
              // Parsed but not acted on until the process exits cleanly below
              // -- reconciling against a doc state from a process that then
              // fails would apply mutations the agent's own turn never
              // actually completed.
              try {
                // Untrusted stdout from a sandbox running agent-controlled code: same
                // path validation as the detached callback, and fail closed on `incomplete`.
                const coerced = coerceFinalState(JSON.parse(rest))
                docState = coerced.state
                rejectedDocFiles = coerced.rejectedFiles
              } catch {
                /* malformed AGENT_DOC_STATE -- reconciliation below skips a doc tree it never received */
              }
            } else if (kind === "AGENT_RESULT") {
              const parsed = JSON.parse(rest)
              assistantText = parsed.text
              usage = parsed.usage
            } else if (kind === "AGENT_SESSION") {
              try {
                const parsed = JSON.parse(rest)
                if (isSessionUuid(parsed?.sessionId)) endedSessionId = parsed.sessionId
              } catch { /* a missing session id only costs the next turn its memory */ }
            } else if (kind === "AGENT_ERROR") {
              throw new Error(stderr.toMessage(JSON.parse(rest).message ?? "agent error"))
            }
          }
        }
        const result = await step(() => run.wait())
        if (result.exitCode !== 0 || assistantText === undefined) {
          throw new Error(stderr.toMessage(`agent process exited with code ${result.exitCode}`))
        }

        // ADR 0019 §2.4: reconcile the sandbox's final doc tree against the
        // baseline captured before the turn ran. Best-effort on purpose: a
        // reconciliation failure must not turn an otherwise-successful agent
        // response into a reported turn failure -- the user still gets their
        // answer, with a note that doc changes may not have saved, rather
        // than losing the whole response to an unrelated persistence bug.
        if (docState) {
          try {
            const { notices } = await step(() => reconcileAgentDocs(workspaceId, turnId, baseline, docState!, "Compass Agent"))
            if (rejectedDocFiles > 0) notices.push(`${rejectedDocFiles} doc file${rejectedDocFiles === 1 ? " was" : "s were"} not saved because the name or content was not valid.`)
            if (notices.length > 0) assistantText = `${assistantText}\n\n${notices.join("\n")}`
          } catch (reconcileError) {
            console.error("[agent-turn] doc reconciliation failed", reconcileError)
            assistantText = `${assistantText}\n\n(Some doc changes from this turn may not have saved -- please check the affected docs.)`
          }
        }

        // Persist the assistant message + usage; bump the conversation.
        await prisma.agentMessage.create({
          data: {
            conversationId: conversationIdResolved,
            role: "assistant",
            content: assistantText ?? "",
            model: turnModel,
            inputTokens: usage?.usage?.input_tokens ?? null,
            outputTokens: usage?.usage?.output_tokens ?? null,
            numTurns: usage?.numTurns ?? null,
            costUsd: usage?.totalCostUsd ?? null,
            durationMs: usage?.durationMs ?? null,
            packProvenance,
            // Usage is charged to whoever asked, not to the conversation's owner.
            ...authorData,
          },
          select: { id: true },
        })
        const nowDone = new Date()
        const derivedSummary = deriveConversationSummary(assistantText)
        const derivedPrUrl = extractLatestPrUrl(assistantText)
        try {
          await prisma.agentConversation.update({
            where: { id: conversationIdResolved },
            data: {
              updatedAt: nowDone,
              ...(derivedSummary ? { summary: derivedSummary } : {}),
              ...(derivedPrUrl ? { prUrl: derivedPrUrl } : {}),
            },
            select: { id: true },
          })
        } catch (updateErr) {
          if (typeof updateErr !== "object" || updateErr === null || !("code" in updateErr) || (updateErr as { code?: unknown }).code !== "P2022") {
            throw updateErr
          }
          await prisma.agentConversation.update({
            where: { id: conversationIdResolved },
            data: { updatedAt: nowDone },
            select: { id: true },
          })
        }

        // Hand the finished transcript to the store BEFORE telling the browser the
        // turn is over, so an immediate follow-up resumes it. Never fatal: the next
        // turn simply falls back to text replay.
        if (sessionEnv && endedSessionId) {
          try {
            const bytes = await step(() => sandbox!.readFileToBuffer({ path: "session-out.jsonl.gz" }))
            if (bytes) {
              await commitAgentSession({
                prisma,
                conversationId: conversationIdResolved,
                workspaceId,
                sessionId: endedSessionId,
                throughMessageId: savedMessage.id,
                bytes,
                harness,
              })
            }
          } catch (error) {
            console.warn("[agent-turn] could not save the agent session", error instanceof Error ? error.message : error)
          }
        }

        sse("result", { text: assistantText ?? "", usage, conversationId: conversationIdResolved })
        successful = true
      } catch (err) {
        if (scope) reportPmAgentFailure(conversationIdResolved, scope.scopeClaimId, "execute", err)
        const message = scope ? HANDOFF_POLICIES[handoffKind(interviewClaim!.state)].failureMessage : err instanceof Error ? err.message : String(err)
        try {
          await prisma.agentMessage.create({
            data: { conversationId: conversationIdResolved, role: "assistant", content: `Agent turn failed: ${message}`, packProvenance, ...authorData },
            select: { id: true },
          })
          await prisma.agentConversation.update({ where: { id: conversationIdResolved }, data: { updatedAt: new Date() } })
        } catch { /* failure history is best-effort; cleanup and audit still run */ }
        sse("error", { message })
      } finally {
        if (scope) await finishInterviewProcessing(conversationIdResolved, scope.scopeClaimId, successful).catch(() => {})
        if (auditRows.length > 0) {
          try {
            await prisma.agentAuditLog.createMany({
              data: auditRows.map((row) => ({ userId, workspaceId, conversationId: conversationIdResolved, toolName: row.toolName, argsSummary: row.argsSummary, packProvenance })),
            })
          } catch { /* cleanup must not be blocked by audit persistence failure */ }
        }
        if (sandbox) {
          if (isAcpHarness(harness) && acpAuth?.ok && acpAuth.mode === "subscription") {
            try {
              await syncRefreshedAcpAuthFromSandbox({ sandbox, harness, seedSha256: acpAuth.seedSha256 })
            } catch {
              /* best-effort */
            }
          }
          try {
            await analysisStep(() => sandbox!.stop(), Date.now() + 5_000, new AbortController())
          } catch {
            /* best-effort */
          }
        }
        if (apiKeyId) await revokeAgentMcpKey(apiKeyId)
        sse("done", {})
        try { controller.close() } catch { /* disconnected */ }
      }
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
    },
  })
  } catch (error) {
    console.error("[agent-turn] request failed before the run could start", error)
    if (interviewClaim?.claimed) {
      reportPmAgentFailure(conversationIdResolved, interviewClaim.state.claimId!, "prepare", error)
      await finishInterviewProcessing(conversationIdResolved, interviewClaim.state.claimId!).catch(() => {})
    }
    return new Response("Agent request could not start; retry from the conversation", { status: 500 })
  }
}
