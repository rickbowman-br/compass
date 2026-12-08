import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ read: vi.fn(), mint: vi.fn(), author: vi.fn() }))
vi.mock("@/lib/agent-github-repos", () => ({ readWorkspaceAgentGithub: m.read }))
vi.mock("@/lib/github-app-token", () => ({ mintAgentGithubEnv: m.mint }))
vi.mock("@/lib/agent-git-author", () => ({
  readAgentGitAuthor: m.author,
  gitAuthorEnv: (author: { name: string; email: string } | null) => (author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email } : {}),
}))

import { readGithubLaunchEnv } from "@/lib/agent-launch-github"

const prisma = {} as never

beforeEach(() => {
  vi.clearAllMocks()
  m.read.mockResolvedValue({ repos: ["acme/app"], access: "WRITE" })
  m.mint.mockResolvedValue({ GH_TOKEN: "ghs_x", AGENT_GITHUB_REPOS: "acme/app" })
  m.author.mockResolvedValue({ name: "Bot", email: "bot@acme.test" })
})

describe("readGithubLaunchEnv", () => {
  it("mints for the workspace's repos and adds the agent's git author", async () => {
    expect(await readGithubLaunchEnv(prisma, "ws-1", "agent-1")).toEqual({ GH_TOKEN: "ghs_x", AGENT_GITHUB_REPOS: "acme/app", GIT_AUTHOR_NAME: "Bot", GIT_AUTHOR_EMAIL: "bot@acme.test" })
    expect(m.mint).toHaveBeenCalledWith(["acme/app"], "WRITE")
  })

  it("skips the author lookup when there is no agent", async () => {
    expect(await readGithubLaunchEnv(prisma, "ws-1", null)).toEqual({ GH_TOKEN: "ghs_x", AGENT_GITHUB_REPOS: "acme/app" })
    expect(m.author).not.toHaveBeenCalled()
  })

  it("returns null (shell off) instead of throwing when minting rejects or the config cannot be read", async () => {
    m.mint.mockRejectedValue(new Error("app not installed"))
    expect(await readGithubLaunchEnv(prisma, "ws-1", "agent-1")).toBeNull()
    m.read.mockRejectedValue(new Error("db down"))
    expect(await readGithubLaunchEnv(prisma, "ws-1", "agent-1")).toBeNull()
  })
})
