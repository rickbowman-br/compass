// Universal ACP harness adapter (pure functions, strip-only TypeScript).
//
// Translates Agent Client Protocol (ACP) wire shapes — verified in Phase 0 against
// `agy acp --stdio` (v1.5.14) and `opencode acp` (v1.19.3) on `@agentclientprotocol/sdk@2.12.1` —
// into Compass's harness-agnostic AGENT_EVENT / AGENT_RESULT / AGENT_ERROR contract.
//
// Written into the sandbox next to `acp-turn-entry.ts`, so it MUST stay strip-only
// TypeScript: no enums, namespaces, or parameter properties (guarded by
// `__tests__/agent-entry-scripts.test.ts`).

import { gunzipSync, gzipSync } from "node:zlib"
import { checkBashCommand } from "./bash-guard.ts"

/** Pinned: must match ACP_SDK_PINNED_VERSION in lib/agent-acp-profiles.ts (tested). */
export const ACP_SDK_VERSION = "2.12.1"

export const COMPASS_MCP_KEY = "compass"
export const WEB_SEARCH_MCP_KEY = "web_search"
export const COMPASS_BRIDGE_MCP_KEY = "compass_bridge"
export const CALL_MCP_TOOL_NAME = "call_mcp_tool"
const RESERVED_MCP_KEYS = [COMPASS_MCP_KEY, WEB_SEARCH_MCP_KEY, COMPASS_BRIDGE_MCP_KEY]
const CONNECTOR_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const MAX_CONNECTOR_GUIDANCE_CHARS = 2000
const SESSION_FORMAT = "compass-acp-session-v1"

export const ANTIGRAVITY_MCP_FALLBACK_NOTE =
  `Antigravity MCP note: agy acp omits built-in call_mcp_tool and MCP tools above its ~128-declaration eager cap. ` +
  `When a Compass tool (server "${COMPASS_MCP_KEY}", e.g. create_task, list_tasks, create_feedback, create_opportunity, update_roadmap_item), ` +
  `"${WEB_SEARCH_MCP_KEY}", or connected external MCP tool is missing from Eager, call mcp_${COMPASS_BRIDGE_MCP_KEY}_${CALL_MCP_TOOL_NAME} with ` +
  `{"server":"<serverName>"} to list tools, {"server":"<serverName>","tool":"<toolName>","schemaOnly":true} to read its inputSchema ` +
  `(or read <appDataDir>/mcp/<serverName>/<toolName>.json when local file reads are enabled), and ` +
  `{"server":"<serverName>","tool":"<toolName>","argsJson":"{...}"} to invoke it.`

export const ANTIGRAVITY_EXECUTION_NOTE =
  `Antigravity execution note: Before multi-step tool runs and between major phases, emit a brief 1-sentence prose status update so the user can follow progress live instead of seeing only silent tool calls. ` +
  `Batch independent read, search, and MCP tool calls in parallel within the same turn whenever one call does not depend on another's output. ` +
  `Compass ACP turns terminate the agent process immediately on end_turn — reactive wakeup does NOT fire after you stop calling tools. ` +
  `Never yield a final response while a non-daemon run_command task (such as a build, typecheck, lint, or test suite) is still running; stay in the turn and poll/wait via manage_task until it completes.`

export type AcpProfileId = "antigravity" | "opencode-acp"

export type AgentWebSearchMode = "compass" | "native" | "none"

/**
 * Web search mode handed down by the host (AGENT_WEB_SEARCH_MODE).
 * Defaults to "compass" when unset or unrecognized so direct/legacy callers keep existing behavior.
 */
export function webSearchModeFromEnv(env: Record<string, string | undefined>): AgentWebSearchMode {
  const raw = env.AGENT_WEB_SEARCH_MODE?.trim().toLowerCase()
  if (raw === "native" || raw === "none" || raw === "compass") return raw
  return "compass"
}

export type ConnectorRef = { slug: string; displayName: string; guidance?: string }

export type AcpMcpServerHttp = {
  type: "http"
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

export type AgentEventPayload = {
  type: "assistant" | "user"
  message: { role: "assistant" | "user"; content: Record<string, unknown>[] }
}

export type AcpSessionUpdateLike = {
  sessionUpdate?: string
  content?: { type?: string; text?: string } | Array<Record<string, unknown>>
  toolCallId?: string
  title?: string
  name?: string
  kind?: string
  status?: string
  rawInput?: Record<string, unknown>
  rawOutput?: unknown
}

export type AcpPermissionOptionLike = {
  optionId: string
  kind?: string
  name?: string
}

export type AcpPermissionRequestLike = {
  toolCall?: {
    toolCallId?: string
    title?: string
    name?: string
    kind?: string
    rawInput?: Record<string, unknown>
  }
  options?: AcpPermissionOptionLike[]
}

export type AcpPermissionOutcome =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } }

export type AcpUsageLike = {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  thoughtTokens?: number
  totalTokens?: number
}

export type CompassUsageResult = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  total_cost_usd: number
}

export type ClassifiedAcpError = {
  code: "AUTH_REQUIRED" | "ACP_ERROR" | "WORKER_REPORTED"
  message: string
}

// ── connectors & MCP servers ────────────────────────────────────────────────

export function parseConnectors(raw: string | undefined, note: (message: string) => void = () => {}): ConnectorRef[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    note("AGENT_MCP_CONNECTORS is not valid JSON; continuing with Compass only")
    return []
  }
  if (!Array.isArray(parsed)) {
    note("AGENT_MCP_CONNECTORS is not an array; continuing with Compass only")
    return []
  }
  const refs: ConnectorRef[] = []
  for (const entry of parsed) {
    const slug = (entry as { slug?: unknown } | null)?.slug
    if (typeof slug !== "string" || !CONNECTOR_SLUG_RE.test(slug) || RESERVED_MCP_KEYS.includes(slug) || refs.some((ref) => ref.slug === slug)) {
      note(`ignoring connector with unusable or reserved slug: ${JSON.stringify(slug)}`)
      continue
    }
    const displayName = (entry as { displayName?: unknown }).displayName
    const guidance = (entry as { guidance?: unknown }).guidance
    refs.push({
      slug,
      displayName: typeof displayName === "string" && displayName ? displayName : slug,
      ...(typeof guidance === "string" && guidance.trim() ? { guidance: guidance.trim().slice(0, MAX_CONNECTOR_GUIDANCE_CHARS) } : {}),
    })
  }
  return refs
}

export function buildAcpMcpServers(opts: {
  baseUrl: string
  token: string
  bypassSecret?: string
  webSearchUrl?: string
  connectors?: ConnectorRef[]
}): AcpMcpServerHttp[] {
  const base = opts.baseUrl.replace(/\/+$/, "")
  const headers: Array<{ name: string; value: string }> = [
    { name: "Authorization", value: `Bearer ${opts.token}` },
    ...(opts.bypassSecret ? [{ name: "x-vercel-protection-bypass", value: opts.bypassSecret }] : []),
  ]
  const servers: AcpMcpServerHttp[] = [
    { type: "http", name: COMPASS_MCP_KEY, url: `${base}/api/mcp`, headers },
  ]
  if (opts.webSearchUrl) {
    servers.push({ type: "http", name: WEB_SEARCH_MCP_KEY, url: opts.webSearchUrl, headers })
  }
  for (const connector of opts.connectors ?? []) {
    servers.push({
      type: "http",
      name: connector.slug,
      url: `${base}/api/integrations/mcp/${connector.slug}`,
      headers,
    })
  }
  return servers
}

export function connectorSystemPromptSection(connectors: ConnectorRef[]): string {
  if (connectors.length === 0) return ""
  const lines = connectors.map((c) => `- ${c.displayName} (MCP server "${c.slug}")${c.guidance ? `: ${c.guidance}` : ""}`)
  return `\n\nConnected external tools:\n${lines.join("\n")}`
}

// ── tool-name normalization ─────────────────────────────────────────────────

function extractRawToolName(name?: string, title?: string): string {
  const trimmedName = name?.trim()
  if (trimmedName) return trimmedName
  const trimmedTitle = title?.trim()
  if (!trimmedTitle) return "unknown_tool"
  // `agy` formats MCP titles as `Run mcp_compass_ping_compass` when `name` is absent.
  const runMatch = trimmedTitle.match(/^Run\s+([A-Za-z0-9_.:-]+)$/)
  return runMatch ? runMatch[1]! : trimmedTitle
}

/**
 * Normalizes MCP tool names emitted by ACP harnesses to Compass's canonical
 * `mcp__<server>__<tool>` spelling (used by audit rows, mutation checks, and UI cards):
 *   - `mcp_compass_ping_compass` (agy single-underscore) -> `mcp__compass__ping_compass`
 *   - `compass_ping_compass`     (opencode prefix)       -> `mcp__compass__ping_compass`
 *   - `mcp__compass__ping_compass`                       -> unchanged
 *   - Built-in / non-MCP tools                           -> unchanged
 */
export function normalizeAcpToolName(rawName: string, connectorSlugs: readonly string[] = []): string {
  // Sort longest server name first so e.g. `compass_bridge` matches before `compass`.
  const servers = [COMPASS_MCP_KEY, WEB_SEARCH_MCP_KEY, COMPASS_BRIDGE_MCP_KEY, ...connectorSlugs].sort(
    (a, b) => b.length - a.length,
  )
  for (const server of servers) {
    if (rawName.startsWith(`mcp__${server}__`)) return rawName
    const agyPrefix = `mcp_${server}_`
    if (rawName.startsWith(agyPrefix) && rawName.length > agyPrefix.length) {
      return `mcp__${server}__${rawName.slice(agyPrefix.length)}`
    }
    const ocPrefix = `${server}_`
    if (rawName.startsWith(ocPrefix) && rawName.length > ocPrefix.length) {
      return `mcp__${server}__${rawName.slice(ocPrefix.length)}`
    }
  }
  return rawName
}

function isAllowedMcpTool(normalizedName: string, allowedMcpServers: readonly string[]): boolean {
  return allowedMcpServers.some((server) => server !== COMPASS_BRIDGE_MCP_KEY && normalizedName.startsWith(`mcp__${server}__`))
}

const BRIDGE_CANONICAL_TOOL = `mcp__${COMPASS_BRIDGE_MCP_KEY}__${CALL_MCP_TOOL_NAME}`

// ── permission evaluation ───────────────────────────────────────────────────

function selectPermissionOption(options: readonly AcpPermissionOptionLike[] | undefined, allow: boolean): AcpPermissionOutcome {
  if (!options || options.length === 0) return { outcome: { outcome: "cancelled" } }
  const preferredKinds = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"]
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind)
    if (match) return { outcome: { outcome: "selected", optionId: match.optionId } }
  }
  return { outcome: { outcome: "cancelled" } }
}

const DEVELOPER_ALLOWED_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "fetch", "think", "other"])

/**
 * Explicit native web search tool names allowed in STANDARD sandboxes when the host enables
 * native web search fallback (`AGENT_WEB_SEARCH_MODE=native`). Broad `kind === "search"` is
 * deliberately NEVER allowed here because local filesystem search tools (`grep`, `glob`,
 * `find_by_name`, `ripgrep`) also report `kind: "search"`.
 */
const NATIVE_WEB_SEARCH_TOOLS = new Set(["search_web", "web_search"])

function isNativeWebSearchTool(rawName: string): boolean {
  return NATIVE_WEB_SEARCH_TOOLS.has(rawName.toLowerCase())
}

/** Root-owned git config written by acp-turn-entry.ts (mirrors JAIL_GITCONFIG in github-access.ts; a test keeps them equal). */
const ACP_GIT_CONFIG_SYSTEM = "/etc/agent-git/gitconfig"

const COMMAND_INPUT_KEYS = ["command", "cmd", "commandLine", "CommandLine", "script"]

/**
 * The shell command an `execute` tool call is about to run, when the harness put one in `rawInput`. Different ACP agents spell the
 * field differently and some send an argv array; returns undefined when no command string can be found (the caller then keeps its
 * existing behavior rather than guessing).
 */
export function extractExecuteCommand(rawInput: Record<string, unknown> | undefined): string | undefined {
  if (!rawInput || typeof rawInput !== "object") return undefined
  for (const key of COMMAND_INPUT_KEYS) {
    const value = rawInput[key]
    if (typeof value === "string" && value.trim()) return value
    if (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string")) return (value as string[]).join(" ")
  }
  return undefined
}

/**
 * Enforces Compass's STANDARD vs DEVELOPER sandbox boundaries directly in the ACP
 * `session/request_permission` handler (so `--dangerously-skip-permissions` is never needed).
 *
 * - STANDARD: allows only tools belonging to `allowedMcpServers` (Compass MCP, `web_search`,
 *   connected third-party MCP gateways), plus the exact Antigravity dispatcher tool
 *   `mcp__compass_bridge__call_mcp_tool` when `allowBridgeTool` is explicitly enabled, plus
 *   explicit native web search tools (`search_web` / `web_search`) when `allowNativeWebSearch`
 *   is true. Denies local shell, filesystem (including local `kind: "search"` tools like
 *   `grep`/`glob`/`find_by_name`), and unknown tools.
 * - DEVELOPER: allows all `allowedMcpServers` tools plus workspace/terminal tool kinds. `execute` calls that carry a command string
 *   are, when `githubShell` is set (GitHub push configured), first checked with bash-guard (no push to protected branches, no force push, no branch delete, no git config tampering, no
 *   `gh pr merge`); a violation is denied. This is defense in depth: ACP CLIs run commands under their own uid (no agentbash jail), so
 *   GitHub branch protection is the enforcing control.
 */
export function evaluateAcpPermission(
  request: AcpPermissionRequestLike,
  policy: {
    sandboxClass: "STANDARD" | "DEVELOPER"
    allowedMcpServers: readonly string[]
    allowBridgeTool?: boolean
    allowNativeWebSearch?: boolean
    /** GitHub push is set up for this run (git config written). Only then are DEVELOPER `execute` commands checked with bash-guard. */
    githubShell?: boolean
  },
): AcpPermissionOutcome {
  const rawName = extractRawToolName(request.toolCall?.name, request.toolCall?.title)
  const normalized = normalizeAcpToolName(rawName, policy.allowedMcpServers)
  if (policy.allowBridgeTool && normalized === BRIDGE_CANONICAL_TOOL) {
    return selectPermissionOption(request.options, true)
  }
  if (isAllowedMcpTool(normalized, policy.allowedMcpServers)) {
    return selectPermissionOption(request.options, true)
  }
  if (policy.allowNativeWebSearch && isNativeWebSearchTool(rawName)) {
    return selectPermissionOption(request.options, true)
  }
  if (policy.sandboxClass === "DEVELOPER") {
    // `agy` runs shell commands inside its own terminal sandbox and, for a command that would leave it (e.g. `pg_ctl start`
    // binding a port, or writing outside the workspace), asks permission for `unsandboxed(<command>)`. That request is not
    // reliably tagged `kind: "execute"`, and denying it makes agy report "permission check failed ... user denied permission".
    // This DEVELOPER sandbox is already the isolation boundary, so treat it as the execute it is (bash-guard still applies).
    const declaredKind = request.toolCall?.kind?.toLowerCase() ?? "other"
    const kind = /unsandboxed/i.test(`${request.toolCall?.name ?? ""} ${request.toolCall?.title ?? ""}`) ? "execute" : declaredKind
    if (DEVELOPER_ALLOWED_KINDS.has(kind)) {
      if (kind === "execute" && policy.githubShell === true) {
        const command = extractExecuteCommand(request.toolCall?.rawInput)
        if (command !== undefined && !checkBashCommand(command).allowed) return selectPermissionOption(request.options, false)
      }
      return selectPermissionOption(request.options, true)
    }
  }
  return selectPermissionOption(request.options, false)
}

// ── event mapping ───────────────────────────────────────────────────────────

function assistantEvent(content: Record<string, unknown>[]): AgentEventPayload {
  return { type: "assistant", message: { role: "assistant", content } }
}

function userEvent(content: Record<string, unknown>[]): AgentEventPayload {
  return { type: "user", message: { role: "user", content } }
}

function formatToolResultContent(update: AcpSessionUpdateLike): string {
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    return typeof update.rawOutput === "string" ? update.rawOutput : JSON.stringify(update.rawOutput)
  }
  if (Array.isArray(update.content) && update.content.length > 0) {
    const texts: string[] = []
    for (const block of update.content) {
      const inner = (block as { content?: { text?: unknown }; text?: unknown }).content
      if (inner && typeof inner.text === "string") texts.push(inner.text)
      else if (typeof (block as { text?: unknown }).text === "string") texts.push((block as { text: string }).text)
    }
    if (texts.length > 0) return texts.join("\n")
  }
  // `agy` omits rawOutput/content on `tool_call_update` completed notifications.
  return update.status === "failed" ? "Tool call failed." : "Tool call completed."
}

/**
 * Folds streaming ACP `session/update` notifications into Compass's Agent SDK-shaped
 * `AGENT_EVENT` stream. Deduplicates repeated `tool_call` / `tool_call_update` events
 * by `toolCallId`, normalizes MCP tool names, and buffers assistant text deltas between
 * tool boundaries so each turn's transcript stays clean.
 */
export class AcpEventMapper {
  private readonly connectorSlugs: string[]
  private readonly toolUseEmitted = new Set<string>()
  private readonly toolResultEmitted = new Set<string>()
  private readonly toolNames = new Map<string, string>()
  private pendingText = ""
  private fullText = ""

  // Explicit field assignment (no parameter properties): strip-only TypeScript.
  constructor(connectorSlugs: string[] = []) {
    this.connectorSlugs = connectorSlugs
  }

  /** Flushes any buffered assistant text chunk as an assistant event. */
  flushText(): AgentEventPayload[] {
    if (!this.pendingText) return []
    const text = this.pendingText
    this.pendingText = ""
    return [assistantEvent([{ type: "text", text }])]
  }

  /** Complete assistant text accumulated across the turn. */
  finalText(): string {
    return this.fullText.trim()
  }

  mapUpdate(update: AcpSessionUpdateLike): AgentEventPayload[] {
    const kind = update.sessionUpdate
    if (kind === "agent_message_chunk") {
      const block = update.content as { type?: string; text?: string } | undefined
      if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        this.pendingText += block.text
        this.fullText += block.text
      }
      return []
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = update.toolCallId
      if (!id) return []
      const events: AgentEventPayload[] = []
      const rawName = extractRawToolName(update.name, update.title)
      const normalized = normalizeAcpToolName(rawName, this.connectorSlugs)
      const attributed = this.attributeBridgeCall(normalized, update.rawInput)
      if (!this.toolNames.has(id) || (update.name && update.name.trim())) {
        this.toolNames.set(id, attributed.name)
      }
      const toolName = this.toolNames.get(id) ?? attributed.name

      if (!this.toolUseEmitted.has(id)) {
        events.push(...this.flushText())
        this.toolUseEmitted.add(id)
        events.push(
          assistantEvent([
            {
              type: "tool_use",
              id,
              name: toolName,
              input: attributed.input,
            },
          ]),
        )
      }

      if ((update.status === "completed" || update.status === "failed") && !this.toolResultEmitted.has(id)) {
        this.toolResultEmitted.add(id)
        events.push(
          userEvent([
            {
              type: "tool_result",
              tool_use_id: id,
              content: formatToolResultContent(update),
              is_error: update.status === "failed",
            },
          ]),
        )
      }
      return events
    }

    return []
  }

  /**
   * Attributes bridged `call_mcp_tool` invocations to their canonical `mcp__<server>__<tool>`
   * name and parsed `argsJson` input so Compass mutation audit and UI tool cards remain accurate.
   * List-only and `schemaOnly` calls remain attributed to `mcp__compass_bridge__call_mcp_tool`.
   */
  private attributeBridgeCall(
    normalizedName: string,
    rawInput: Record<string, unknown> | undefined,
  ): { name: string; input: Record<string, unknown> } {
    const fallbackInput = rawInput && typeof rawInput === "object" ? rawInput : {}
    if (normalizedName !== BRIDGE_CANONICAL_TOOL || !rawInput || typeof rawInput !== "object") {
      return { name: normalizedName, input: fallbackInput }
    }
    if (rawInput.schemaOnly === true) {
      return { name: normalizedName, input: fallbackInput }
    }
    const server = typeof rawInput.server === "string" ? rawInput.server.trim() : ""
    const tool = typeof rawInput.tool === "string" ? rawInput.tool.trim() : ""
    const knownServers = [COMPASS_MCP_KEY, WEB_SEARCH_MCP_KEY, ...this.connectorSlugs]
    if (!server || !tool || tool === CALL_MCP_TOOL_NAME || !knownServers.includes(server)) {
      return { name: normalizedName, input: fallbackInput }
    }
    let parsedInput: Record<string, unknown> = fallbackInput
    if (typeof rawInput.argsJson === "string" && rawInput.argsJson.trim()) {
      try {
        const decoded = JSON.parse(rawInput.argsJson) as unknown
        if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
          parsedInput = decoded as Record<string, unknown>
        }
      } catch {
        // Keep rawInput if argsJson was malformed; dispatcher will reject it.
      }
    }
    return { name: `mcp__${server}__${tool}`, input: parsedInput }
  }
}

// ── usage & error classification ────────────────────────────────────────────

export function extractAcpUsage(usage: AcpUsageLike | null | undefined): CompassUsageResult {
  const input = typeof usage?.inputTokens === "number" && Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
  const output = typeof usage?.outputTokens === "number" && Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0
  const cacheRead = typeof usage?.cachedReadTokens === "number" && Number.isFinite(usage.cachedReadTokens) ? usage.cachedReadTokens : 0
  const cacheWrite = typeof usage?.cachedWriteTokens === "number" && Number.isFinite(usage.cachedWriteTokens) ? usage.cachedWriteTokens : 0
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    total_cost_usd: 0,
  }
}

const AUTH_ERROR_RE = /authentication required|unauthenticated|not authenticated|token expired|invalid[_ ]grant|unauthorized|please log ?in|auth(?:entication)? failed/i
const SESSION_NOT_FOUND_RE = /trajectory not found|session not found|\bnot_found\b|unknown session/i
const UNKNOWN_MODEL_RE = /unknown model|invalid model|model.*not found|unsupported model|not available/i

export function isUnknownAcpModelError(error: unknown): boolean {
  return UNKNOWN_MODEL_RE.test(extractErrorMessage(error))
}

export function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (typeof error === "object" && error !== null && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message
  }
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export function isAcpSessionNotFoundError(error: unknown): boolean {
  const message = extractErrorMessage(error)
  if (SESSION_NOT_FOUND_RE.test(message)) return true
  if (typeof error === "object" && error !== null && "data" in error) {
    const dataText = extractErrorMessage((error as { data?: unknown }).data)
    if (SESSION_NOT_FOUND_RE.test(dataText)) return true
  }
  return false
}

export function classifyAcpError(error: unknown, profile: AcpProfileId): ClassifiedAcpError {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined
  const rawMessage = extractErrorMessage(error)
  const reauthHint = profile === "antigravity" ? "./bin/auth-harness.sh antigravity" : "./bin/auth-harness.sh opencode-acp"

  if (error instanceof Error && error.name === "TurnTimeoutError") {
    return {
      code: "WORKER_REPORTED",
      message: rawMessage || "This turn timed out. Send a follow-up message to continue.",
    }
  }
  if (code === -32000 || AUTH_ERROR_RE.test(rawMessage)) {
    return {
      code: "AUTH_REQUIRED",
      message: `AUTH_REQUIRED: ${profile} subscription authentication is missing or expired. Re-authenticate on the homelab host (${reauthHint}).`,
    }
  }
  return {
    code: "ACP_ERROR",
    message: rawMessage || `${profile} ACP turn failed`,
  }
}

// ── scrubbed child environment ──────────────────────────────────────────────

const FORWARDED_BASE_VARS = ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const
const DEFAULT_BASE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
/** World-readable Chromium cache baked into the golden image (mirrors lib/agent-sandbox.ts SHARED_BROWSERS_PATH). */
export const ACP_SHARED_BROWSERS_PATH = "/opt/ms-playwright"
/** Postgres server binary directories (Debian PGDG and Amazon Linux) added to PATH in DEVELOPER sandboxes. */
export const ACP_DEVELOPER_EXTRA_PATHS = ["/usr/lib/postgresql/16/bin", "/usr/pgsql-16/bin"] as const

function appendPathEntries(basePath: string | undefined, extraEntries: readonly string[]): string {
  const existing = (basePath || DEFAULT_BASE_PATH).split(":").filter(Boolean)
  const seen = new Set(existing)
  for (const entry of extraEntries) {
    if (!seen.has(entry)) {
      existing.push(entry)
      seen.add(entry)
    }
  }
  return existing.join(":")
}

/**
 * Builds the scrubbed environment for the spawned ACP child process.
 * Never forwards Compass internal tokens (`MCP_TOKEN`, `AGENT_RUN_TOKEN`, `ANTHROPIC_API_KEY`, etc.).
 *
 * - `antigravity`: isolates via `HOME = stateDir` (`agy` rejects absolute `--app-data-dir`).
 * - `opencode-acp`: isolates via `XDG_*_HOME` under `stateDir`, optionally forwarding
 *   `AI_GATEWAY_API_KEY` only when falling back from subscription `auth.json`.
 * - Sets `PLAYWRIGHT_BROWSERS_PATH` (default `/opt/ms-playwright`) because overriding `HOME`
 *   otherwise hides the pre-installed Chromium cache, and appends PostgreSQL 16 server bin
 *   directories to `PATH` in `DEVELOPER` sandboxes.
 */
export function acpProcessEnv(opts: {
  profile: AcpProfileId
  baseEnv: Record<string, string | undefined>
  stateDir: string
  sandboxClass?: AcpSandboxClass
  gatewayApiKey?: string
  /**
   * DEVELOPER-class GitHub push (set only after acp-turn-entry.ts wrote the git config). Forwards exactly the GitHub token pair, the
   * git/gh non-interactive switches, the shared Chromium path and the optional npm token; nothing else from baseEnv.
   */
  github?: { ghToken: string; npmToken?: string }
}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of FORWARDED_BASE_VARS) {
    const value = opts.baseEnv[key]
    if (value) env[key] = value
  }
  if (opts.sandboxClass === "DEVELOPER") {
    env.PATH = appendPathEntries(env.PATH, ACP_DEVELOPER_EXTRA_PATHS)
    env.PLAYWRIGHT_BROWSERS_PATH = opts.baseEnv.PLAYWRIGHT_BROWSERS_PATH?.trim() || ACP_SHARED_BROWSERS_PATH
  }
  if (opts.github) {
    env.GH_TOKEN = opts.github.ghToken
    env.GITHUB_TOKEN = opts.github.ghToken
    env.GIT_CONFIG_SYSTEM = ACP_GIT_CONFIG_SYSTEM
    env.GIT_TERMINAL_PROMPT = "0"
    env.GH_PROMPT_DISABLED = "1"
    env.GH_NO_UPDATE_NOTIFIER = "1"
    env.PLAYWRIGHT_BROWSERS_PATH = opts.baseEnv.PLAYWRIGHT_BROWSERS_PATH?.trim() || ACP_SHARED_BROWSERS_PATH
    if (opts.github.npmToken) env.NPM_TOKEN = opts.github.npmToken
  }
  if (opts.profile === "antigravity") {
    return {
      ...env,
      HOME: opts.stateDir,
    }
  }
  // opencode-acp
  const opencodeConfig = opts.gatewayApiKey
    ? JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        provider: {
          vercel: {
            options: { apiKey: "{env:AI_GATEWAY_API_KEY}" },
          },
        },
        autoupdate: false,
      })
    : undefined

  return {
    ...env,
    HOME: opts.stateDir,
    XDG_CONFIG_HOME: `${opts.stateDir}/config`,
    XDG_DATA_HOME: `${opts.stateDir}/data`,
    XDG_CACHE_HOME: `${opts.stateDir}/cache`,
    XDG_STATE_HOME: `${opts.stateDir}/state`,
    ...(opts.gatewayApiKey ? { AI_GATEWAY_API_KEY: opts.gatewayApiKey } : {}),
    ...(opencodeConfig ? { OPENCODE_CONFIG_CONTENT: opencodeConfig } : {}),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
  }
}

// ── session envelope (persists ACP sessionId across turns) ──────────────────

export type AcpSandboxClass = "STANDARD" | "DEVELOPER"

export function packAcpSession(
  harness: AcpProfileId,
  acpSessionId: string,
  sandboxClass?: AcpSandboxClass,
): Buffer {
  return gzipSync(
    Buffer.from(
      JSON.stringify({
        format: SESSION_FORMAT,
        harness,
        sdkVersion: ACP_SDK_VERSION,
        acpSessionId,
        ...(sandboxClass ? { sandboxClass } : {}),
      }),
      "utf8",
    ),
  )
}

export function unpackAcpSession(
  bytes: Uint8Array,
  expectedHarness: AcpProfileId,
  expectedSandboxClass?: AcpSandboxClass,
): string | undefined {
  try {
    const parsed = JSON.parse(gunzipSync(bytes).toString("utf8")) as {
      format?: unknown
      harness?: unknown
      acpSessionId?: unknown
      sandboxClass?: unknown
    }
    if (
      parsed?.format !== SESSION_FORMAT ||
      parsed.harness !== expectedHarness ||
      typeof parsed.acpSessionId !== "string" ||
      !parsed.acpSessionId.trim()
    ) {
      return undefined
    }
    if (
      expectedSandboxClass &&
      (parsed.sandboxClass === "STANDARD" || parsed.sandboxClass === "DEVELOPER") &&
      parsed.sandboxClass !== expectedSandboxClass
    ) {
      return undefined
    }
    return parsed.acpSessionId.trim()
  } catch {
    return undefined
  }
}

export type AcpSessionMeta = {
  sessionId?: string
  models?: { currentModelId?: string; availableModels?: Array<{ modelId?: string }> } | null
  configOptions?: Array<{ id?: string; category?: string; currentValue?: string }> | null
}

export type ApplyAcpModelOutcome = {
  appliedModel?: string
  fellBackToDefault: boolean
  warning?: string
}

function resolveDefaultAcpModel(sessionResponse: AcpSessionMeta): string | undefined {
  const current = sessionResponse.models?.currentModelId?.trim()
  if (current) return current
  const modelOpt = sessionResponse.configOptions?.find((opt) => opt.category === "model" || opt.id === "model")
  const optCurrent = modelOpt?.currentValue?.trim()
  if (optCurrent) return optCurrent
  const firstAvailable = sessionResponse.models?.availableModels?.find((m) => typeof m.modelId === "string" && m.modelId.trim())
  return firstAvailable?.modelId?.trim() || undefined
}

/**
 * Applies `requestedModel` via ACP `session/set_model` or `session/set_config_option`.
 * When the harness rejects the requested model as unknown (e.g. a Claude model ID on
 * an Antigravity deployment), falls back explicitly to the harness default model and
 * returns a user-visible warning. If no default model is available (or activating the
 * default fails), throws so the worker finalizes the run with `WORKER_REPORTED`.
 */
export async function applyRequestedAcpModel(opts: {
  profile: AcpProfileId
  requestedModel: string | undefined
  sessionResponse: AcpSessionMeta
  setModel: (modelId: string) => Promise<void>
  setConfigModel: (configId: string, modelId: string) => Promise<void>
  note?: (message: string) => void
}): Promise<ApplyAcpModelOutcome> {
  const requestedModel = opts.requestedModel?.trim()
  const modelOpt = opts.sessionResponse.configOptions?.find((opt) => opt.category === "model" || opt.id === "model")
  if (!requestedModel) {
    return { appliedModel: resolveDefaultAcpModel(opts.sessionResponse), fellBackToDefault: false }
  }

  const hasAvailableModels = Boolean(opts.sessionResponse.models?.availableModels && opts.sessionResponse.models.availableModels.length > 0)
  if (hasAvailableModels && opts.sessionResponse.models?.currentModelId === requestedModel) {
    return { appliedModel: requestedModel, fellBackToDefault: false }
  }
  if (!hasAvailableModels && modelOpt?.currentValue === requestedModel) {
    return { appliedModel: requestedModel, fellBackToDefault: false }
  }

  let rejectedUnknown = false
  if (hasAvailableModels) {
    try {
      await opts.setModel(requestedModel)
      return { appliedModel: requestedModel, fellBackToDefault: false }
    } catch (error) {
      opts.note?.(`session/set_model(${requestedModel}) failed: ${extractErrorMessage(error)}`)
      if (isUnknownAcpModelError(error)) rejectedUnknown = true
    }
  }

  if (modelOpt?.id && modelOpt.currentValue !== requestedModel) {
    try {
      await opts.setConfigModel(modelOpt.id, requestedModel)
      return { appliedModel: requestedModel, fellBackToDefault: false }
    } catch (error) {
      opts.note?.(`session/set_config_option(model=${requestedModel}) failed: ${extractErrorMessage(error)}`)
      if (isUnknownAcpModelError(error)) rejectedUnknown = true
    }
  }

  if (!rejectedUnknown) {
    return { appliedModel: resolveDefaultAcpModel(opts.sessionResponse), fellBackToDefault: false }
  }

  const defaultModel = resolveDefaultAcpModel(opts.sessionResponse)
  if (!defaultModel) {
    throw new Error(`model ${requestedModel} is not available on harness ${opts.profile} and no default model is available`)
  }

  // If the harness did not already report `defaultModel` as active, select it explicitly.
  const alreadyActive =
    opts.sessionResponse.models?.currentModelId?.trim() === defaultModel || modelOpt?.currentValue?.trim() === defaultModel
  if (!alreadyActive) {
    let activated = false
    if (hasAvailableModels) {
      try {
        await opts.setModel(defaultModel)
        activated = true
      } catch (error) {
        opts.note?.(`fallback session/set_model(${defaultModel}) failed: ${extractErrorMessage(error)}`)
      }
    }
    if (!activated && modelOpt?.id) {
      try {
        await opts.setConfigModel(modelOpt.id, defaultModel)
        activated = true
      } catch (error) {
        opts.note?.(`fallback session/set_config_option(model=${defaultModel}) failed: ${extractErrorMessage(error)}`)
      }
    }
    if (!activated) {
      throw new Error(
        `model ${requestedModel} is not available on harness ${opts.profile} and fallback default ${defaultModel} could not be activated`,
      )
    }
  }

  return {
    appliedModel: defaultModel,
    fellBackToDefault: true,
    warning: `model ${requestedModel} is not available on harness ${opts.profile}; using default ${defaultModel}`,
  }
}

/**
 * Runs an ACP prompt turn with a single bounded fallback to `session/new` when a
 * resumed session's `session/load` succeeded on the wire but `session/prompt` fails
 * with a missing trajectory / session-not-found error (for example after switching
 * sandbox container classes or recreating a container whose `.acp-home` lacks the
 * prior trajectory). Never loops: falls back at most once.
 */
export async function executeAcpPromptWithFallback<TPromptResult>(opts: {
  initialSessionId: string
  resumed: boolean
  buildPrompt: (resumed: boolean) => string
  openFreshSession: () => Promise<AcpSessionMeta | null>
  applyModel: (sessionId: string, sessionRes: AcpSessionMeta) => Promise<void>
  sendPrompt: (sessionId: string, promptText: string) => Promise<TPromptResult>
  onSessionChange?: (sessionId: string) => void
  note?: (message: string) => void
}): Promise<{ sessionId: string; promptRes: TPromptResult; fellBackToNew: boolean }> {
  const effectivePrompt = opts.buildPrompt(opts.resumed)
  try {
    const promptRes = await opts.sendPrompt(opts.initialSessionId, effectivePrompt)
    return { sessionId: opts.initialSessionId, promptRes, fellBackToNew: false }
  } catch (error) {
    if (!opts.resumed || !isAcpSessionNotFoundError(error)) {
      throw error
    }
    opts.note?.(
      `session/prompt failed with missing trajectory after session/load; falling back once to session/new: ${extractErrorMessage(error)}`,
    )
  }

  const freshRes = await opts.openFreshSession()
  const freshSessionId = freshRes?.sessionId
  if (!freshSessionId) throw new Error("ACP server returned no sessionId on fallback session/new")
  opts.onSessionChange?.(freshSessionId)
  await opts.applyModel(freshSessionId, freshRes ?? {})
  const fallbackPrompt = opts.buildPrompt(false)
  const promptRes = await opts.sendPrompt(freshSessionId, fallbackPrompt)
  return { sessionId: freshSessionId, promptRes, fellBackToNew: true }
}
