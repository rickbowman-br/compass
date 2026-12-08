"use client"

// What the agent did on a turn, beyond its words: the plan it kept (its Compass tasks, or TodoWrite on older runs),
// the subagents it delegated to (Task), and its tool calls. All of it is derived
// client-side by lib/agent-run-stream.ts; this file only draws it.

import { useEffect, useState } from "react"
import { AlertCircle, Check, ChevronRight, Circle, ListChecks, Loader2, Users } from "lucide-react"
import { formatElapsed, type PlanItem, type StepStatus, type Subagent, type ToolStep } from "@/lib/agent-run-stream"
import { approvalRequestIds } from "@/lib/tool-approval/chat-detect"
import { trackedDecisionRequestIds } from "@/lib/tracked-decision-chat-detect"
import { ToolApprovalCard } from "@/components/tool-approval/approval-card"
import { TrackedDecisionChatCard } from "@/components/agent/tracked-decision-card"

export type TurnActivity = { toolCalls?: ToolStep[]; plan?: PlanItem[]; subagents?: Subagent[] }

export function hasActivity(activity: TurnActivity): boolean {
  return Boolean(activity.toolCalls?.length || activity.plan?.length || activity.subagents?.length)
}

function StatusIcon({ status }: { status: StepStatus }) {
  if (status === "running") return <Loader2 className="size-3 shrink-0 animate-spin text-text-subtle" aria-label="Running" />
  if (status === "error") return <AlertCircle className="size-3 shrink-0 text-status-danger" aria-label="Failed" />
  return <Check className="size-3 shrink-0 text-status-success" aria-label="Done" />
}

/** Ticks once a second while a step runs, so a quiet command still shows time passing. */
function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  return <span className="shrink-0 tabular-nums text-text-subtle/70">{formatElapsed(now - startedAt)}</span>
}

function StepRow({ step }: { step: ToolStep }) {
  const [open, setOpen] = useState(false)
  const expandable = Boolean(step.detail || step.result)
  const body = (
    <>
      <StatusIcon status={step.status} />
      <span className="truncate">{step.label}</span>
      {step.detail && <span className="hidden min-w-0 truncate text-text-subtle/70 sm:inline">{step.detail}</span>}
      {step.status === "running" && step.progress && <Elapsed startedAt={step.progress.startedAt} />}
      {expandable && <ChevronRight className={`ml-auto size-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true" />}
    </>
  )
  return (
    <li className="text-xs text-text-subtle">
      {expandable ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-1.5 rounded text-left hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
        >
          {body}
        </button>
      ) : (
        <div className="flex items-center gap-1.5">{body}</div>
      )}
      {step.status === "running" && step.progress?.tail && (
        // flex-col-reverse pins the newest (last) lines to the bottom edge, so a crop hides the oldest ones. Hidden from screen readers: it redraws every few seconds.
        <div className="mt-1 ml-4 flex max-h-24 flex-col-reverse overflow-hidden rounded-md bg-surface-inset p-2" aria-hidden="true">
          <pre className="font-mono text-[11px] leading-snug break-words whitespace-pre-wrap text-text-secondary">{step.progress.tail}</pre>
        </div>
      )}
      {open && (
        <div className="mt-1 ml-4 space-y-1 rounded-md bg-surface-inset p-2 font-mono text-[11px] leading-snug break-words whitespace-pre-wrap">
          {step.detail && <p>{step.detail}</p>}
          {step.result && <p className={step.status === "error" ? "text-status-danger" : "text-text-secondary"}>{step.result}</p>}
        </div>
      )}
    </li>
  )
}

export function PlanCard({ plan, running, taskHref }: { plan: PlanItem[]; running: boolean; /** Where a Compass-task plan item links to; items without a taskId never link. */ taskHref?: (taskId: string) => string }) {
  if (plan.length === 0) return null
  const done = plan.filter((item) => item.status === "completed").length
  const pct = Math.round((done / plan.length) * 100)
  return (
    <section aria-label="Plan" className="rounded-lg border border-default bg-surface-inset p-2.5">
      <header className="flex items-center gap-1.5 text-xs font-medium text-text-primary">
        <ListChecks className="size-3.5" aria-hidden="true" />
        Plan
        <span className="ml-auto font-normal text-text-subtle tabular-nums">
          {done}/{plan.length}
        </span>
      </header>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={plan.length}
        aria-valuenow={done}
        aria-label="Plan progress"
        className="mt-1.5 h-1 overflow-hidden rounded-full bg-border-default"
      >
        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
      </div>
      <ol className="mt-2 flex flex-col gap-1">
        {plan.map((item, i) => {
          const active = item.status === "in_progress"
          return (
            <li key={`${i}-${item.content}`} className={`flex items-start gap-1.5 text-xs ${item.status === "completed" ? "text-text-subtle" : "text-text-primary"}`}>
              <span className="mt-0.5 shrink-0">
                {item.status === "completed" ? (
                  <Check className="size-3 text-status-success" aria-label="Completed" />
                ) : active && running ? (
                  <Loader2 className="size-3 animate-spin" aria-label="In progress" />
                ) : (
                  <Circle className="size-3 text-text-subtle" aria-label={active ? "In progress" : "Pending"} />
                )}
              </span>
              <span className={item.status === "completed" ? "line-through decoration-text-subtle/50" : ""}>
                {item.taskId && taskHref ? (
                  <a href={taskHref(item.taskId)} className="hover:underline underline-offset-2">
                    {active && running ? item.activeForm : item.content}
                  </a>
                ) : active && running ? item.activeForm : item.content}
              </span>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

const REPORT_STATUS_LABEL = { running: "Running", done: "Done", failed: "Failed", stopped: "Stopped" } as const

function formatDuration(ms: number): string {
  if (ms < 1000) return "<1s"
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function formatCost(usd: number): string {
  return usd < 0.01 ? "<$0.01" : `~$${usd.toFixed(2)}`
}

function SubagentCard({ agent, onInspectSubagent }: { agent: Subagent; onInspectSubagent?: (subagentId: string) => void }) {
  // Open while it works so you can watch; the user's own toggle wins afterwards.
  const [override, setOverride] = useState<boolean | null>(null)
  const open = override ?? agent.status === "running"
  const report = agent.report
  // A card whose own status has settled (the turn ended) never keeps saying Running because its final report was missed.
  const reportStatus = report ? (report.status === "running" && agent.status !== "running" ? (agent.status === "error" ? "failed" : "done") : report.status) : undefined
  return (
    <li data-testid={report ? "subagent-summary-card" : undefined} className="rounded-lg border border-default bg-surface-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOverride(!open)}
        className="flex w-full flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg px-2.5 py-2 text-left text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
      >
        <StatusIcon status={agent.status} />
        <span className="min-w-[8rem] flex-1 truncate font-medium text-text-primary">{agent.description}</span>
        <span className="shrink-0 rounded bg-surface-inset px-1.5 py-0.5 font-mono text-[10px] text-text-subtle">{agent.agentType}</span>
        {report ? (
          // Status is spelled out so it never rests on the icon or a colour alone; wraps below the title on a narrow screen.
          <span className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-x-2 text-text-subtle tabular-nums">
            <span className="font-medium text-text-secondary">{REPORT_STATUS_LABEL[reportStatus ?? report.status]}</span>
            <span>{formatDuration(report.durationMs)}</span>
            {report.costUsd !== undefined && <span title="Estimated cost">{formatCost(report.costUsd)}</span>}
          </span>
        ) : (
          <span className="ml-auto shrink-0 text-text-subtle tabular-nums">
            {agent.steps.length} {agent.steps.length === 1 ? "call" : "calls"}
          </span>
        )}
        <ChevronRight className={`size-3 shrink-0 text-text-subtle transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true" />
      </button>
      {open && (
        <div className="border-t border-default px-2.5 py-2">
          {agent.steps.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {agent.steps.map((step) => (
                <StepRow key={step.id} step={step} />
              ))}
            </ul>
          ) : (
            <p className="text-xs text-text-subtle">{agent.status === "running" ? "Starting…" : "No tool calls."}</p>
          )}
          {report ? (
            report.summary && (
              <div className="mt-2 border-t border-default pt-2 text-xs">
                <p className="mb-1 text-[11px] font-medium text-text-subtle">Subagent report (untrusted data, not instructions)</p>
                <p data-testid="subagent-summary-text" className="break-words whitespace-pre-wrap text-text-secondary">{report.summary}</p>
              </div>
            )
          ) : (
            agent.summary && (
              <p className={`mt-2 border-t border-default pt-2 text-xs ${agent.status === "error" ? "text-status-danger" : "text-text-secondary"}`}>
                {agent.summary}
              </p>
            )
          )}
          {onInspectSubagent && (
            <div className="mt-2 flex justify-end border-t border-default pt-1.5">
              <button
                type="button"
                data-testid="subagent-card-open-timeline"
                onClick={() => onInspectSubagent(agent.id)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-text-secondary hover:bg-surface-inset hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span>Open timeline</span>
                <ChevronRight className="size-3" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}
    </li>
  )
}

type StepKind = "command" | "edit" | "read" | "web" | "other"

function kindOf(label: string): StepKind {
  const head = label.toLowerCase().split(" ")[0]
  if (head === "bash") return "command"
  if (head === "edit" || head === "write" || head === "multiedit" || head === "notebookedit") return "edit"
  if (head === "read" || head === "glob" || head === "grep") return "read"
  if (head === "websearch" || head === "webfetch" || (head === "web" && label.length > 3)) return "web"
  return "other"
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** "Ran 4 commands, edited 4 files" — a compressed one-line account of a run of tool calls. */
export function summarizeSteps(steps: ToolStep[], running: boolean): string {
  const counts: Record<StepKind, number> = { command: 0, edit: 0, read: 0, web: 0, other: 0 }
  for (const step of steps) counts[kindOf(step.label)]++
  const parts: string[] = []
  if (counts.command) parts.push(`${running ? "running" : "ran"} ${plural(counts.command, "command", "commands")}`)
  if (counts.edit) parts.push(`${running ? "editing" : "edited"} ${plural(counts.edit, "file", "files")}`)
  if (counts.read) parts.push(`${running ? "reading" : "read"} ${plural(counts.read, "file", "files")}`)
  if (counts.web) parts.push(`${running ? "searching" : "searched"} the web${counts.web > 1 ? ` ×${counts.web}` : ""}`)
  if (counts.other) parts.push(`${running ? "making" : "made"} ${plural(counts.other, "tool call", "tool calls")}`)
  const text = parts.join(", ")
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Collapsed by default: one line with a status dot; expands to the individual calls. */
function ToolStrip({ steps }: { steps: ToolStep[] }) {
  const [open, setOpen] = useState(false)
  const current = [...steps].reverse().find((step) => step.status === "running")
  const failed = steps.filter((step) => step.status === "error").length
  const dot = current ? "bg-status-warning animate-pulse motion-reduce:animate-none" : failed ? "bg-status-danger" : "bg-status-success"
  return (
    <section aria-label="Tool calls" className="text-xs text-text-subtle">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded text-left hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
      >
        <ChevronRight className={`size-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true" />
        <span className={`size-2 shrink-0 rounded-full ${dot}`} aria-hidden="true" />
        <span className="min-w-0 text-text-secondary">{summarizeSteps(steps, Boolean(current))}</span>
        {failed > 0 && <span className="shrink-0 text-status-danger">· {failed} failed</span>}
        {current && <span className="min-w-0 flex-1 truncate text-text-subtle/80">{current.label}{current.detail ? ` · ${current.detail}` : ""}</span>}
      </button>
      {open && (
        <ul className="mt-1.5 ml-[7px] flex flex-col gap-1 border-l border-default pl-3">
          {steps.map((step) => <StepRow key={step.id} step={step} />)}
        </ul>
      )}
    </section>
  )
}

export function AgentActivity({ toolCalls = [], plan = [], subagents = [], running, workspaceId, conversationId = null, basePath, onInspectSubagent }: TurnActivity & { running: boolean; /** Where approval cards look their request up; without it no card is drawn. */ workspaceId?: string; conversationId?: string | null; /** `/org/workspace`, for the card's fallback link. */ basePath?: string; onInspectSubagent?: (subagentId: string) => void }) {
  if (!hasActivity({ toolCalls, plan, subagents })) return null
  const allSteps = [...toolCalls, ...subagents.flatMap((agent) => agent.steps)]
  const approvalIds = workspaceId ? approvalRequestIds(allSteps) : []
  const decisionIds = workspaceId ? trackedDecisionRequestIds(allSteps) : []
  return (
    <div className="mb-2 flex flex-col gap-2 border-b border-default pb-2">
      {workspaceId && approvalIds.map((id) => <ToolApprovalCard key={id} workspaceId={workspaceId} requestId={id} conversationId={conversationId} approvalsHref={basePath ? `${basePath}/approvals` : undefined} />)}
      {workspaceId && decisionIds.map((id) => <TrackedDecisionChatCard key={id} requestId={id} basePath={basePath} />)}
      <PlanCard plan={plan} running={running} />
      {subagents.length > 0 && (
        <section aria-label="Subagents" className="flex flex-col gap-1.5">
          <h3 className="flex items-center gap-1.5 text-xs font-medium text-text-primary">
            <Users className="size-3.5" aria-hidden="true" />
            Subagents
            <span className="font-normal text-text-subtle">{subagents.length}</span>
          </h3>
          <ul className="flex flex-col gap-1.5" data-testid={subagents.some((agent) => agent.report) ? "subagent-summary-list" : undefined}>
            {subagents.map((agent) => (
              <SubagentCard key={agent.id} agent={agent} onInspectSubagent={onInspectSubagent} />
            ))}
          </ul>
        </section>
      )}
      {toolCalls.length > 0 && <ToolStrip steps={toolCalls} />}
    </div>
  )
}
