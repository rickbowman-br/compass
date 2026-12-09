import { readWorkspaceAgentRepos } from "@/lib/agent-github-repos"
import type { WidgetResolution } from "../data"
import { surfaceBase, type ResolveContext } from "./context"

/**
 * Team audience only (Pull Requests are internal): a customer resolution fails
 * closed before any workspace or GitHub query runs.
 */
export async function resolvePullRequests(ctx: ResolveContext): Promise<WidgetResolution> {
  if (ctx.audience !== "team") {
    return { available: false, reason: "Pull requests are internal and are not shown to customers." }
  }
  const configuredRepos = await readWorkspaceAgentRepos(ctx.prisma, ctx.workspace.id)
  return {
    available: true,
    data: {
      type: "pull_requests",
      orgSlug: ctx.workspace.orgSlug,
      workspaceSlug: ctx.workspace.workspaceSlug,
      configuredRepos,
      settingsHref: `${surfaceBase(ctx)}/settings`,
    },
  }
}
