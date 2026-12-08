/**
 * Starting a queued agent run's sandbox, with no HTTP request in sight.
 *
 * The turn route (a person typing in chat) boots its own sandbox inline. A run started by an assignment, a mention
 * (lib/agent-task-trigger.ts), a scheduled wake-up, or a deadline-parked question answer (lib/agent-continuation-run.ts)
 * has no streaming chat request to ride on, so the same steps live here:
 *
 *   1. prepare the capability packs, record their provenance on the run;
 *   2. mint the MCP key and attach it to the run BEFORE the sandbox exists, because an agent key is honoured only
 *      while a live run names it (lib/agent-run-identity.ts), so the agent's very first tool call must find one;
 *   3. boot (or reuse/resume the conversation sandbox), write the entry files, start the command detached;
 *   4. only then QUEUED -> RUNNING.
 *
 * A failure at any step revokes the key and finalizes the run FAILED, which writes the failure into the conversation: the
 * caller was told "started", so a start that does not happen has to leave a visible trace, not a silent QUEUED row.
 */
import { after } from "next/server"
import type { AppPrismaClient } from "@/lib/db"
import { bootSandboxFromSnapshot, stopSandboxByName } from "@/lib/agent-sandbox"
import {
  dispatchPersistentSandboxLaunch,
  PERSISTENT_SANDBOX_LOOKUP_FAILED,
  releasePersistentSandboxLaunch,
  reservePersistentSandboxLaunch,
} from "@/lib/agent-sandbox-fence"
import { AGENT_SANDBOX_IDLE_MS, agentSandboxReuseEnabled, sandboxNetworkProfile } from "@/lib/agent-sandbox-reuse"
import { agentModelForHarness, type AgentHarness } from "@/lib/agent-harness"
import { isAcpHarness } from "@/lib/agent-acp-profiles"
import { seedAcpAuthIntoSandbox, type ResolvedAcpAuth } from "@/lib/agent-acp-auth"
import { sandboxProviderId } from "@/lib/sandbox-provider-select"
import { mintAgentMcpKey, revokeAgentMcpKey } from "@/lib/agent-mcp-key"
import { getCapabilityPackArtifactStorage } from "@/lib/artifact-storage"
import { prepareCapabilityPacksForTurn, type ActiveCapabilityPack } from "@/lib/capability-pack-runtime"
import {
  agentConversationSandboxName,
  attachAgentRunKey,
  finalizeAgentRun,
  findPreviousRunForSandboxReuse,
  markAgentRunStarted,
} from "@/lib/agent-runs"
import { effectiveTurnModel } from "@/lib/agent-turn-model"
import { buildAgentEnv, readEntryModules, readEntryScript, RUN_INFRA_GRACE_MS } from "@/lib/agent-run-sandbox"
import { githubShellEnabled, turnEgressPolicy } from "@/lib/agent-github-access"
import * as docFs from "@/lib/doc-fs"
import type { DocBaselineEntry } from "@/lib/agent-doc-reconciliation"
import { selectMaterializable } from "@/lib/agent-doc-materialize"
import { DOC_MANIFEST_FILE, signDocManifest } from "@/lib/agent-doc-manifest"
import type { AgentRecord } from "@/lib/agent-ownership"
import type { ResolvedAgentModel } from "@/lib/agent-model"
import { getOrchestratorSkillAppendixForConversation } from "@/lib/orchestrator/skill"
import { watchDetachedRunStartup } from "@/lib/agent-run-bootstrap-watch"

export type LaunchContext = {
  prisma: AppPrismaClient
  run: { id: string; deadlineAt: Date }
  workerToken: string
  sandboxName: string
  /** The human who started the run: the key's user, and the one run-attributed usage is charged to. */
  userId: string
  workspace: { id: string }
  /** Optional conversationId used to resolve orchestrator skill injection when `reuseConversationSandbox` is omitted. */
  conversationId?: string
  /** Optional extra system prompt appendices merged after capability pack skills and before orchestrator skills. */
  systemPromptAppendices?: string[]
  /** Null/omitted for the built-in Compass Agent; populated when running as a named Cloud Agent. */
  agent?: Pick<AgentRecord, "id" | "name" | "instructions" | "model"> | null
  /** Complete text prompt (or resume delta prompt when `session` is provided). */
  prompt: string
  snapshotId: string
  harness: AgentHarness
  /** Optional explicit per-turn model override (e.g. preserved from the originating run). */
  modelOverride?: string | null
  /** Resolved model provider + credential; required for the Claude harness. */
  model?: Extract<ResolvedAgentModel, { ok: true }>
  gatewayApiKey?: string
  acpAuth?: Extract<ResolvedAcpAuth, { ok: true }> | null
  budgetMs: number
  mcpBaseUrl: string
  bypassSecret?: string
  /** Optional Agent SDK session continuity metadata (`session-in.jsonl.gz` passed via `extraFiles`). */
  session?: { sessionId: string; mode: "new" | "resume" }
  /** Additional per-turn sandbox files (e.g. `session-in.jsonl.gz` and `fallback-prompt.txt`). */
  extraFiles?: { path: string; content: Buffer | string }[]
  /** Shared multi-participant conversation flag forwarded to `buildAgentEnv`. */
  shared?: boolean
  /** Materialize the workspace doc tree so continuation turns see & reconcile `_doc.md` files. */
  docs?: boolean
  githubEnv?: Record<string, string> | null
  developer?: { enabled: boolean; npmToken?: string }
  /** Opt-in persistent conversation sandbox reuse (warm hit inside idle window, or disk resume). */
  reuseConversationSandbox?: { conversationId: string; developer: boolean }
}

async function activePacksFor(prisma: AppPrismaClient, workspaceId: string): Promise<ActiveCapabilityPack[]> {
  const attachments = await prisma.workspaceCapabilityPack.findMany({
    where: { workspaceId, enabled: true },
    include: { capabilityPackVersion: { include: { capabilityPack: true } } },
    orderBy: { createdAt: "asc" },
  })
  return attachments.map((attachment) => ({
    packId: attachment.capabilityPackVersion.capabilityPack.packId,
    version: attachment.capabilityPackVersion.semanticVersion,
    commit: attachment.capabilityPackVersion.sourceCommit,
    digest: attachment.capabilityPackVersion.artifactSha256,
    pathname: attachment.capabilityPackVersion.artifactPathname,
    enabledSkills: JSON.parse(attachment.enabledSkillIds) as string[],
    manifestJson: attachment.capabilityPackVersion.manifestJson,
  }))
}

async function materializeLaunchDocTree(workspaceId: string): Promise<{
  baseline: DocBaselineEntry[]
  files: { path: string; content: string }[]
}> {
  const nodes = await docFs.listPaths(workspaceId)
  const read: (DocBaselineEntry & { content: string })[] = []
  for (const node of nodes) {
    const doc = await docFs.readDocById(workspaceId, node.docId)
    if (!doc) continue
    read.push({ path: node.path, docId: doc.docId, revision: doc.revision, content: doc.content })
  }
  const { included } = selectMaterializable(read)
  return {
    baseline: included.map((entry) => ({ path: entry.path, docId: entry.docId, revision: entry.revision, content: entry.content })),
    files: included.map((entry) => ({ path: `docs/${entry.path}/_doc.md`, content: entry.content })),
  }
}

/** Boots the sandbox for a QUEUED run. Never throws: a failed start finalizes the run FAILED and resolves `started: false`. */
export async function launchQueuedAgentRun(ctx: LaunchContext): Promise<{ started: boolean }> {
  const { prisma, run } = ctx
  let apiKeyId: string | undefined
  let launchReservation: string | null = null
  let launchMayBeInFlight = false
  try {
    const preparedPacks = await prepareCapabilityPacksForTurn(await activePacksFor(prisma, ctx.workspace.id), {
      get: (pathname) => getCapabilityPackArtifactStorage().get(pathname),
    })
    const targetConversationId = ctx.conversationId ?? ctx.reuseConversationSandbox?.conversationId
    const orchestratorAppendix = targetConversationId
      ? await getOrchestratorSkillAppendixForConversation(prisma, {
          workspaceId: ctx.workspace.id,
          userId: ctx.userId,
          conversationId: targetConversationId,
        }).catch(() => null)
      : null
    const systemPromptAppendices = [
      ...preparedPacks.systemPromptAppendices,
      ...(ctx.systemPromptAppendices ?? []),
      ...(orchestratorAppendix ? [orchestratorAppendix] : []),
    ]
    // Stamped before the sandbox exists, so no audit row derived from this run's events can read an empty provenance.
    await prisma.agentRun.update({
      where: { id: run.id },
      data: {
        packProvenance: preparedPacks.provenanceJson,
        model: effectiveTurnModel({ explicit: ctx.modelOverride ?? null, agentModel: ctx.agent?.model, harness: ctx.harness }).slice(0, 100),
        updatedAt: new Date(),
      },
      select: { id: true },
    })

    const minted = await mintAgentMcpKey(
      ctx.userId,
      ctx.workspace.id,
      undefined,
      new Date(run.deadlineAt.getTime() + RUN_INFRA_GRACE_MS),
      { agentId: ctx.agent?.id ?? null },
    )
    apiKeyId = minted.apiKeyId
    if (!(await attachAgentRunKey({ prisma, runId: run.id, apiKeyId }))) {
      throw new Error("agent run ended before its key could be attached")
    }

    const materializeDocs = Boolean(ctx.docs) && ctx.harness === "claude"
    const githubShell = githubShellEnabled({
      githubEnv: ctx.githubEnv ?? undefined,
      harness: ctx.harness,
      docs: materializeDocs,
      developer: Boolean(ctx.developer?.enabled),
    })
    // Always a policy, shell or not: queued runs (assignments, mentions, continuations) must not boot with the platform default of open egress.
    const networkPolicy = turnEgressPolicy({
      mcpBaseUrl: ctx.mcpBaseUrl,
      model: ctx.model,
      githubShell,
      developer: Boolean(ctx.developer?.enabled),
      opencode: ctx.harness === "opencode" || ctx.harness === "opencode-acp",
    })

    const reuseTarget =
      ctx.reuseConversationSandbox &&
      (ctx.harness === "claude" || (isAcpHarness(ctx.harness) && sandboxProviderId() === "docker")) &&
      agentSandboxReuseEnabled()
        ? ctx.reuseConversationSandbox
        : null
    const runSandboxName = reuseTarget
      ? agentConversationSandboxName(reuseTarget.conversationId, { developer: reuseTarget.developer })
      : ctx.sandboxName

    const docMaterial = materializeDocs ? await materializeLaunchDocTree(ctx.workspace.id) : undefined
    const manifestFiles = docMaterial
      ? [{ path: DOC_MANIFEST_FILE, content: JSON.stringify(signDocManifest(run.id, ctx.workspace.id, docMaterial.baseline)) }]
      : []
    const entryScript = readEntryScript(ctx.harness)
    const entryModules = readEntryModules(ctx.harness)

    let sandbox: Awaited<ReturnType<typeof bootSandboxFromSnapshot>>
    if (!reuseTarget) {
      sandbox = await bootSandboxFromSnapshot(ctx.snapshotId, {
        timeoutMs: ctx.budgetMs + 2 * RUN_INFRA_GRACE_MS,
        name: runSandboxName,
        tags: { runId: run.id, workspaceId: ctx.workspace.id },
        networkPolicy,
      })
    } else {
      const { acquireConversationSandbox } = await import("@/lib/agent-sandbox")
      const previous = await findPreviousRunForSandboxReuse(prisma, reuseTarget.conversationId, run.id)
      launchReservation = await reservePersistentSandboxLaunch(prisma, reuseTarget.conversationId, run.id, runSandboxName)
      if (!launchReservation || !(await dispatchPersistentSandboxLaunch(prisma, reuseTarget.conversationId, run.id, runSandboxName, launchReservation))) {
        throw new Error("The persistent sandbox launch could not be reserved")
      }
      launchMayBeInFlight = true
      const requiredMs = ctx.budgetMs + 2 * RUN_INFRA_GRACE_MS
      const profile = sandboxNetworkProfile(networkPolicy)
      const acquired = await acquireConversationSandbox({
        name: runSandboxName,
        snapshotId: ctx.snapshotId,
        profile,
        previous,
        requiredMs,
        boot: {
          timeoutMs: requiredMs + AGENT_SANDBOX_IDLE_MS,
          tags: { runId: run.id, workspaceId: ctx.workspace.id, snapshotId: ctx.snapshotId, profile },
          networkPolicy,
        },
      })
      sandbox = acquired.sandbox
    }

    await sandbox.writeFiles([
      { path: "entry.ts", content: entryScript },
      ...entryModules,
      ...(docMaterial?.files ?? []),
      ...manifestFiles,
      ...(ctx.extraFiles ?? []),
      // Pack plugin dirs are Claude SDK plugins; non-Claude harnesses get pack skills via the system prompt only.
      ...(ctx.harness === "claude" ? preparedPacks.files : []),
    ])
    if (ctx.acpAuth) {
      await seedAcpAuthIntoSandbox(sandbox, ctx.acpAuth)
    }
    const command = await sandbox.runCommand({
      cmd: "node",
      args: ["entry.ts"],
      env: buildAgentEnv({
        harness: ctx.harness,
        model: ctx.model,
        gatewayApiKey: ctx.gatewayApiKey,
        connectors: [],
        mcpBaseUrl: ctx.mcpBaseUrl,
        mcpToken: minted.token,
        prompt: ctx.prompt,
        session: ctx.session,
        workspaceId: ctx.workspace.id,
        systemPromptAppendices,
        pluginPaths: preparedPacks.pluginPaths,
        skillIds: preparedPacks.skillIds,
        bypassSecret: ctx.bypassSecret,
        run: { runId: run.id, workerToken: ctx.workerToken, budgetMs: ctx.budgetMs },
        shared: ctx.shared,
        docs: Boolean(docMaterial),
        agent: ctx.agent
          ? {
              name: ctx.agent.name,
              instructions: ctx.agent.instructions ?? null,
              model: agentModelForHarness(ctx.agent.model, ctx.harness),
            }
          : undefined,
        modelOverride: agentModelForHarness(ctx.modelOverride, ctx.harness),
        githubEnv: ctx.githubEnv ?? undefined,
        developer: ctx.developer,
      }),
      detached: true,
      timeoutMs: ctx.budgetMs,
    })
    launchMayBeInFlight = false
    if (reuseTarget && launchReservation) {
      await releasePersistentSandboxLaunch(prisma, reuseTarget.conversationId, launchReservation)
      launchReservation = null
    }
    if (!(await markAgentRunStarted({ prisma, runId: run.id, apiKeyId, sandboxName: runSandboxName }))) {
      console.warn("[agent-run-launch] run ended before its start was recorded", { runId: run.id })
      try {
        await revokeAgentMcpKey(apiKeyId)
      } catch {
        /* never throws in practice; teardown continues either way */
      }
      try {
        if (!reuseTarget) await stopSandboxByName(runSandboxName)
      } catch {
        /* the sandbox's own timeout is the backstop */
      }
      return { started: false }
    }
    const watchStartup = () =>
      watchDetachedRunStartup({ prisma, runId: run.id, command }).catch((watchError) => {
        console.warn("[agent-run-launch] bootstrap startup watch failed", {
          runId: run.id,
          error: watchError instanceof Error ? watchError.message : String(watchError),
        })
      })
    try {
      after(watchStartup)
    } catch {
      void watchStartup()
    }
    return { started: true }
  } catch (error) {
    if (ctx.reuseConversationSandbox && launchReservation && (!launchMayBeInFlight || (error instanceof Error && error.name === PERSISTENT_SANDBOX_LOOKUP_FAILED))) {
      await releasePersistentSandboxLaunch(prisma, ctx.reuseConversationSandbox.conversationId, launchReservation).catch((releaseError) => {
        console.error("[agent-run-launch] launch reservation release failed", { runId: run.id, releaseError })
      })
    }
    console.error("[agent-run-launch] triggered run failed to start", { runId: run.id, persistentSandboxReserved: Boolean(launchReservation), error })
    if (apiKeyId) await revokeAgentMcpKey(apiKeyId)
    await finalizeAgentRun({
      prisma,
      runId: run.id,
      status: "FAILED",
      error: "The agent run could not start.",
      errorCode: "RUN_START_FAILED",
    }).catch(() => {})
    return { started: false }
  }
}
