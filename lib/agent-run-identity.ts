/**
 * Running as an agent (ADR "Cloud agents as first-class identities", phase 2).
 *
 * Two jobs, both security-relevant and kept in one small module so they can be read at once:
 *
 *  1. {@link resolveRunAgent}: at run creation, turn the (optional) agent the caller asked for into an
 *     agent the caller is actually allowed to run, or refuse.
 *  2. {@link authorizeAgentTurnKey}: on every MCP request carrying an agent-scoped AGENT_TURN key, prove the
 *     key is still tied to a LIVE run of that exact agent before it is accepted as the agent.
 *
 * A key alone is never enough: the run row is the second factor. Revoking the key, reaching the run's
 * deadline, or the run turning terminal (finished, failed, canceled, swept) each end the agent's access at
 * the next request, and the key expires shortly after the deadline regardless.
 */

import type { AppPrismaClient } from "@/lib/db"
import { agentIdentityValidForActor, liveGrantedWorkspaceIds } from "@/lib/agent-access"
import { BUILT_IN_AGENT_SELECTION, getStoredDefaultAgentIds } from "@/lib/agent-defaults"
import { agentKind, agentMayUseOwnerConnectors, canInvokeAgent, findAgentById, findAgentsByIds, type AgentRecord } from "@/lib/agent-ownership"

/**
 * Statuses in which a run is still allowed to act. Mirrors NON_TERMINAL_AGENT_RUN_STATUSES in
 * lib/agent-runs.ts, which is not imported here because that module pulls in the sandbox and the
 * MCP-key minter, and mcp-auth must stay light. A test pins the two together.
 */
export const LIVE_AGENT_RUN_STATUSES = ["QUEUED", "RUNNING"] as const

export class AgentSelectionError extends Error {
  constructor(message: string, readonly status: 403 | 404 | 503, readonly code: "AGENT_NOT_FOUND" | "AGENT_NOT_INVOKABLE" | "AGENT_ATTRIBUTION_UNAVAILABLE") {
    super(message)
    this.name = "AgentSelectionError"
  }
}

const NOT_AVAILABLE = "Agent not found or not available in this workspace."

/** Whether an agent may start a run for this user in this workspace; a refusal carries the error to throw for an explicit pick. */
type Runnable = { ok: true; agent: AgentRecord } | { ok: false; error: AgentSelectionError }

/**
 * The checks every pick goes through, explicit or default:
 *
 *  - It must exist, be a CLOUD agent, and be ACTIVE (a suspended agent cannot start a run).
 *  - It must hold a live grant in THIS workspace (a shared agent is also confined to the workspace that owns
 *    it, and its grants must still be backed by a current administrator). An agent with no grant here would
 *    run with no reach at all; refusing is clearer than starting a run that can do nothing.
 *  - `canInvokeAgent` must allow the invoker (a USER-owned agent: its owner only; a shared agent: per its policy).
 *
 * Not-found, wrong kind, suspended and not-granted all answer the same way so an id reveals nothing; only a
 * policy refusal is distinguishable, and only for an agent the caller can already see is usable here.
 */
async function checkRunnable(prisma: AppPrismaClient, input: { userId: string; workspaceId: string; agentId: string }): Promise<Runnable> {
  return checkRunnableAgent(prisma, await findAgentById(prisma, input.agentId), input)
}

async function checkRunnableAgent(prisma: AppPrismaClient, agent: AgentRecord | null, input: { userId: string; workspaceId: string }): Promise<Runnable> {
  const notFound: Runnable = { ok: false, error: new AgentSelectionError(NOT_AVAILABLE, 404, "AGENT_NOT_FOUND") }
  if (!agent || agent.status !== "ACTIVE" || agentKind(agent) !== "CLOUD") return notFound
  const granted = await liveGrantedWorkspaceIds(agent, "READ")
  if (!granted.includes(input.workspaceId)) return notFound
  if (!(await canInvokeAgent(prisma, { userId: input.userId }, agent))) {
    return { ok: false, error: new AgentSelectionError("You are not allowed to run this agent.", 403, "AGENT_NOT_INVOKABLE") }
  }
  return { ok: true, agent }
}

/**
 * The agent the conversation's latest named-agent CHAT run used, or null (no such run, or the attribution column is not
 * there yet). Scoped to the workspace; the caller still runs the usual runnable checks on whatever this returns.
 */
async function findConversationLastAgentId(prisma: AppPrismaClient, input: { conversationId: string; workspaceId: string }): Promise<string | null> {
  try {
    const run = await prisma.agentRun.findFirst({
      where: { conversationId: input.conversationId, workspaceId: input.workspaceId, kind: "CHAT", agentId: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { agentId: true },
    })
    return run?.agentId ?? null
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error.code === "P2022" || error.code === "P2021")) return null
    throw error
  }
}

/**
 * The agent a run should act as, or null for the built-in assistant (the pre-agents behaviour).
 *
 * Order: explicit pick > the conversation's last agent > the user's own default > the workspace default > built-in.
 *
 *  - An EXPLICIT pick (`requestedAgentId`) must pass every check or the request is refused: a hand-edited agent id
 *    gets no further than a picker would. The literal {@link BUILT_IN_AGENT_SELECTION} means "the built-in agent, on
 *    purpose" and skips the defaults.
 *  - A follow-up in an existing conversation (`conversationId`, no explicit pick) keeps the agent its latest run used, so a
 *    turn that started as one agent does not silently continue as the default. It is treated as a default, not a pick.
 *  - A DEFAULT is only a convenience. One that is gone, suspended, no longer granted here, or not invokable by this
 *    user falls through to the next level without an error, so revoking a grant or suspending an agent can never break
 *    anyone's chat.
 */
export async function resolveRunAgent(
  prisma: AppPrismaClient,
  input: { userId: string; workspaceId: string; requestedAgentId?: string | null; conversationId?: string | null },
): Promise<AgentRecord | null> {
  if (input.requestedAgentId === BUILT_IN_AGENT_SELECTION) return null
  if (input.requestedAgentId != null) {
    const checked = await checkRunnable(prisma, { userId: input.userId, workspaceId: input.workspaceId, agentId: input.requestedAgentId })
    if (!checked.ok) throw checked.error
    return checked.agent
  }
  const lastAgentId = input.conversationId ? await findConversationLastAgentId(prisma, { conversationId: input.conversationId, workspaceId: input.workspaceId }) : null
  const stored = await getStoredDefaultAgentIds(prisma, input)
  // De-duplicated so an agent that is also a default is checked once.
  const candidates = [...new Set([lastAgentId, stored.userDefaultAgentId, stored.workspaceDefaultAgentId].filter((id): id is string => !!id))]
  for (const agentId of candidates) {
    const checked = await checkRunnable(prisma, { userId: input.userId, workspaceId: input.workspaceId, agentId })
    if (checked.ok) return checked.agent
  }
  return null
}

/**
 * The cloud agents this user could pick right now in this workspace, for the pickers. Each goes through the same checks as
 * an explicit pick, so the list never offers an agent the server would then refuse. `defaultAgentId` is what a run with no
 * pick would use (null = the built-in agent).
 */
export async function listRunnableAgents(prisma: AppPrismaClient, input: { userId: string; workspaceId: string }): Promise<{ agents: AgentRecord[]; defaultAgentId: string | null }> {
  const grants = await prisma.agentWorkspaceGrant.findMany({ where: { workspaceId: input.workspaceId, revokedAt: null }, select: { agentId: true } })
  const candidates = await findAgentsByIds(prisma, grants.map((grant) => grant.agentId))
  const agents: AgentRecord[] = []
  for (const candidate of candidates) {
    const checked = await checkRunnableAgent(prisma, candidate, input)
    if (checked.ok) agents.push(checked.agent)
  }
  agents.sort((a, b) => a.name.localeCompare(b.name))
  const resolved = await resolveRunAgent(prisma, input)
  return { agents, defaultAgentId: resolved?.id ?? null }
}

/** The fields of an ApiKey row this check reads. */
export type AgentTurnKeyRow = { id: string; userId: string; agentId: string | null; scopeWorkspaceId: string | null }

/**
 * The live run an agent-scoped AGENT_TURN key belongs to, or null.
 *
 * Every predicate is a requirement:
 *   - \`apiKeyId\`: the run named THIS key (a key cannot borrow another run);
 *   - \`agentId\`: the run is attributed to the key's agent (a key for agent A can never ride a run of agent B);
 *   - \`workspaceId\` / \`userId\` / \`invokedByUserId\`: the run is in the key's workspace and was started by the
 *     key's user (no cross-workspace or cross-invoker reuse);
 *   - \`status\` non-terminal and \`deadlineAt\` in the future: a finished, canceled, swept or overdue run is dead.
 */
export async function findLiveRunForTurnKey(prisma: AppPrismaClient, key: AgentTurnKeyRow, now: Date = new Date()): Promise<{ id: string } | null> {
  if (!key.agentId || !key.scopeWorkspaceId) return null
  return prisma.agentRun.findFirst({
    where: {
      apiKeyId: key.id,
      agentId: key.agentId,
      workspaceId: key.scopeWorkspaceId,
      userId: key.userId,
      invokedByUserId: key.userId,
      status: { in: [...LIVE_AGENT_RUN_STATUSES] },
      deadlineAt: { gt: now },
    },
    select: { id: true },
  })
}

/**
 * Authorize an agent-scoped AGENT_TURN key. Returns the run id to carry on the actor, or null to reject.
 * Fail-closed throughout: a missing/overdue/terminal run, an agent that is gone,
 * suspended or not a CLOUD agent, a USER-owned agent whose owner is not the key's user, or any database
 * error (including migration 100 being unapplied) all reject. Never downgrades to a plain user turn.
 */
export async function authorizeAgentTurnKey(prisma: AppPrismaClient, key: AgentTurnKeyRow, now: Date = new Date()): Promise<string | null> {
  if (!key.agentId) return null
  try {
    const run = await findLiveRunForTurnKey(prisma, key, now)
    if (!run) return null
    const agent = await findAgentById(prisma, key.agentId)
    if (!agent) return null
    const valid = agentIdentityValidForActor(agent, { userId: key.userId, purpose: "AGENT_TURN", agentId: key.agentId, agentRunId: run.id })
    return valid ? run.id : null
  } catch {
    return null
  }
}

/**
 * Whether a live agent run may use the connected third-party accounts of the user who started it, through the
 * connector gateway. Only an ordinary CHAT run of a personal agent that its owner started: the owner acting through
 * their own agent. Shared agents, runs started by task assignment or mention, handoff claims and operations runs
 * never qualify. Re-checked against the live run on every gateway request; any lookup failure denies.
 */
export async function agentRunMayUseOwnerConnectors(prisma: AppPrismaClient, input: { agentId: string; agentRunId: string | undefined; userId: string }): Promise<boolean> {
  if (!input.agentRunId) return false
  try {
    const run = await prisma.agentRun.findFirst({
      where: { id: input.agentRunId, agentId: input.agentId, userId: input.userId, invokedByUserId: input.userId, kind: "CHAT" },
      select: { id: true, workspaceId: true },
    })
    if (!run) return false
    const agent = await findAgentById(prisma, input.agentId)
    if (!agent || agentKind(agent) !== "CLOUD" || !agentMayUseOwnerConnectors(agent, input.userId)) return false
    // The turn route checked the owner's membership and the agent's grant when the run started; a run can outlive
    // both, so they are checked again here. Connected accounts are not workspace data, but a person who has lost the
    // workspace (or an agent whose access to it was revoked) must not keep acting through it.
    const member = await prisma.workspaceMember.findFirst({ where: { workspaceId: run.workspaceId, userId: input.userId }, select: { id: true } })
    if (!member) return false
    return (await liveGrantedWorkspaceIds(agent, "READ")).includes(run.workspaceId)
  } catch {
    return false
  }
}

/**
 * Whether the agent a run acts as may WRITE in the run's workspace. The built-in assistant (no agentId) acts as the invoking
 * user and is unaffected: it returns true. A named agent must be ACTIVE and hold a live WRITE grant on the run's workspace,
 * the same bar the MCP gate applies to document writes; a READ grant is enough to run and to read, never to write.
 *
 * Every host-side path that persists sandbox-supplied data into the workspace outside MCP (the doc tree reconciliation, the
 * image upload) must ask this, because MCP's per-tool gate does not see them. Fails closed: a missing or inactive agent
 * answers false, and any lookup error other than "the agent column does not exist yet" (no named agent can exist then) throws.
 *
 * A caller that already read the run row may pass its `agentId`: `null` answers true with no query (the built-in assistant), a string skips
 * the lookup, and `undefined` (not read) falls back to reading it here.
 */
export async function runAgentMayWrite(prisma: AppPrismaClient, run: { id: string; workspaceId: string; agentId?: string | null }): Promise<boolean> {
  if (run.agentId === null) return true
  let agentId: string | null
  if (typeof run.agentId === "string") {
    agentId = run.agentId
  } else {
    try {
      const row = await prisma.agentRun.findFirst({ where: { id: run.id }, select: { agentId: true } })
      agentId = row?.agentId ?? null
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error.code === "P2022" || error.code === "P2021")) return true
      throw error
    }
  }
  if (!agentId) return true
  const agent = await findAgentById(prisma, agentId)
  if (!agent || agent.status !== "ACTIVE") return false
  return (await liveGrantedWorkspaceIds(agent, "WRITE")).includes(run.workspaceId)
}
