/**
 * The GitHub environment a launched run's sandbox gets (GH_TOKEN, AGENT_GITHUB_REPOS, git author), shared by the launch paths that
 * are not an interactive turn or a continuation (task assignment, start_agent_thread). Same recipe as those two: read the workspace's
 * GitHub config, mint a short-lived installation token, add the agent's git author.
 *
 * Best effort: any failure returns null, which leaves the shell off for that run. It must never fail the launch.
 */
import type { AppPrismaClient } from "@/lib/db"
import { readWorkspaceAgentGithub } from "@/lib/agent-github-repos"
import { mintAgentGithubEnv } from "@/lib/github-app-token"
import { gitAuthorEnv, readAgentGitAuthor } from "@/lib/agent-git-author"

export type GithubLaunchEnvReader = (prisma: AppPrismaClient, workspaceId: string, agentId: string | null) => Promise<Record<string, string> | null>

export const readGithubLaunchEnv: GithubLaunchEnvReader = async (prisma, workspaceId, agentId) => {
  try {
    const config = await readWorkspaceAgentGithub(prisma, workspaceId)
    const minted = await mintAgentGithubEnv(config.repos, config.access).catch(() => null)
    if (!minted) return null
    return { ...minted, ...(agentId ? gitAuthorEnv(await readAgentGitAuthor(prisma, agentId)) : {}) }
  } catch {
    return null
  }
}
