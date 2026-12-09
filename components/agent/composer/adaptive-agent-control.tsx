"use client"

import { useId, useMemo, useState } from "react"
import { AtSign, Check, ChevronDown, Minus, Search, Sparkles, Wrench, X } from "lucide-react"

import { agentOptionsFor } from "@/components/agent/composer/agent-chip"
import { useNarrowViewport } from "@/components/agent/composer/use-narrow-viewport"
import { connectorsEnabledFor } from "@/components/agent/tools-menu"
import type { AgentChoices } from "@/components/agent/use-agent-choices"
import { modelLabelFor } from "@/components/agent/model-picker"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { AGENT_HARNESS_LABELS } from "@/lib/agent-harness-resolve"
import type { AgentParticipationMode } from "@/lib/agent-participation-mode"
import type { ComposerParticipationView } from "@/lib/chat-composer-state"
import { cn } from "@/lib/utils"

const MODEL_SEARCH_THRESHOLD = 8

type Props = {
  choices: AgentChoices
  agentValue: string
  defaultAgentName: string
  onAgentChange: (value: string) => void
  modelVisible: boolean
  modelValue: string
  defaultModelLabel: string
  onModelChange: (value: string) => void
  agentMode: AgentParticipationMode
  onAgentModeChange: (mode: AgentParticipationMode) => void
  shared: boolean
  participationView: ComposerParticipationView
  onInsertMention?: () => void
  disabled?: boolean
}

const PARTICIPATION_MODES: Array<{ value: AgentParticipationMode; label: string; hint: string }> = [
  { value: "AUTO", label: "Always", hint: "Responds automatically to every message." },
  { value: "MENTION_ONLY", label: "On @mention", hint: "Stays quiet unless someone types @Agent." },
  { value: "NONE", label: "Off", hint: "Humans-only thread until turned back on." },
]

function dotClassFor(tone: ComposerParticipationView["triggerTone"]): string {
  if (tone === "mention") return "bg-status-warning"
  if (tone === "off") return "bg-status-neutral"
  return "bg-primary"
}

function groupModelsByHarness(models: AgentChoices["models"]): Array<{ group: string; items: AgentChoices["models"] }> {
  const groups = new Map<string, AgentChoices["models"]>()
  for (const model of models) {
    const provider = model.harness ? AGENT_HARNESS_LABELS[model.harness] : "Models"
    const list = groups.get(provider) ?? []
    list.push(model)
    groups.set(provider, list)
  }
  return Array.from(groups.entries()).map(([group, items]) => ({ group, items }))
}

/**
 * Option C unified composer footer control (SOL-163 / ADR 799e0591).
 *
 * Replaces three separate bordered dropdown boxes (Agent, Participation, Model) and Tools
 * with a single quiet inline trigger (`Engineer ▾`). Model selection lives inside the
 * popover and surfaces a removable override pill (`Opus 4.6 ×`) only while non-default.
 */
export function AdaptiveAgentControl({
  choices,
  agentValue,
  defaultAgentName,
  onAgentChange,
  modelVisible,
  modelValue,
  defaultModelLabel,
  onModelChange,
  agentMode,
  onAgentModeChange,
  shared,
  participationView,
  onInsertMention,
  disabled = false,
}: Props) {
  const [openState, setOpen] = useState(false)
  const [modelQuery, setModelQuery] = useState("")
  const narrow = useNarrowViewport()
  const popupId = useId()

  if (disabled && openState) setOpen(false)
  const open = openState && !disabled

  const hasAgentChoices = choices.agents.length > 0
  const agentOptions = useMemo(
    () => (hasAgentChoices ? agentOptionsFor(choices, defaultAgentName) : []),
    [hasAgentChoices, choices, defaultAgentName],
  )
  const connectorsEnabled = connectorsEnabledFor(agentValue, choices.defaultAgentId, choices.agents)
  const showModelSearch = choices.models.length > MODEL_SEARCH_THRESHOLD
  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase()
    if (!q) return choices.models
    return choices.models.filter((m) => {
      const harnessLabel = m.harness ? AGENT_HARNESS_LABELS[m.harness].toLowerCase() : ""
      return m.label.toLowerCase().includes(q) || m.value.toLowerCase().includes(q) || harnessLabel.includes(q)
    })
  }, [choices.models, modelQuery])
  const groupedModels = useMemo(() => groupModelsByHarness(filteredModels), [filteredModels])
  const hasMultipleProviders = groupedModels.length > 1

  const activeOverrideLabel = modelValue ? modelLabelFor(choices, modelValue) : null
  const triggerAriaLabel = `Agent and model settings: ${participationView.triggerLabel}${activeOverrideLabel ? `, model ${activeOverrideLabel}` : ""}`

  const panelBody = (
    <div className="flex flex-col gap-3 text-xs">
      {hasAgentChoices && (
        <section aria-label="Agent">
          <div className="mb-1.5 px-1 text-[10.5px] font-semibold tracking-wider text-text-subtle uppercase">
            Agent
          </div>
          <div role="listbox" aria-label="Agent" className="flex flex-col gap-0.5">
            {agentOptions.map((option) => {
              const selected = option.value === agentValue
              return (
                <button
                  key={option.value || "__default__"}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-label={option.shared ? `${option.label} (shared)` : option.label}
                  onClick={() => onAgentChange(option.value)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-text-primary transition-colors hover:bg-surface-interactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    narrow && "min-h-10 text-sm",
                    selected && "bg-surface-interactive font-medium",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {option.label}
                    {option.shared && <span className="text-text-subtle"> (shared)</span>}
                  </span>
                  <Check className={cn("size-3.5 shrink-0 text-primary", !selected && "invisible")} aria-hidden="true" />
                </button>
              )
            })}
          </div>
        </section>
      )}

      {modelVisible && (
        <section aria-label="Model" className={hasAgentChoices ? "border-t border-default pt-2.5" : undefined}>
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="text-[10.5px] font-semibold tracking-wider text-text-subtle uppercase">
              Model
            </span>
            <span className="text-[11px] text-text-subtle">Hidden unless overridden</span>
          </div>
          {showModelSearch && (
            <div className="relative mb-1.5">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-text-subtle" aria-hidden="true" />
              <input
                type="search"
                value={modelQuery}
                onChange={(e) => setModelQuery(e.target.value)}
                placeholder="Filter models…"
                aria-label="Filter models"
                className="h-7 w-full rounded-md border border-default bg-surface-panel pr-2 pl-7 text-xs text-text-primary placeholder:text-text-subtle focus-visible:border-border-focus focus-visible:outline-none"
              />
            </div>
          )}
          <div role="listbox" aria-label="Model" className={cn("flex flex-col gap-0.5", !narrow && "max-h-56 overflow-y-auto")}>
            <button
              type="button"
              role="option"
              aria-selected={modelValue === ""}
              aria-label={`Default (${defaultModelLabel})`}
              onClick={() => {
                onModelChange("")
                setOpen(false)
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-text-primary transition-colors hover:bg-surface-interactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                narrow && "min-h-10 text-sm",
                modelValue === "" && "bg-surface-interactive font-medium",
              )}
            >
              <span className="min-w-0 flex-1 truncate">Default ({defaultModelLabel})</span>
              <Check className={cn("size-3.5 shrink-0 text-primary", modelValue !== "" && "invisible")} aria-hidden="true" />
            </button>

            {groupedModels.map((section) => (
              <div key={section.group} className="flex flex-col gap-0.5">
                {hasMultipleProviders && (
                  <div className="px-2 pt-1.5 pb-0.5 text-[10px] font-semibold tracking-wider text-text-subtle uppercase">
                    {section.group}
                  </div>
                )}
                {section.items.map((model) => {
                  const selected = model.value === modelValue
                  return (
                    <button
                      key={model.value}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      aria-label={model.label}
                      onClick={() => {
                        onModelChange(model.value)
                        setOpen(false)
                      }}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-text-primary transition-colors hover:bg-surface-interactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        narrow && "min-h-10 text-sm",
                        selected && "bg-surface-interactive font-medium",
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate">{model.label}</span>
                      <Check className={cn("size-3.5 shrink-0 text-primary", !selected && "invisible")} aria-hidden="true" />
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        </section>
      )}

      <section aria-label="Agent participation" className={(hasAgentChoices || modelVisible) ? "border-t border-default pt-2.5" : undefined}>
        <div className="mb-1.5 px-1 text-[10.5px] font-semibold tracking-wider text-text-subtle uppercase">
          Participation{shared ? " (shared)" : ""}
        </div>
        <div className="grid grid-cols-3 gap-1 rounded-lg border border-default bg-surface-inset p-0.5" role="group" aria-label="Agent participation mode">
          {PARTICIPATION_MODES.map((opt) => {
            const active = agentMode === opt.value
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => onAgentModeChange(opt.value)}
                className={cn(
                  "rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-surface-card text-text-primary shadow-xs"
                    : "text-text-subtle hover:text-text-primary",
                )}
              >
                {opt.label}
              </button>
            )
          })}
        </div>
        <p className="mt-1.5 px-1 text-[11px] text-text-subtle">
          {PARTICIPATION_MODES.find((m) => m.value === agentMode)?.hint}
        </p>
      </section>

      {choices.loaded && (
        <section aria-label="Tools available in this session" className="border-t border-default pt-2.5">
          <div className="mb-1 flex items-center gap-1.5 px-1 text-[10.5px] font-semibold tracking-wider text-text-subtle uppercase">
            <Wrench className="size-3" aria-hidden="true" />
            <span>Tools</span>
          </div>
          <ul className="flex flex-col gap-1 px-1">
            <li className="flex items-center gap-1.5 text-text-secondary">
              <Check className="size-3 text-status-success" aria-hidden="true" />
              <span>Compass (workspace tools)</span>
            </li>
            {choices.connectors.map((connector) => (
              <li key={connector.slug} data-testid={`tools-menu-${connector.slug}`} className="flex items-center gap-1.5">
                {connectorsEnabled ? (
                  <Check className="size-3 text-status-success" aria-hidden="true" />
                ) : (
                  <Minus className="size-3 text-text-subtle" aria-hidden="true" />
                )}
                <span className={connectorsEnabled ? "text-text-primary" : "text-text-subtle"}>
                  {connector.name}
                  {connector.access ? ` · ${connector.access}` : ""}
                </span>
                <span className="ml-auto text-[11px] text-text-subtle">{connectorsEnabled ? "On" : "Off"}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )

  const triggerClass = cn(
    "inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-text-secondary transition-colors",
    "hover:bg-surface-interactive hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    "disabled:pointer-events-none disabled:opacity-50",
    open && "bg-surface-interactive text-text-primary",
  )

  const triggerContent = (
    <>
      <span
        aria-hidden="true"
        className={cn("size-1.5 shrink-0 rounded-full", dotClassFor(participationView.triggerTone))}
      />
      <span className="truncate">{participationView.triggerLabel}</span>
      <ChevronDown className="size-3 shrink-0 text-text-subtle" aria-hidden="true" />
    </>
  )

  return (
    <div className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      {narrow ? (
        <>
          <button
            type="button"
            data-testid="composer-agent-trigger"
            aria-label={triggerAriaLabel}
            aria-haspopup="dialog"
            aria-controls={open ? popupId : undefined}
            aria-expanded={open}
            disabled={disabled}
            onClick={() => setOpen((v) => !v)}
            className={triggerClass}
          >
            {triggerContent}
          </button>
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetContent
              id={popupId}
              side="bottom"
              showCloseButton={false}
              raised
              aria-label="Agent and model settings"
              data-testid="composer-agent-sheet"
              className="max-h-[80dvh] gap-0 overflow-auto rounded-t-2xl p-3 pb-6"
            >
              <div aria-hidden="true" className="mx-auto mt-0.5 mb-2.5 h-1 w-9 rounded bg-border-strong" />
              <SheetTitle className="sr-only">Agent and model settings</SheetTitle>
              {panelBody}
            </SheetContent>
          </Sheet>
        </>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            data-testid="composer-agent-trigger"
            aria-label={triggerAriaLabel}
            aria-controls={open ? popupId : undefined}
            disabled={disabled}
            className={triggerClass}
          >
            {triggerContent}
          </PopoverTrigger>
          <PopoverContent
            id={popupId}
            side="top"
            align="start"
            sideOffset={8}
            aria-label="Agent and model settings"
            data-testid="composer-agent-popover"
            className="w-[min(300px,calc(100vw-1.5rem))] rounded-xl border border-default bg-popover p-3 text-popover-foreground shadow-lg"
          >
            {panelBody}
          </PopoverContent>
        </Popover>
      )}

      {/* Contextual model override pill: hidden while on default, removable with 1 click. */}
      {modelVisible && activeOverrideLabel && (
        <span
          data-testid="composer-model-override-pill"
          className="inline-flex h-6 max-w-[180px] items-center gap-1 rounded-full border border-primary/30 bg-primary/10 pr-1 pl-2 text-[11.5px] font-medium text-primary"
        >
          <Sparkles className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{activeOverrideLabel}</span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onModelChange("")}
            aria-label={`Reset model override (${activeOverrideLabel}) to default`}
            title="Reset to agent default model"
            className="grid size-4 shrink-0 place-items-center rounded-full hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
          >
            <X className="size-2.5" aria-hidden="true" />
          </button>
        </span>
      )}

      {/* Quick @mention insert chip in MENTION_ONLY mode when not yet mentioned. */}
      {participationView.showQuickMention && onInsertMention && (
        <button
          type="button"
          disabled={disabled}
          onClick={onInsertMention}
          data-testid="agent-quick-mention-pill"
          title={`Insert ${participationView.quickMentionText} so the agent replies to this turn`}
          className="inline-flex h-6 items-center gap-1 rounded-full border border-dashed border-status-warning/50 bg-status-warning-surface px-2 text-[11.5px] font-medium text-status-warning transition-colors hover:border-status-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
        >
          <AtSign className="size-3 shrink-0" aria-hidden="true" />
          <span>{participationView.quickMentionText.slice(1)}</span>
        </button>
      )}

      {/* Live indicator when the user explicitly @mentioned the agent in MENTION_ONLY mode. */}
      {participationView.invokedBadgeText && (
        <span
          data-testid="composer-agent-invoked-badge"
          className="inline-flex h-6 items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 text-[11.5px] font-medium text-primary"
        >
          {participationView.invokedBadgeText}
        </span>
      )}
    </div>
  )
}
