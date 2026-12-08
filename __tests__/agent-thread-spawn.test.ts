/**
 * Unit tests for start_agent_thread (lib/agent-thread-spawn.ts). They pin the guardrails agreed in SOL-40 and Rick's decision of
 * 2026-12-03: OFF by default, only a live run of an ALLOWLISTED named agent, the same person as invoker, no escalation to a more
 * privileged agent, the spawn limits (depth, run, tree, day), the usage and agent caps, one transaction for the child and its link,
 * the audit attributes, and cleanup when the run cannot be created. Every refusal is asserted to create NOTHING.
 *
 * The orchestration is mocked here; __tests__/agent-thread-spawn.integration.test.ts runs the same guardrails against a real database.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"

const m = vi.hoisted(() => ({
  actor: vi.fn(),
  resolveRunAgent: vi.fn(),
  createAgentRun: vi.fn(),
  usage: vi.fn(),
  caps: vi.fn(),
  lineageOf: vi.fn(),
  spawnsSince: vi.fn(),
  spawnsToday: vi.fn(),
  findAgent: vi.fn(),
  privilege: vi.fn(),
  descendantsOf: vi.fn(),
  recordSpawnLink: vi.fn(),
  discardSpawnedThread: vi.fn(),
  launch: vi.fn(),
  githubEnv: vi.fn(),
  sandboxClass: { value: "STANDARD" },
  tx: { agentConversation: { create: vi.fn() } },
  FakeSelectionError: class extends Error {
    constructor(message: string, readonly code: string) {
      super(message)
    }
  },
  FakeRunError: class extends Error {
    constructor(message: string, readonly status: number, readonly code: string) {
      super(message)
    }
  },
}))
const { FakeSelectionError, FakeRunError } = m

vi.mock("next/server", () => ({ after: vi.fn() }))
vi.mock("@/lib/db", () => ({ default: () => ({}) }))
vi.mock("@/lib/mcp-authz", () => ({ getMcpActor: m.actor }))
vi.mock("@/lib/agent-attribution", () => ({ authorColumn: async () => ({ authorUserId: "user-1" }) }))
vi.mock("@/lib/agent-ownership", () => ({ findAgentById: m.findAgent }))
vi.mock("@/lib/agent-thread-spawn-policy", async () => {
  const actual = await vi.importActual("@/lib/agent-thread-spawn-policy")
  return { ...(actual as object), loadAgentPrivilege: m.privilege }
})
vi.mock("@/lib/agent-limits", () => ({ checkAgentUsageLimit: m.usage, checkAgentRunCaps: m.caps }))
vi.mock("@/lib/workspace-anthropic-key", () => ({ resolveWorkspaceAgentModel: async () => ({ ok: true, provider: "anthropic" }) }))
vi.mock("@/lib/agent-harness", () => ({ resolveAgentHarness: () => "claude", resolveGatewayCredential: async () => undefined }))
vi.mock("@/lib/agent-runtime-config", () => ({ getGoldenSnapshotId: async () => "snap-1" }))
vi.mock("@/lib/agent-sandbox-class", () => ({ resolveRunSnapshot: async () => ({ ok: true, snapshotId: "snap-1", sandboxClass: m.sandboxClass.value }) }))
vi.mock("@/lib/sandbox-provider-select", () => ({ sandboxAppOrigin: (origin: string) => "sandbox+" + origin }))
vi.mock("@/lib/agent-runtime-snapshots", () => ({ getRuntimeSnapshot: async () => null }))
vi.mock("@/lib/agent-run-identity", () => ({ AgentSelectionError: m.FakeSelectionError, resolveRunAgent: m.resolveRunAgent }))
vi.mock("@/lib/agent-runs", () => ({
  AgentRunError: m.FakeRunError,
  DEFAULT_AGENT_RUN_BUDGET_MS: 1000,
  agentRunsAvailable: async () => true,
  agentRunAttributionAvailable: async () => true,
  createAgentRun: m.createAgentRun,
}))
vi.mock("@/lib/agent-run-launch", () => ({ launchQueuedAgentRun: m.launch }))
vi.mock("@/lib/agent-run-sandbox", () => ({ workspaceFraming: () => "FRAMING" }))
vi.mock("@/lib/compass-url", () => ({ trustedCompassBaseUrl: () => new URL("https://compass.test") }))
vi.mock("@/lib/agent-credential-source", () => ({ agentRunCredentialSource: () => "workspace", logAgentRunCredentialSource: () => {} }))
vi.mock("@/lib/typed-links", () => ({ runTypedLinkTransaction: async (_p: unknown, work: (tx: unknown) => unknown) => work(m.tx) }))
vi.mock("@/lib/links/thread-links", async () => {
  const actual = await vi.importActual("@/lib/links/thread-links")
  return { ...(actual as object), lineageOf: m.lineageOf, spawnsSince: m.spawnsSince, spawnsForUserSince: m.spawnsToday, descendantsOf: m.descendantsOf, recordSpawnLink: m.recordSpawnLink, discardSpawnedThread: m.discardSpawnedThread }
})

import { startAgentThread } from "@/lib/agent-thread-spawn"

const WS = "11111111-1111-4111-8111-111111111111"
const USER = "22222222-2222-4222-8222-222222222222"
const AGENT = "33333333-3333-4333-8333-333333333333"
const OTHER_AGENT = "44444444-4444-4444-8444-444444444444"
const PARENT = "55555555-5555-4555-8555-555555555555"
const RUN = "66666666-6666-4666-8666-666666666666"

const prisma = {
  agent: { findUnique: vi.fn() },
  agentRun: { findFirst: vi.fn() },
  workspace: { findFirst: vi.fn() },
  agentConversation: { findFirst: vi.fn() },
  agentMessage: { create: vi.fn() },
}
const defer = vi.fn(async (task: () => Promise<unknown>) => void (await task()))
const ENV_ON = { AGENT_THREAD_SPAWN_ENABLED: "1", AGENT_THREAD_SPAWN_AGENT_IDS: AGENT + "," + OTHER_AGENT }
const deps = { prisma: prisma as never, getSnapshotId: async () => "snap-1", defer, launch: m.launch, githubEnv: m.githubEnv, origin: () => "https://compass.test", env: ENV_ON as Record<string, string | undefined> }
const withEnv = (env: Record<string, string | undefined>) => ({ ...deps, env })
const STANDARD = { writesWorkspace: true, sandboxClass: "STANDARD", usesOwnerConnectors: false, orgAdminGrants: new Set<string>() }
/** Nothing was created, started or launched. */
const startedNothing = () => {
  expect(m.tx.agentConversation.create).not.toHaveBeenCalled()
  expect(m.recordSpawnLink).not.toHaveBeenCalled()
  expect(m.createAgentRun).not.toHaveBeenCalled()
  expect(m.launch).not.toHaveBeenCalled()
}
const code = (result: { structuredContent: { data?: unknown } }) => (result.structuredContent.data as { code?: string } | undefined)?.code

const run = (overrides: Record<string, unknown> = {}) => startAgentThread({ workspaceId: WS, prompt: "Audit the access checks", ...overrides }, deps)
const message = (result: { structuredContent: { message: string } }) => result.structuredContent.message

beforeEach(() => {
  vi.resetAllMocks()
  m.actor.mockReturnValue({ purpose: "AGENT_TURN", userId: USER, agentId: AGENT, credentialId: "key-1", scopeWorkspaceId: WS })
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "info").mockImplementation(() => {})
  prisma.agentRun.findFirst.mockResolvedValue({ id: RUN, conversationId: PARENT, workspaceId: WS, createdAt: new Date("2026-11-12T10:00:00Z") })
  m.spawnsToday.mockResolvedValue(0)
  m.findAgent.mockResolvedValue({ id: AGENT, status: "ACTIVE" })
  m.privilege.mockResolvedValue(STANDARD)
  prisma.workspace.findFirst.mockResolvedValue({ id: WS, name: "Compass Internal", slug: "compass-internal", organization: { slug: "bankrate" } })
  prisma.agentConversation.findFirst.mockResolvedValue({ title: "Plan agent thread tools" })
  prisma.agentMessage.create.mockResolvedValue({ id: "msg-1" })
  m.lineageOf.mockResolvedValue({ depth: 0, rootId: PARENT })
  m.spawnsSince.mockResolvedValue(0)
  m.descendantsOf.mockResolvedValue([])
  m.resolveRunAgent.mockResolvedValue({ id: AGENT, name: "Developer", instructions: null, model: null })
  m.usage.mockResolvedValue({ allowed: true })
  m.caps.mockResolvedValue({ allowed: true })
  m.createAgentRun.mockResolvedValue({ run: { id: "run-child", deadlineAt: new Date() }, workerToken: "tok", sandboxName: "sbx" })
  m.launch.mockResolvedValue({ started: true })
  m.sandboxClass.value = "STANDARD"
  m.githubEnv.mockResolvedValue({ GH_TOKEN: "ghs_minted", AGENT_GITHUB_REPOS: "acme/app" })
  defer.mockImplementation(async (task: () => Promise<unknown>) => void (await task()))
})

describe("who may start a thread", () => {
  it("refuses the built-in assistant (no agent id) and starts nothing", async () => {
    m.actor.mockReturnValue({ purpose: "AGENT_TURN", userId: USER, agentId: null, credentialId: "key-1", scopeWorkspaceId: WS })
    const result = await run()
    expect(result.structuredContent.ok).toBe(false)
    expect(message(result)).toContain("named agent")
    expect(m.tx.agentConversation.create).not.toHaveBeenCalled()
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses a person or the service key", async () => {
    m.actor.mockReturnValue({ purpose: "USER", userId: USER, scopeWorkspaceId: WS })
    expect((await run()).structuredContent.ok).toBe(false)
    m.actor.mockReturnValue({ purpose: "SERVICE", userId: null })
    expect((await run()).structuredContent.ok).toBe(false)
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the key is not scoped to the requested workspace", async () => {
    m.actor.mockReturnValue({ purpose: "AGENT_TURN", userId: USER, agentId: AGENT, credentialId: "key-1", scopeWorkspaceId: "other-workspace" })
    expect((await run()).structuredContent.ok).toBe(false)
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the calling run is no longer live", async () => {
    prisma.agentRun.findFirst.mockResolvedValue(null)
    const result = await run()
    expect(message(result)).toContain("No live run")
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })

  it("refuses when the live run belongs to a different workspace than the one requested (cross-workspace)", async () => {
    prisma.agentRun.findFirst.mockResolvedValue({ id: RUN, conversationId: PARENT, workspaceId: "99999999-9999-4999-8999-999999999999", createdAt: new Date() })
    const result = await run()
    expect(result.structuredContent.ok).toBe(false)
    expect(m.tx.agentConversation.create).not.toHaveBeenCalled()
    expect(m.createAgentRun).not.toHaveBeenCalled()
    expect(m.launch).not.toHaveBeenCalled()
  })

  it("looks the calling run up by this key, agent, person and workspace, live and unexpired, and creates the child for the actor, never for a user named elsewhere", async () => {
    await run()
    const where = prisma.agentRun.findFirst.mock.calls[0][0].where
    expect(where).toMatchObject({ apiKeyId: "key-1", agentId: AGENT, userId: USER, workspaceId: WS, status: { in: ["QUEUED", "RUNNING"] } })
    expect(where.deadlineAt.gt).toBeInstanceOf(Date)
    expect(m.tx.agentConversation.create.mock.calls[0][0].data).toMatchObject({ workspaceId: WS, userId: USER })
    expect(m.tx.agentConversation.create.mock.calls[0][0].data).not.toHaveProperty("visibility")
  })

  it("refuses an empty prompt and a prompt over the limit", async () => {
    expect((await run({ prompt: "   " })).structuredContent.ok).toBe(false)
    expect(message(await run({ prompt: "x".repeat(8001) }))).toContain("too long")
    expect(m.createAgentRun).not.toHaveBeenCalled()
  })
})

describe("limits", () => {
  it("by default a thread that was itself started by another thread cannot start threads (depth 1)", async () => {
    m.lineageOf.mockResolvedValue({ depth: 1, rootId: "root" })
    const result = await run()
    expect(code(result)).toBe("DEPTH_LIMIT")
    expect(message(result)).toMatch(/cannot start threads/)
    startedNothing()
  })

  it("lets a started thread start threads only when the deployment explicitly raises the depth, and stops at that depth", async () => {
    const raised = withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_MAX_DEPTH: "2" })
    m.lineageOf.mockResolvedValue({ depth: 1, rootId: "root" })
    expect((await startAgentThread({ workspaceId: WS, prompt: "go" }, raised)).structuredContent.ok).toBe(true)
    m.lineageOf.mockResolvedValue({ depth: 2, rootId: "root" })
    const refused = await startAgentThread({ workspaceId: WS, prompt: "go" }, raised)
    expect(code(refused)).toBe("DEPTH_LIMIT")
  })

  it("a hostile depth setting cannot go past the ceiling (99 clamps to 3)", async () => {
    m.lineageOf.mockResolvedValue({ depth: 3, rootId: "root" })
    expect(code(await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_MAX_DEPTH: "99" })))).toBe("DEPTH_LIMIT")
  })

  it("refuses after 3 threads in one run, and counts from the start of the calling run", async () => {
    m.spawnsSince.mockResolvedValue(3)
    const result = await run()
    expect(code(result)).toBe("RUN_LIMIT")
    expect(m.spawnsSince).toHaveBeenCalledWith(expect.anything(), WS, PARENT, new Date("2026-11-12T10:00:00Z"))
    startedNothing()
  })

  it("refuses when the tree already has 5 spawned threads", async () => {
    m.descendantsOf.mockResolvedValue(["a", "b", "c", "d", "e"])
    expect(code(await run())).toBe("TREE_LIMIT")
    startedNothing()
  })

  it("refuses at the per-day cap, counted per person and workspace over the trailing 24 hours", async () => {
    m.spawnsToday.mockResolvedValue(20)
    expect(code(await run())).toBe("DAY_LIMIT")
    const [, workspaceId, userId, since] = m.spawnsToday.mock.calls[0]
    expect([workspaceId, userId]).toEqual([WS, USER])
    expect(Date.now() - (since as Date).getTime()).toBeGreaterThan(23.9 * 3600_000)
    expect(Date.now() - (since as Date).getTime()).toBeLessThan(24.1 * 3600_000)
    startedNothing()
  })

  it("honours a lower configured per-day cap and per-run cap", async () => {
    m.spawnsToday.mockResolvedValue(2)
    expect(code(await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_MAX_PER_DAY: "2" })))).toBe("DAY_LIMIT")
    m.spawnsToday.mockResolvedValue(0)
    m.spawnsSince.mockResolvedValue(1)
    expect(code(await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_MAX_PER_RUN: "1" })))).toBe("RUN_LIMIT")
  })

  it("refuses when the person is over their daily usage limit, and checks against a FRACTION of it for THIS workspace's credential", async () => {
    m.usage.mockResolvedValue({ allowed: false, reason: "Daily limit reached." })
    const result = await run()
    expect(message(result)).toContain("Daily limit reached.")
    expect(code(result)).toBe("USER_LIMIT_REACHED")
    expect(m.usage).toHaveBeenCalledWith(USER, expect.objectContaining({ workspaceId: WS, capFraction: 0.8 }))
    startedNothing()
  })

  it("passes a configured usage fraction through, never above 1", async () => {
    await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_USAGE_FRACTION: "0.5" }))
    expect(m.usage).toHaveBeenLastCalledWith(USER, expect.objectContaining({ capFraction: 0.5 }))
    await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_USAGE_FRACTION: "7" }))
    expect(m.usage).toHaveBeenLastCalledWith(USER, expect.objectContaining({ capFraction: 1 }))
  })

  it("refuses when the agent is at its run cap", async () => {
    m.caps.mockResolvedValue({ allowed: false, reason: "Too many runs." })
    const result = await run()
    expect(message(result)).toContain("Too many runs.")
    expect(code(result)).toBe("AGENT_CAP_REACHED")
    startedNothing()
  })

  it("refuses when the person may not run the requested agent", async () => {
    m.resolveRunAgent.mockRejectedValue(new FakeSelectionError("nope", "AGENT_NOT_INVOKABLE"))
    const result = await run({ agentId: OTHER_AGENT })
    expect(result.structuredContent.ok).toBe(false)
    expect(result.structuredContent.data).toEqual({ code: "AGENT_NOT_INVOKABLE" })
    expect(m.resolveRunAgent).toHaveBeenCalledWith(expect.anything(), { userId: USER, workspaceId: WS, requestedAgentId: OTHER_AGENT })
    startedNothing()
  })
})

describe("the feature flag", () => {
  it.each([undefined, "", "0", "false", "off", "yes"])("is off for %j: refuses, logs, and does no work at all", async (flag) => {
    const result = await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_ENABLED: flag }))
    expect(result.structuredContent.ok).toBe(false)
    expect(code(result)).toBe("SPAWN_DISABLED")
    expect(prisma.agentRun.findFirst).not.toHaveBeenCalled()
    expect(m.resolveRunAgent).not.toHaveBeenCalled()
    expect(m.usage).not.toHaveBeenCalled()
    startedNothing()
  })

  it("is off when the environment has no setting at all (the default)", async () => {
    expect(code(await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({})))).toBe("SPAWN_DISABLED")
    startedNothing()
  })
})

describe("the named-agent allowlist", () => {
  it("starts nothing when the flag is on but no agent is allowlisted", async () => {
    const result = await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ AGENT_THREAD_SPAWN_ENABLED: "1" }))
    expect(code(result)).toBe("AGENT_NOT_ALLOWED")
    startedNothing()
  })

  it("refuses a calling agent that is not on the list, even though it holds a live run and a WRITE grant", async () => {
    const result = await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_AGENT_IDS: OTHER_AGENT }))
    expect(code(result)).toBe("AGENT_NOT_ALLOWED")
    expect(prisma.agentRun.findFirst).not.toHaveBeenCalled()
    startedNothing()
  })

  it("refuses an agent to start that is not on the list, and never reaches resolution of it", async () => {
    const result = await startAgentThread({ workspaceId: WS, prompt: "go", agentId: OTHER_AGENT }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_AGENT_IDS: AGENT }))
    expect(code(result)).toBe("TARGET_AGENT_NOT_ALLOWED")
    expect(m.resolveRunAgent).not.toHaveBeenCalled()
    startedNothing()
  })

  it("matches the id case-insensitively and exactly (a prefix does not match)", async () => {
    expect((await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_AGENT_IDS: AGENT.toUpperCase() }))).structuredContent.ok).toBe(true)
    expect(code(await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_AGENT_IDS: AGENT.slice(0, 8) })))).toBe("AGENT_NOT_ALLOWED")
  })
})

describe("no escalation beyond the calling agent", () => {
  const asOther = () => {
    m.resolveRunAgent.mockResolvedValue({ id: OTHER_AGENT, name: "Other", instructions: null, model: null })
    m.findAgent.mockResolvedValue({ id: AGENT, status: "ACTIVE" })
  }
  const privileges = (caller: object, target: object) => m.privilege.mockImplementation(async (_p: unknown, agent: { id: string }) => ({ ...STANDARD, ...(agent.id === AGENT ? caller : target) }))

  it("refuses a target agent that can write when the caller cannot", async () => {
    asOther()
    privileges({ writesWorkspace: false }, {})
    const result = await run({ agentId: OTHER_AGENT })
    expect(code(result)).toBe("ESCALATION")
    startedNothing()
  })

  it("refuses a target in a more capable sandbox, one with the person's connectors, and one with an org admin grant the caller lacks", async () => {
    asOther()
    for (const target of [{ sandboxClass: "DEVELOPER" }, { usesOwnerConnectors: true }, { orgAdminGrants: new Set(["org:SCORING_MODEL_ADMIN"]) }]) {
      privileges({}, target)
      expect(code(await run({ agentId: OTHER_AGENT })), JSON.stringify([...Object.keys(target)])).toBe("ESCALATION")
    }
    startedNothing()
  })

  it("allows a different allowlisted agent that is no more privileged", async () => {
    asOther()
    privileges({ sandboxClass: "DEVELOPER", usesOwnerConnectors: true }, {})
    expect((await run({ agentId: OTHER_AGENT })).structuredContent.ok).toBe(true)
  })

  it("does not compare privileges when the thread runs as the calling agent itself", async () => {
    await run()
    expect(m.privilege).not.toHaveBeenCalled()
  })

  it("refuses when the calling agent is no longer active", async () => {
    asOther()
    m.findAgent.mockResolvedValue({ id: AGENT, status: "SUSPENDED" })
    expect(code(await run({ agentId: OTHER_AGENT }))).toBe("NO_LIVE_RUN")
    startedNothing()
  })
})

describe("starting a thread", () => {
  it("creates the child and its parent link in one transaction, attributes the run to the same person, and launches it", async () => {
    const result = await run({ title: "Access audit" })
    expect(result.structuredContent.ok).toBe(true)

    const created = m.tx.agentConversation.create.mock.calls[0][0].data
    expect(created).toMatchObject({ workspaceId: WS, userId: USER, title: "Access audit" })
    // The audit record: who it is attributed to, the calling agent and run, and the agent the thread runs as.
    expect(m.recordSpawnLink).toHaveBeenCalledWith(m.tx, { workspaceId: WS, parentId: PARENT, childId: created.id, startedByUserId: USER, callerAgentId: AGENT, callerRunId: RUN, childAgentId: AGENT })

    expect(m.createAgentRun).toHaveBeenCalledWith(expect.objectContaining({ conversationId: created.id, workspaceId: WS, userId: USER, agentId: AGENT, invokedByUserId: USER, kind: "CHAT" }))

    const brief = prisma.agentMessage.create.mock.calls[0][0].data.content as string
    expect(brief).toContain("Plan agent thread tools")
    expect(brief).toContain(PARENT)
    expect(brief).toContain(RUN)
    expect(brief).toMatch(/no more authority/)
    expect(brief).toContain("Audit the access checks")

    expect(defer).toHaveBeenCalledTimes(1)
    const launched = m.launch.mock.calls[0][0]
    expect(launched).toMatchObject({ userId: USER, snapshotId: "snap-1", sandboxName: "sbx", workerToken: "tok" })
    expect(launched.agent.id).toBe(AGENT)
    expect(launched.mcpBaseUrl).toBe("sandbox+https://compass.test")
    expect(launched.prompt).toContain("FRAMING")
    expect(launched.prompt).toContain("Audit the access checks")

    expect(result.structuredContent.data).toMatchObject({ threadId: created.id, runId: "run-child", parentId: PARENT, depth: 1, agentName: "Developer" })
    // The start is logged with ids only: never the prompt.
    const logged = (console.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((call) => call[0] === "[agent-thread-spawn] started")
    expect(logged?.[1]).toMatchObject({ workspaceId: WS, userId: USER, callerAgentId: AGENT, callerRunId: RUN, childThreadId: created.id, childRunId: "run-child", childAgentId: AGENT })
    expect(JSON.stringify(logged)).not.toContain("Audit the access checks")
    expect(message(result)).toContain("/bankrate/compass-internal/agent?c=" + created.id)
  })

  it("runs the child as the calling agent unless another is named, and takes the title from the first prompt line", async () => {
    await run({ prompt: "First line of the brief\nMore detail" })
    expect(m.resolveRunAgent).toHaveBeenCalledWith(expect.anything(), { userId: USER, workspaceId: WS, requestedAgentId: AGENT })
    expect(m.tx.agentConversation.create.mock.calls[0][0].data.title).toBe("First line of the brief")
  })

  it("reports the child depth when started from a child thread (only possible when the depth was raised)", async () => {
    m.lineageOf.mockResolvedValue({ depth: 1, rootId: "root" })
    expect((await startAgentThread({ workspaceId: WS, prompt: "go" }, withEnv({ ...ENV_ON, AGENT_THREAD_SPAWN_MAX_DEPTH: "2" }))).structuredContent.data).toMatchObject({ depth: 2 })
  })

  it("logs every refusal with ids only, never the prompt", async () => {
    m.spawnsToday.mockResolvedValue(20)
    await run({ prompt: "SECRET PROMPT TEXT" })
    const warned = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((call) => call[0] === "[agent-thread-spawn] refused")
    expect(warned?.[1]).toMatchObject({ code: "DAY_LIMIT", workspaceId: WS, userId: USER, agentId: AGENT, runId: RUN })
    expect(JSON.stringify(warned)).not.toContain("SECRET PROMPT TEXT")
  })

  it("launches with the minted GitHub env, docs, and developer tooling matching the agent's sandbox class", async () => {
    await run()
    expect(m.githubEnv).toHaveBeenCalledWith(prisma, WS, AGENT)
    expect(m.launch.mock.calls[0][0]).toMatchObject({ githubEnv: { GH_TOKEN: "ghs_minted", AGENT_GITHUB_REPOS: "acme/app" }, docs: true, developer: { enabled: false } })
    expect(m.launch.mock.calls[0][0]).not.toHaveProperty("reuseConversationSandbox")

    m.launch.mockClear()
    m.sandboxClass.value = "DEVELOPER"
    await run()
    expect(m.launch.mock.calls[0][0].developer).toMatchObject({ enabled: true })
  })

  it("still launches, with githubEnv null, when no GitHub env could be minted", async () => {
    m.githubEnv.mockResolvedValue(null)
    const result = await run()
    expect(result.structuredContent.ok).toBe(true)
    expect(m.launch.mock.calls[0][0].githubEnv).toBeNull()
  })

  it("removes the child and its link, and launches nothing, when the run cannot be created", async () => {
    m.createAgentRun.mockRejectedValue(new FakeRunError("A run is already in flight", 409, "RUN_IN_FLIGHT"))
    const result = await run()
    expect(result.structuredContent.ok).toBe(false)
    expect(result.structuredContent.data).toEqual({ code: "RUN_IN_FLIGHT" })
    const childId = m.tx.agentConversation.create.mock.calls[0][0].data.id
    expect(m.discardSpawnedThread).toHaveBeenCalledWith(m.tx, childId)
    expect(m.launch).not.toHaveBeenCalled()
  })

  it("also cleans up before rethrowing an unexpected failure", async () => {
    m.createAgentRun.mockRejectedValue(new Error("database is down"))
    await expect(run()).rejects.toThrow("database is down")
    expect(m.discardSpawnedThread).toHaveBeenCalledTimes(1)
    expect(m.launch).not.toHaveBeenCalled()
  })
})

describe("start_agent_thread: multi-harness resolution", () => {
  it("resolves a Claude-model target agent onto claude while AGENT_HARNESS=antigravity", async () => {
    prisma.agent.findUnique.mockResolvedValue({ harness: null })
    m.resolveRunAgent.mockResolvedValue({ id: AGENT, name: "Developer", instructions: null, model: "claude-sonnet-5" })
    const homelabEnv = { ...ENV_ON, AGENT_HARNESS: "antigravity", AGENT_ENABLED_HARNESSES: "claude,antigravity" }
    const result = await startAgentThread({ workspaceId: WS, prompt: "Audit" }, withEnv(homelabEnv))
    expect(result.structuredContent.ok).toBe(true)
    expect(m.usage).toHaveBeenCalledWith(USER, expect.objectContaining({ workspaceId: WS, harness: "claude", env: homelabEnv }))
    expect(m.launch).toHaveBeenCalledTimes(1)
    expect(m.launch.mock.calls[0][0]).toMatchObject({ harness: "claude" })
  })

  it("fails closed with HARNESS_DISABLED and starts nothing when inferred harness is disabled", async () => {
    prisma.agent.findUnique.mockResolvedValue({ harness: null })
    m.resolveRunAgent.mockResolvedValue({ id: AGENT, name: "Developer", instructions: null, model: "claude-sonnet-5" })
    const result = await startAgentThread({ workspaceId: WS, prompt: "Audit" }, withEnv({ ...ENV_ON, AGENT_HARNESS: "antigravity" }))
    expect(result.structuredContent.ok).toBe(false)
    expect(code(result)).toBe("HARNESS_DISABLED")
    startedNothing()
  })

  it("fails closed with MODEL_HARNESS_MISMATCH and starts nothing when agent.harness and model disagree", async () => {
    prisma.agent.findUnique.mockResolvedValue({ harness: "antigravity" })
    m.resolveRunAgent.mockResolvedValue({ id: AGENT, name: "Developer", instructions: null, model: "claude-sonnet-5" })
    const result = await startAgentThread(
      { workspaceId: WS, prompt: "Audit" },
      withEnv({ ...ENV_ON, AGENT_HARNESS: "antigravity", AGENT_ENABLED_HARNESSES: "claude,antigravity" }),
    )
    expect(result.structuredContent.ok).toBe(false)
    expect(code(result)).toBe("MODEL_HARNESS_MISMATCH")
    startedNothing()
  })
})
