// Universal ACP agent turn entry (strip-only TypeScript).
//
// Runs inside the sandbox as `node entry.ts` for any ACP-speaking harness profile
// (`antigravity`, `opencode-acp`, and future profiles). Speaks Compass's exact
// stdout + RunReporter callback contract (`AGENT_EVENT`, `AGENT_RESULT`, `AGENT_ERROR`,
// `AGENT_SESSION`), so the run stream, UI, and audit trail remain harness-agnostic.
//
// Env (passed at runCommand time, never baked into a snapshot):
//   AGENT_ACP_PROFILE        "antigravity" | "opencode-acp" (required)
//   AGENT_ACP_STATE_DIR      isolated state root inside sandbox (e.g. /vercel/sandbox/.acp-home)
//   AGENT_GITHUB_SHELL / GH_TOKEN / AGENT_GITHUB_REPOS / NPM_TOKEN   optional (DEVELOPER only): git + GitHub push setup, see setupGithub()
//   AGENT_SANDBOX_CLASS      "STANDARD" | "DEVELOPER" (default STANDARD)
//   AGENT_MODEL              optional model id to select via session/set_model or configOptions
//   AI_GATEWAY_API_KEY       optional (opencode-acp fallback when no subscription auth.json)
//   AGY_BIN / OPENCODE_BIN   optional binary path override
//   MCP_BASE_URL, MCP_TOKEN, AGENT_PROMPT, AGENT_SYSTEM_PROMPT, MCP_BYPASS_SECRET,
//   AGENT_MCP_CONNECTORS, AGENT_SESSION_ID, AGENT_SESSION_MODE,
//   AGENT_RUN_ID, AGENT_RUN_TOKEN, AGENT_RUN_HEARTBEAT_MS

import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import * as acp from "@agentclientprotocol/sdk"
import {
  AcpEventMapper,
  ANTIGRAVITY_EXECUTION_NOTE,
  ANTIGRAVITY_MCP_FALLBACK_NOTE,
  acpProcessEnv,
  applyRequestedAcpModel,
  buildAcpMcpServers,
  classifyAcpError,
  COMPASS_MCP_KEY,
  connectorSystemPromptSection,
  evaluateAcpPermission,
  executeAcpPromptWithFallback,
  extractAcpUsage,
  packAcpSession,
  parseConnectors,
  unpackAcpSession,
  WEB_SEARCH_MCP_KEY,
  webSearchModeFromEnv,
  type AcpPermissionRequestLike,
  type AcpProfileId,
  type AcpSessionMeta,
  type AcpSessionUpdateLike,
  type AcpUsageLike,
} from "./acp-adapter.ts"
import { gitAuthorFromEnv, prepareAcpGitConfig, REPOS_DIR } from "./github-access.ts"
import { startAcpMcpBridge, type StartedAcpMcpBridge } from "./acp-mcp-bridge.ts"
import {
  DEFAULT_HEARTBEAT_MS,
  formatTurnTimeoutMessage,
  normalizeTerminalErrorPayload,
  parseTurnTimeoutMs,
  RunReporter,
} from "./run-reporter.ts"

const MAX_AGENT_SESSION_BYTES = 4_000_000
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SESSION_IN_FILE = "session-in.jsonl.gz"
const SESSION_OUT_FILE = "session-out.jsonl.gz"
const FALLBACK_PROMPT_FILE = "fallback-prompt.txt"
const DEFAULT_TURN_TIMEOUT_MS = 4 * 60_000
const CANCEL_GRACE_MS = 5_000

let reporter: RunReporter | undefined

function emit(kind: "AGENT_EVENT" | "AGENT_RESULT" | "AGENT_ERROR" | "AGENT_SESSION", payload: unknown): void {
  process.stdout.write(`${kind} ${JSON.stringify(payload)}\n`)
}

function note(message: string): void {
  process.stderr.write(`[acp-turn-entry] ${message}\n`)
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required env var: ${name}`)
  return value
}

function resolveProfile(raw: string): AcpProfileId {
  if (raw === "antigravity" || raw === "opencode-acp") return raw
  throw new Error(`Unsupported AGENT_ACP_PROFILE: ${raw}`)
}

function resolveBinary(profile: AcpProfileId, cwd: string): { cmd: string; args: string[] } {
  if (profile === "antigravity") {
    const cmd = process.env.AGY_BIN?.trim() || "agy"
    return { cmd, args: ["acp", "--stdio", "--disable-telemetry"] }
  }
  const local = path.join(process.cwd(), "node_modules", ".bin", "opencode")
  const cmd = process.env.OPENCODE_BIN?.trim() || (existsSync(local) ? local : "opencode")
  return { cmd, args: ["acp", "--cwd", cwd] }
}

function ensureStateDirs(profile: AcpProfileId, stateDir: string): void {
  if (profile === "antigravity") {
    mkdirSync(path.join(stateDir, ".gemini", "antigravity-cli"), { recursive: true })
  } else {
    mkdirSync(path.join(stateDir, "config"), { recursive: true })
    mkdirSync(path.join(stateDir, "data", "opencode"), { recursive: true })
    mkdirSync(path.join(stateDir, "cache"), { recursive: true })
    mkdirSync(path.join(stateDir, "state"), { recursive: true })
  }
}

/**
 * DEVELOPER-class GitHub setup. Returns the clone workdir when git is ready, otherwise undefined (the turn then runs without GitHub).
 * Never throws: a failure here must not crash the turn.
 */
function setupGithub(stateDir: string): string | undefined {
  if (process.env.AGENT_GITHUB_SHELL !== "1" || !process.env.GH_TOKEN?.trim()) return undefined
  try {
    prepareAcpGitConfig({ author: gitAuthorFromEnv(process.env) })
  } catch (error) {
    note(`GitHub setup failed, continuing without GitHub push: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  if (process.env.NPM_TOKEN?.trim()) {
    try {
      // A REFERENCE to $NPM_TOKEN, never the token. Written only when a token exists because npm refuses to start when .npmrc names an unset variable.
      writeFileSync(
        path.join(stateDir, ".npmrc"),
        "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\n",
        { mode: 0o600 },
      )
    } catch (error) {
      note(`could not write .npmrc (continuing): ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return REPOS_DIR
}

async function applyRequestedModel(
  agent: acp.ClientContext,
  profile: AcpProfileId,
  sessionId: string,
  requestedModel: string | undefined,
  sessionResponse: AcpSessionMeta,
  onWarning: (warning: string) => void,
): Promise<void> {
  const outcome = await applyRequestedAcpModel({
    profile,
    requestedModel,
    sessionResponse,
    setModel: async (modelId) => {
      await agent.request("session/set_model", { sessionId, modelId })
    },
    setConfigModel: async (configId, modelId) => {
      await agent.request(acp.AGENT_METHODS.session_set_config_option, {
        sessionId,
        configId,
        value: modelId,
      })
    },
    note,
  })
  if (outcome.fellBackToDefault && outcome.warning) {
    onWarning(outcome.warning)
  }
}

async function uploadSessionBlob(
  baseUrl: string,
  headers: Record<string, string>,
  sessionId: string,
  harness: AcpProfileId,
  blob: Buffer,
): Promise<void> {
  if (blob.byteLength > MAX_AGENT_SESSION_BYTES) {
    note(`ACP session blob (${blob.byteLength} bytes) exceeds cap; skipping upload`)
    return
  }
  writeFileSync(SESSION_OUT_FILE, blob)
  emit("AGENT_SESSION", { sessionId, harness, bytes: blob.byteLength })

  const runId = process.env.AGENT_RUN_ID
  if (!runId || !SESSION_UUID_RE.test(sessionId)) return
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/internal/agent/runs/${runId}/session`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/gzip",
        "x-agent-session-id": sessionId,
        "x-agent-session-harness": harness,
      },
      body: new Uint8Array(blob),
    })
    if (!response.ok) {
      note(`session upload returned HTTP ${response.status}`)
    }
  } catch (error) {
    note(`session upload failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function shutdownChild(proc: ChildProcess, conn?: acp.ClientConnection): Promise<void> {
  try {
    conn?.close()
  } catch {
    // ignore close errors
  }
  if (proc.exitCode !== null || proc.killed) return
  try {
    proc.kill("SIGTERM")
  } catch {
    return
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL")
      } catch {
        // ignore
      }
      resolve()
    }, 3_000)
    timer.unref?.()
    proc.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function main(): Promise<void> {
  const profile = resolveProfile(requireEnv("AGENT_ACP_PROFILE"))
  const baseUrl = requireEnv("MCP_BASE_URL")
  const mcpToken = requireEnv("MCP_TOKEN")
  const prompt = requireEnv("AGENT_PROMPT")
  const systemPrompt = process.env.AGENT_SYSTEM_PROMPT ?? ""
  const bypassSecret = process.env.MCP_BYPASS_SECRET?.trim() || undefined
  const requestedModel = process.env.AGENT_MODEL?.trim() || undefined
  const sandboxClass: "STANDARD" | "DEVELOPER" = process.env.AGENT_SANDBOX_CLASS === "DEVELOPER" ? "DEVELOPER" : "STANDARD"
  const stateDir = process.env.AGENT_ACP_STATE_DIR?.trim() || (profile === "antigravity" ? "/vercel/sandbox/.acp-home" : "/vercel/sandbox/.acp-state")
  const gatewayApiKey = profile === "opencode-acp" ? process.env.AI_GATEWAY_API_KEY?.trim() || undefined : undefined

  const webSearchMode = webSearchModeFromEnv(process.env)
  const allowNativeWebSearch = webSearchMode === "native"
  const connectors = parseConnectors(process.env.AGENT_MCP_CONNECTORS, note)
  const connectorSlugs = connectors.map((c) => c.slug)
  const allowedMcpServers = [
    COMPASS_MCP_KEY,
    ...(webSearchMode === "compass" ? [WEB_SEARCH_MCP_KEY] : []),
    ...connectorSlugs,
  ]
  const webSearchUrl =
    webSearchMode === "compass"
      ? process.env.AGENT_WEB_SEARCH_URL?.trim() || `${baseUrl.replace(/\/+$/, "")}/api/agent/web-search/mcp`
      : undefined

  const runId = process.env.AGENT_RUN_ID
  const runToken = process.env.AGENT_RUN_TOKEN
  const callbackHeaders: Record<string, string> = {
    ...(runToken ? { authorization: `Bearer ${runToken}` } : {}),
    ...(bypassSecret ? { "x-vercel-protection-bypass": bypassSecret } : {}),
  }

  if (runId && runToken) {
    const trimmedBase = baseUrl.replace(/\/+$/, "")
    const parsedHb = Number(process.env.AGENT_RUN_HEARTBEAT_MS)
    const heartbeatMs = Number.isFinite(parsedHb) && parsedHb >= 1_000 ? parsedHb : DEFAULT_HEARTBEAT_MS
    reporter = new RunReporter(
      `${trimmedBase}/api/internal/agent/runs/${runId}/events`,
      `${trimmedBase}/api/internal/agent/runs/${runId}/heartbeat`,
      callbackHeaders,
      heartbeatMs,
      note,
    )
    reporter.start()
    reporter.enqueue("status", { phase: "running" })
  }

  ensureStateDirs(profile, stateDir)
  const githubWorkdir = sandboxClass === "DEVELOPER" ? setupGithub(stateDir) : undefined
  const workdir = githubWorkdir ?? process.cwd()
  const { cmd, args } = resolveBinary(profile, workdir)
  const childEnv = acpProcessEnv({
    profile,
    baseEnv: process.env,
    stateDir,
    sandboxClass,
    gatewayApiKey,
    ...(githubWorkdir ? { github: { ghToken: process.env.GH_TOKEN!.trim(), npmToken: process.env.NPM_TOKEN?.trim() || undefined } } : {}),
  })

  const mapper = new AcpEventMapper(connectorSlugs)
  const emitEvents = (events: ReturnType<AcpEventMapper["mapUpdate"]>) => {
    for (const ev of events) {
      const wrapped = { type: ev.type, message: ev }
      emit("AGENT_EVENT", wrapped)
      reporter?.enqueue("agent", wrapped)
    }
  }

  const proc: ChildProcess = spawn(cmd, args, {
    cwd: workdir,
    env: childEnv as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const stderrLines: string[] = []
  proc.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim()
    if (text) {
      stderrLines.push(text)
      if (stderrLines.length > 40) stderrLines.shift()
    }
  })

  let replayingHistory = false
  let activeAcpSessionId: string | undefined
  let mcpBridge: StartedAcpMcpBridge | undefined

  const stream = acp.ndJsonStream(
    Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
    Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>,
  )

  const app = acp
    .client({ name: "compass" })
    .onRequest(acp.CLIENT_METHODS.session_request_permission, ({ params }) => {
      const request = params as AcpPermissionRequestLike
      const outcome = evaluateAcpPermission(request, {
        sandboxClass,
        allowedMcpServers,
        allowBridgeTool: Boolean(mcpBridge),
        allowNativeWebSearch,
        githubShell: Boolean(githubWorkdir),
      })
      const picked = outcome.outcome
      const selected = picked.outcome === "selected" ? request.options?.find((o) => o.optionId === picked.optionId) : undefined
      if (!selected || selected.kind?.startsWith("reject")) {
        // Never log rawInput (it can carry commands with secrets); the shape is what's needed to see why a request was refused.
        note(`permission request denied: name=${request.toolCall?.name ?? "-"} title=${request.toolCall?.title ?? "-"} kind=${request.toolCall?.kind ?? "-"}`)
      }
      return outcome
    })
    .onNotification(acp.CLIENT_METHODS.session_update, ({ params }) => {
      if (replayingHistory) return
      const update = (params as { update?: AcpSessionUpdateLike } | undefined)?.update
      if (!update) return
      emitEvents(mapper.mapUpdate(update))
    })

  const conn = app.connect(stream)

  // Periodically check whether Compass canceled this run and forward session/cancel.
  let cancelSent = false
  const cancelPoll = setInterval(() => {
    if (!cancelSent && reporter?.canceledStatus && activeAcpSessionId) {
      cancelSent = true
      note(`run canceled (${reporter.canceledStatus}); sending ACP session/cancel`)
      void conn.agent.notify(acp.AGENT_METHODS.session_cancel, { sessionId: activeAcpSessionId }).catch(() => {})
    }
  }, 1_000)
  cancelPoll.unref?.()

  try {
    const initRes = (await conn.agent.request(acp.AGENT_METHODS.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "compass", version: "1.0.0" },
    })) as {
      agentCapabilities?: {
        loadSession?: boolean
        _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } }
      }
    }

    const upstreamMcpServers = buildAcpMcpServers({
      baseUrl,
      token: mcpToken,
      bypassSecret,
      webSearchUrl,
      connectors,
    })

    // Antigravity (`agy acp`) enforces a ~128-declaration eager cap and omits built-in
    // `call_mcp_tool`. Start a loopback-only authenticated bridge exposing a single
    // `call_mcp_tool` entry and prepend it so `agy` always keeps it Eager.
    if (profile === "antigravity") {
      mcpBridge = await startAcpMcpBridge({
        upstreamServers: upstreamMcpServers,
        sandboxClass,
        allowedUpstreamServers: allowedMcpServers,
      })
    }
    const mcpServers = mcpBridge ? [mcpBridge.serverConfig, ...upstreamMcpServers] : upstreamMcpServers

    const antigravityNotes =
      profile === "antigravity"
        ? `\n\n${ANTIGRAVITY_MCP_FALLBACK_NOTE}\n\n${ANTIGRAVITY_EXECUTION_NOTE}`
        : ""
    const fullSystemPrompt = systemPrompt + connectorSystemPromptSection(connectors) + antigravityNotes
    const supportsSystemPromptMeta = Boolean(initRes.agentCapabilities?._meta?.antigravity?.systemPrompt?.append)

    const openFreshSession = async (): Promise<AcpSessionMeta | null> => {
      const newParams: Record<string, unknown> = {
        cwd: workdir,
        mcpServers,
        ...(supportsSystemPromptMeta && fullSystemPrompt
          ? { _meta: { antigravity: { systemPrompt: { append: fullSystemPrompt } } } }
          : {}),
      }
      return (await conn.agent.request(
        acp.AGENT_METHODS.session_new,
        newParams as acp.NewSessionRequest,
      )) as AcpSessionMeta | null
    }

    // Attempt session/load when resuming a conversation in a persistent sandbox of the same class.
    let sessionRes: AcpSessionMeta | null = null
    let resumed = false

    const compassSessionId = process.env.AGENT_SESSION_ID?.trim()
    const sessionMode = process.env.AGENT_SESSION_MODE?.trim()
    if (sessionMode === "resume" && initRes.agentCapabilities?.loadSession && existsSync(SESSION_IN_FILE)) {
      const priorAcpId = unpackAcpSession(readFileSync(SESSION_IN_FILE), profile, sandboxClass)
      if (!priorAcpId) {
        note(`skipping session/load (session envelope absent, different harness, or different sandboxClass=${sandboxClass}); opening session/new`)
      } else {
        try {
          replayingHistory = true
          const loadRes = (await conn.agent.request(acp.AGENT_METHODS.session_load, {
            sessionId: priorAcpId,
            cwd: workdir,
            mcpServers,
          })) as AcpSessionMeta | null
          sessionRes = { ...(loadRes ?? {}), sessionId: priorAcpId }
          resumed = true
          note(`resumed ACP session ${priorAcpId}`)
        } catch (error) {
          note(`session/load failed, falling back to session/new: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
          replayingHistory = false
        }
      }
    }

    if (!resumed) {
      sessionRes = await openFreshSession()
    }

    let acpSessionId = sessionRes?.sessionId
    if (!acpSessionId) throw new Error("ACP server returned no sessionId")
    activeAcpSessionId = acpSessionId

    let modelFallbackWarned = false
    const emitModelWarning = (warning: string) => {
      if (modelFallbackWarned) return
      modelFallbackWarned = true
      note(warning)
      reporter?.enqueue("status", { phase: "running", warning })
      mapper.mapUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `> Note: ${warning}\n\n` },
      })
      emitEvents(mapper.flushText())
    }

    await applyRequestedModel(conn.agent, profile, acpSessionId, requestedModel, sessionRes ?? {}, emitModelWarning)

    // Build effective prompt: if resume failed (or fell back after missing trajectory) and
    // host provided a fallback prompt, use it; if systemPrompt could not be passed via _meta
    // on Turn 1 / fresh session, prepend it cleanly.
    const buildEffectivePrompt = (isResumed: boolean): string => {
      let effectivePrompt = prompt
      if (!isResumed && sessionMode === "resume" && existsSync(FALLBACK_PROMPT_FILE)) {
        effectivePrompt = readFileSync(FALLBACK_PROMPT_FILE, "utf8")
      }
      if (!isResumed && !supportsSystemPromptMeta && fullSystemPrompt) {
        effectivePrompt = `<system-instructions>\n${fullSystemPrompt}\n</system-instructions>\n\n${effectivePrompt}`
      }
      return effectivePrompt
    }

    const turnTimeoutMs = parseTurnTimeoutMs(process.env.AGENT_TURN_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS)
    const sendPromptWithTimeout = async (
      sessionId: string,
      promptText: string,
    ): Promise<{ stopReason?: string; usage?: AcpUsageLike }> => {
      let timedOut = false
      let promptTimer: NodeJS.Timeout | undefined
      let cancelGraceTimer: NodeJS.Timeout | undefined
      const timeoutError = () => {
        const err = new Error(formatTurnTimeoutMessage(turnTimeoutMs))
        err.name = "TurnTimeoutError"
        return err
      }
      try {
        return await new Promise<{ stopReason?: string; usage?: AcpUsageLike }>((resolve, reject) => {
          promptTimer = setTimeout(() => {
            timedOut = true
            note(`turn exceeded ${turnTimeoutMs}ms; sending session/cancel`)
            void conn.agent.notify(acp.AGENT_METHODS.session_cancel, { sessionId }).catch(() => {})
            cancelGraceTimer = setTimeout(() => {
              reject(timeoutError())
            }, CANCEL_GRACE_MS)
            cancelGraceTimer.unref?.()
          }, turnTimeoutMs)
          promptTimer.unref?.()

          void (
            conn.agent.request(acp.AGENT_METHODS.session_prompt, {
              sessionId,
              prompt: [{ type: "text", text: promptText }],
            }) as Promise<{ stopReason?: string; usage?: AcpUsageLike }>
          ).then(
            (res) => {
              if (timedOut) reject(timeoutError())
              else resolve(res)
            },
            (err) => {
              if (timedOut) reject(timeoutError())
              else reject(err)
            },
          )
        })
      } finally {
        if (promptTimer) clearTimeout(promptTimer)
        if (cancelGraceTimer) clearTimeout(cancelGraceTimer)
      }
    }

    const promptOutcome = await executeAcpPromptWithFallback({
      initialSessionId: acpSessionId,
      resumed,
      buildPrompt: buildEffectivePrompt,
      openFreshSession,
      applyModel: (sessionId, res) =>
        applyRequestedModel(conn.agent, profile, sessionId, requestedModel, res, emitModelWarning),
      sendPrompt: sendPromptWithTimeout,
      onSessionChange: (sessionId) => {
        activeAcpSessionId = sessionId
      },
      note,
    })
    acpSessionId = promptOutcome.sessionId
    const promptRes = promptOutcome.promptRes

    // Flush any trailing buffered assistant text.
    emitEvents(mapper.flushText())

    if (compassSessionId) {
      const packed = packAcpSession(profile, acpSessionId, sandboxClass)
      await uploadSessionBlob(baseUrl, callbackHeaders, compassSessionId, profile, packed)
    }

    const resultPayload = {
      text: mapper.finalText(),
      usage: extractAcpUsage(promptRes?.usage),
      stopReason: promptRes?.stopReason ?? "end_turn",
    }
    emit("AGENT_RESULT", resultPayload)
    if (reporter) {
      const delivered = await reporter.finish("result", resultPayload)
      if (!delivered) {
        note("terminal result callback was not acknowledged by server")
      }
    }
  } catch (error) {
    const classified = classifyAcpError(error, profile)
    if (stderrLines.length > 0 && classified.code !== "AUTH_REQUIRED") {
      note(`ACP stderr tail: ${stderrLines.slice(-5).join(" | ")}`)
    }
    const errPayload = normalizeTerminalErrorPayload({ message: classified.message, code: classified.code })
    emit("AGENT_ERROR", errPayload)
    if (reporter) {
      const delivered = await reporter.finish("error", errPayload)
      if (!delivered) {
        note("terminal error callback was not acknowledged by server")
      }
    }
    process.exitCode = 1
  } finally {
    clearInterval(cancelPoll)
    await shutdownChild(proc, conn)
    await mcpBridge?.close()
  }
}

main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error)
  const errPayload = normalizeTerminalErrorPayload({ message, code: "WORKER_REPORTED" })
  emit("AGENT_ERROR", errPayload)
  if (reporter) {
    const delivered = await reporter.finish("error", errPayload)
    if (!delivered) {
      note("terminal uncaught error callback was not acknowledged by server")
    }
  }
  process.exit(1)
})
