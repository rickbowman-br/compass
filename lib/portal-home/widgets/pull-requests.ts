import { z } from "zod"
import { requiredText } from "../fields"

export const PULL_REQUESTS_MAX_ITEMS = 25
export const PULL_REQUESTS_DEFAULT_TABS = ["all", "waiting_on_me", "agent_prs", "merged"] as const
export const PULL_REQUESTS_DENSITIES = ["comfortable", "compact"] as const

/**
 * Team-only Pull Requests & Merges widget (SOL-186 / ART-63 / TASK-250).
 * Pull requests are internal engineering/delivery data, so this widget is
 * forced to `visibility: "team"` and NEVER resolved or serialized on the
 * customer portal path (see resolvers/pull-requests.ts and schema.ts).
 */
export const pullRequestsConfig = z.object({
  title: requiredText(80),
  maxItems: z.number().int().min(3).max(PULL_REQUESTS_MAX_ITEMS).default(12),
  defaultTab: z.enum(PULL_REQUESTS_DEFAULT_TABS).default("all"),
  defaultDensity: z.enum(PULL_REQUESTS_DENSITIES).default("comfortable"),
})
export type PullRequestsWidgetConfig = z.infer<typeof pullRequestsConfig>

export const pullRequestsDefinition = {
  type: "pull_requests" as const,
  label: "Pull Requests & Merges",
  description: "Open PR triage queue, CI status, and merged PRs (team only)",
  defaultSize: "L" as const,
  configSchema: pullRequestsConfig,
  defaultConfig: (): PullRequestsWidgetConfig => ({
    title: "Pull Requests & Merges",
    maxItems: 12,
    defaultTab: "all",
    defaultDensity: "comfortable",
  }),
}
