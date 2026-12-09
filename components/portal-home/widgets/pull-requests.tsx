"use client"

import { PullRequestsHomeCard } from "@/components/github/pull-requests-home-card"
import type { ResolvedWidgetData } from "@/lib/portal-home/data"
import {
  PULL_REQUESTS_MAX_ITEMS,
  type PullRequestsWidgetConfig,
} from "@/lib/portal-home/widgets/pull-requests"
import { SelectField, TextField } from "../form-controls"
import type { ConfigFormProps, RendererProps } from "../types"

type PullRequestsData = Extract<ResolvedWidgetData, { type: "pull_requests" }>

/** Team-only Home widget renderer wrapping the Studio Quiet PullRequestsHomeCard. */
export function PullRequestsWidgetRenderer({
  config,
  data,
}: RendererProps<PullRequestsWidgetConfig, PullRequestsData>) {
  return (
    <PullRequestsHomeCard
      orgSlug={data.orgSlug}
      workspaceSlug={data.workspaceSlug}
      title={config.title}
      maxItems={config.maxItems}
      defaultTab={config.defaultTab}
      defaultDensity={config.defaultDensity}
      configuredRepos={data.configuredRepos}
      settingsHref={data.settingsHref}
      className="h-full"
    />
  )
}

export function PullRequestsWidgetForm({
  config,
  onChange,
}: ConfigFormProps<PullRequestsWidgetConfig>) {
  return (
    <div className="flex flex-col gap-3">
      <TextField
        id="pr-widget-title"
        label="Title"
        value={config.title}
        max={80}
        required
        onChange={(title) => onChange({ ...config, title })}
      />
      <SelectField
        id="pr-widget-tab"
        label="Default tab"
        value={config.defaultTab}
        onChange={(defaultTab) =>
          onChange({ ...config, defaultTab: defaultTab as PullRequestsWidgetConfig["defaultTab"] })
        }
        options={[
          { value: "all", label: "All open PRs" },
          { value: "waiting_on_me", label: "Waiting on Me" },
          { value: "agent_prs", label: "Agent PRs" },
          { value: "merged", label: "Merged (7d)" },
        ]}
      />
      <SelectField
        id="pr-widget-density"
        label="Default density"
        value={config.defaultDensity}
        onChange={(defaultDensity) =>
          onChange({ ...config, defaultDensity: defaultDensity as PullRequestsWidgetConfig["defaultDensity"] })
        }
        options={[
          { value: "comfortable", label: "Comfortable" },
          { value: "compact", label: "Compact" },
        ]}
      />
      <SelectField
        id="pr-widget-max"
        label="Maximum PRs shown"
        value={String(config.maxItems)}
        onChange={(maxItems) => onChange({ ...config, maxItems: Number(maxItems) })}
        options={[5, 8, 12, 15, 20, PULL_REQUESTS_MAX_ITEMS].map((n) => ({
          value: String(n),
          label: String(n),
        }))}
      />
      <p className="text-xs leading-5 text-text-subtle">
        Team-only widget backed by your workspace&apos;s approved GitHub repositories. Never shown on the customer portal.
      </p>
    </div>
  )
}
