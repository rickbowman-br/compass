import { describe, expect, it } from "vitest"
import {
  acpDeveloperSandboxPrompt,
  buildAgentEnv,
  DEVELOPER_MAX_TURNS,
  MIN_AGENT_TURN_TIMEOUT_MS,
  resolveAgentTurnTimeoutMs,
  resolveAgentWebSearchMode,
  TURN_TIMEOUT_HEADROOM_MS,
} from "@/lib/agent-run-sandbox"
import { DEFAULT_AGENT_RUN_BUDGET_MS, MAX_AGENT_RUN_BUDGET_MS } from "@/lib/agent-runs"
import { resolveAgentModel } from "@/lib/agent-model"

const base = { connectors: [], mcpBaseUrl: "https://compass.test", mcpToken: "t", prompt: "hi", workspaceId: "ws-1", systemPromptAppendices: [], pluginPaths: [], skillIds: [] }
function resolved(env: Record<string, string>) {
  const r = resolveAgentModel(env)
  if (!r.ok) throw new Error(r.message)
  return r
}

describe("buildAgentEnv model selection", () => {
  const anthropic = resolved({ ANTHROPIC_API_KEY: "k" })
  const bedrock = resolved({ AGENT_MODEL_PROVIDER: "bedrock", BEDROCK_API_KEY: "b" })

  it("applies an explicit override on the Anthropic API, ahead of the agent's own model", () => {
    const env = buildAgentEnv({ ...base, harness: "claude", model: anthropic, agent: { name: "A", instructions: null, model: "claude-opus-9" }, modelOverride: "claude-haiku-9" })
    expect(env.AGENT_MODEL).toBe("claude-haiku-9")
  })

  it("does NOT apply the override on Bedrock: the deployment's profile id stays", () => {
    const env = buildAgentEnv({ ...base, harness: "claude", model: bedrock, agent: { name: "A", instructions: null, model: "claude-opus-9" }, modelOverride: "claude-haiku-9" })
    expect(env.AGENT_MODEL).toBe("global.anthropic.claude-sonnet-5-5")
    expect(JSON.stringify(env)).not.toContain("claude-haiku-9")
  })

  it("an override without an agent still applies on the Anthropic API, and is ignored when null", () => {
    expect(buildAgentEnv({ ...base, harness: "claude", model: anthropic, modelOverride: "claude-haiku-9" }).AGENT_MODEL).toBe("claude-haiku-9")
    expect(buildAgentEnv({ ...base, harness: "claude", model: anthropic, modelOverride: null }).AGENT_MODEL).toBe("claude-sonnet-5")
  })

  it("applies the override on the opencode harness", () => {
    expect(buildAgentEnv({ ...base, harness: "opencode", gatewayApiKey: "g", modelOverride: "openai/gpt-9" }).AGENT_MODEL).toBe("openai/gpt-9")
  })
})

describe("buildAgentEnv web capability text per harness", () => {
  const claudeModel = resolved({ ANTHROPIC_API_KEY: "k" })

  it("tells the Claude harness it has web_fetch, with and without docs", () => {
    expect(buildAgentEnv({ ...base, harness: "claude", model: claudeModel }).AGENT_SYSTEM_PROMPT).toContain("web_fetch")
    expect(buildAgentEnv({ ...base, harness: "claude", model: claudeModel, docs: true }).AGENT_SYSTEM_PROMPT).toContain("web_fetch")
  })

  it("does not tell the opencode harness it has web_fetch or WebFetch", () => {
    for (const docs of [false, true]) {
      const prompt = buildAgentEnv({ ...base, harness: "opencode", gatewayApiKey: "g", docs, env: { AI_GATEWAY_API_KEY: "g" } }).AGENT_SYSTEM_PROMPT
      expect(prompt).toContain("web_search")
      expect(prompt).not.toContain("web_fetch")
      expect(prompt).not.toContain("WebFetch")
    }
  })
})

describe("resolveAgentWebSearchMode & buildAgentEnv AGENT_WEB_SEARCH_MODE", () => {
  const anthropic = resolved({ ANTHROPIC_API_KEY: "k" })
  const bedrock = resolved({ AGENT_MODEL_PROVIDER: "bedrock", BEDROCK_API_KEY: "b" })
  const claudeSub = resolved({ AGENT_MODEL_PROVIDER: "claude-subscription", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-sub" })

  it("uses compass mode whenever a Compass web-search backend is configured, even for subscription harnesses", () => {
    for (const hostEnv of [
      { VERCEL: "1" },
      { VERCEL_OIDC_TOKEN: "oidc" },
      { AI_GATEWAY_API_KEY: "vck" },
      { AGENT_WEB_SEARCH_BACKEND: "bedrock", BEDROCK_API_KEY: "bk" },
      { AGENT_WEB_SEARCH_BACKEND: "agentcore", AGENT_WEB_SEARCH_GATEWAY_URL: "https://gw.gateway.bedrock-agentcore.us-east-1.amazonaws.com/mcp" },
    ]) {
      expect(resolveAgentWebSearchMode({ harness: "claude", model: claudeSub, env: hostEnv })).toBe("compass")
      expect(resolveAgentWebSearchMode({ harness: "antigravity", env: hostEnv })).toBe("compass")
      expect(resolveAgentWebSearchMode({ harness: "claude", model: anthropic, env: hostEnv })).toBe("compass")
      expect(resolveAgentWebSearchMode({ harness: "opencode", env: hostEnv })).toBe("compass")
      expect(resolveAgentWebSearchMode({ harness: "opencode-acp", env: hostEnv })).toBe("compass")
    }
  })

  it("falls back to native mode only for subscription-backed harnesses when no backend is configured", () => {
    expect(resolveAgentWebSearchMode({ harness: "claude", model: claudeSub, env: {} })).toBe("native")
    expect(resolveAgentWebSearchMode({ model: claudeSub, env: {} })).toBe("native")
    expect(resolveAgentWebSearchMode({ harness: "antigravity", env: {} })).toBe("native")
  })

  it("uses none mode for non-subscription harnesses when no backend is configured", () => {
    expect(resolveAgentWebSearchMode({ harness: "claude", model: anthropic, env: {} })).toBe("none")
    expect(resolveAgentWebSearchMode({ harness: "claude", model: bedrock, env: {} })).toBe("none")
    expect(resolveAgentWebSearchMode({ harness: "opencode", env: {} })).toBe("none")
    expect(resolveAgentWebSearchMode({ harness: "opencode-acp", env: {} })).toBe("none")
  })

  it("forwards AGENT_WEB_SEARCH_MODE and matching capability wording from buildAgentEnv", () => {
    const claudeNative = buildAgentEnv({ ...base, harness: "claude", model: claudeSub, env: {} })
    expect(claudeNative.AGENT_WEB_SEARCH_MODE).toBe("native")
    expect(claudeNative.AGENT_SYSTEM_PROMPT).toContain("WebSearch")
    expect(claudeNative.AGENT_SYSTEM_PROMPT).toContain("web_fetch")

    const claudeCompass = buildAgentEnv({ ...base, harness: "claude", model: claudeSub, env: { VERCEL: "1" } })
    expect(claudeCompass.AGENT_WEB_SEARCH_MODE).toBe("compass")
    expect(claudeCompass.AGENT_SYSTEM_PROMPT).toContain("web_search")
    expect(claudeCompass.AGENT_SYSTEM_PROMPT).not.toContain("WebSearch")

    const claudeNone = buildAgentEnv({ ...base, harness: "claude", model: anthropic, env: {} })
    expect(claudeNone.AGENT_WEB_SEARCH_MODE).toBe("none")
    expect(claudeNone.AGENT_SYSTEM_PROMPT).toContain("Web search is not available")
    expect(claudeNone.AGENT_SYSTEM_PROMPT).toContain("web_fetch")

    const agyNative = buildAgentEnv({ ...base, harness: "antigravity", env: {} })
    expect(agyNative.AGENT_WEB_SEARCH_MODE).toBe("native")
    expect(agyNative.AGENT_SYSTEM_PROMPT).toContain("search_web")
    expect(agyNative.AGENT_SYSTEM_PROMPT).not.toContain("web_fetch")

    const agyCompass = buildAgentEnv({ ...base, harness: "antigravity", env: { AI_GATEWAY_API_KEY: "vck" } })
    expect(agyCompass.AGENT_WEB_SEARCH_MODE).toBe("compass")
    expect(agyCompass.AGENT_SYSTEM_PROMPT).toContain("web_search")
    expect(agyCompass.AGENT_SYSTEM_PROMPT).not.toContain("search_web")

    const ocAcpNone = buildAgentEnv({ ...base, harness: "opencode-acp", env: {} })
    expect(ocAcpNone.AGENT_WEB_SEARCH_MODE).toBe("none")
    expect(ocAcpNone.AGENT_SYSTEM_PROMPT).toContain("Web search and reading arbitrary URLs are not available")
  })
})

describe("developer turn cap", () => {
  const shellOn = { model: resolved({ ANTHROPIC_API_KEY: "sk-ant-test" }), connectors: [], mcpBaseUrl: "https://compass.test", mcpToken: "t", prompt: "hi", workspaceId: "ws-1", systemPromptAppendices: [], pluginPaths: [], skillIds: [], harness: "claude" as const, docs: true, githubEnv: { GH_TOKEN: "t", AGENT_GITHUB_REPOS: "acme/app" } }

  it("raises the SDK turn cap for developer turns with the shell on", () => {
    expect(buildAgentEnv({ ...shellOn, developer: { enabled: true } }).AGENT_MAX_TURNS).toBe(String(DEVELOPER_MAX_TURNS))
  })

  it("leaves other turns on the entry default", () => {
    expect("AGENT_MAX_TURNS" in buildAgentEnv({ ...shellOn, developer: { enabled: false } })).toBe(false)
    expect("AGENT_MAX_TURNS" in buildAgentEnv({ ...shellOn })).toBe(false)
  })
})

describe("resolveAgentTurnTimeoutMs & buildAgentEnv AGENT_TURN_TIMEOUT_MS", () => {
  const anthropic = resolved({ ANTHROPIC_API_KEY: "k" })

  it("derives turn timeout from durable run budget with headroom and sane lower/upper bounds", () => {
    expect(resolveAgentTurnTimeoutMs(undefined)).toBe(DEFAULT_AGENT_RUN_BUDGET_MS - TURN_TIMEOUT_HEADROOM_MS)
    expect(resolveAgentTurnTimeoutMs(60 * 60_000)).toBe(60 * 60_000 - TURN_TIMEOUT_HEADROOM_MS)
    expect(resolveAgentTurnTimeoutMs(20 * 60_000)).toBe(20 * 60_000 - TURN_TIMEOUT_HEADROOM_MS)
    // Never exceeds MAX_AGENT_RUN_BUDGET_MS minus headroom
    expect(resolveAgentTurnTimeoutMs(MAX_AGENT_RUN_BUDGET_MS * 3)).toBe(MAX_AGENT_RUN_BUDGET_MS - TURN_TIMEOUT_HEADROOM_MS)
    // Respects lower bound (30s) when budget is 60s or 45s
    expect(resolveAgentTurnTimeoutMs(60_000)).toBe(MIN_AGENT_TURN_TIMEOUT_MS)
    expect(resolveAgentTurnTimeoutMs(45_000)).toBe(MIN_AGENT_TURN_TIMEOUT_MS)
    // Never exceeds a small positive budget
    expect(resolveAgentTurnTimeoutMs(15_000)).toBe(15_000)
    // Invalid budgets fall back to default
    expect(resolveAgentTurnTimeoutMs(0)).toBe(DEFAULT_AGENT_RUN_BUDGET_MS - TURN_TIMEOUT_HEADROOM_MS)
    expect(resolveAgentTurnTimeoutMs(-5_000)).toBe(DEFAULT_AGENT_RUN_BUDGET_MS - TURN_TIMEOUT_HEADROOM_MS)
    expect(resolveAgentTurnTimeoutMs(Number.NaN)).toBe(DEFAULT_AGENT_RUN_BUDGET_MS - TURN_TIMEOUT_HEADROOM_MS)
  })

  it("passes AGENT_TURN_TIMEOUT_MS on durable runs for all harnesses and omits it on non-durable fallback", () => {
    const run = { runId: "run-1", workerToken: "tok", budgetMs: 60 * 60_000 }
    const expected = String(resolveAgentTurnTimeoutMs(60 * 60_000))

    expect(buildAgentEnv({ ...base, harness: "antigravity", run }).AGENT_TURN_TIMEOUT_MS).toBe(expected)
    expect(buildAgentEnv({ ...base, harness: "opencode-acp", run }).AGENT_TURN_TIMEOUT_MS).toBe(expected)
    expect(buildAgentEnv({ ...base, harness: "opencode", gatewayApiKey: "g", run }).AGENT_TURN_TIMEOUT_MS).toBe(expected)
    expect(buildAgentEnv({ ...base, harness: "claude", model: anthropic, run }).AGENT_TURN_TIMEOUT_MS).toBe(expected)

    // Non-durable SSE fallback (no `run`): omit AGENT_TURN_TIMEOUT_MS so entry scripts keep their 4-minute default.
    expect("AGENT_TURN_TIMEOUT_MS" in buildAgentEnv({ ...base, harness: "antigravity" })).toBe(false)
    expect("AGENT_TURN_TIMEOUT_MS" in buildAgentEnv({ ...base, harness: "opencode-acp" })).toBe(false)
    expect("AGENT_TURN_TIMEOUT_MS" in buildAgentEnv({ ...base, harness: "opencode", gatewayApiKey: "g" })).toBe(false)
  })
})

describe("ACP DEVELOPER sandbox operating brief", () => {
  it("injects accurate developer capabilities and runtime brief for ACP DEVELOPER runs with and without GitHub", () => {
    for (const harness of ["antigravity", "opencode-acp"] as const) {
      // With GitHub configured (PR #753 acpShell path): forwards GitHub/npm tokens and includes both GitHub shell + ACP operating brief.
      const withGithub = buildAgentEnv({
        ...base,
        harness,
        developer: { enabled: true, npmToken: "npm_secret" },
        githubEnv: { GH_TOKEN: "ghs_secret", AGENT_GITHUB_REPOS: "rbcodelabs/compass" },
      })
      expect(withGithub.AGENT_SANDBOX_CLASS).toBe("DEVELOPER")
      expect(withGithub.GH_TOKEN).toBe("ghs_secret")
      expect(withGithub.NPM_TOKEN).toBe("npm_secret")
      for (const prompt of [
        withGithub.AGENT_SYSTEM_PROMPT,
        // Without GitHub configured (non-GitHub ACP DEVELOPER path): no tokens forwarded, accurate local shell/filesystem framing + ACP operating brief.
        (() => {
          const withoutGithub = buildAgentEnv({
            ...base,
            harness,
            developer: { enabled: true, npmToken: "npm_secret" },
          })
          expect(withoutGithub.AGENT_SANDBOX_CLASS).toBe("DEVELOPER")
          expect(withoutGithub.GH_TOKEN).toBeUndefined()
          expect(withoutGithub.NPM_TOKEN).toBeUndefined()
          expect(withoutGithub.AGENT_SYSTEM_PROMPT).toContain(
            "Available host capabilities: compass.product_state, local workspace filesystem tools, and a developer sandbox shell.",
          )
          return withoutGithub.AGENT_SYSTEM_PROMPT
        })(),
      ]) {
        expect(prompt).not.toContain("Unavailable capabilities include local files, shell")
        expect(prompt).not.toContain("invoke a Skill or filesystem tool")
        expect(prompt).not.toContain("ghs_secret")
        expect(prompt).not.toContain("npm_secret")
        expect(prompt).toContain("/vercel/sandbox/repos/<repo>")
        expect(prompt).toContain("overrides any earlier line saying you are notified")
        if (harness === "antigravity") {
          // Only Antigravity starts the loopback bridge and has manage_task (scripts/agent/acp-turn-entry.ts).
          expect(prompt).toContain("manage_task")
          expect(prompt).toContain("mcp_compass_bridge_call_mcp_tool")
          expect(prompt).toContain("single-quoted HTML attributes")
        } else {
          expect(prompt).toContain("end_turn")
          expect(prompt).toContain("NOT notified")
          expect(prompt).not.toContain("manage_task")
          expect(prompt).not.toContain("compass_bridge")
          expect(prompt).not.toContain("single-quoted HTML attributes")
        }
        expect(prompt).not.toContain("/usr/local/bin/pnpm")
        expect(prompt).toContain("PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright")
        expect(prompt).toContain("--disable-dev-shm-usage")
        expect(prompt).toContain("/usr/lib/postgresql/16/bin")
        expect(prompt).toContain("/home/vercel-sandbox/pg-baked")
        expect(prompt).toContain("/opt/node/22.22.1/bin")
      }
      expect(withGithub.AGENT_SYSTEM_PROMPT).toContain("`rbcodelabs/compass`")
    }
  })

  it("keeps STANDARD ACP runs restricted without the developer operating brief", () => {
    for (const developer of [undefined, { enabled: false }]) {
      const env = buildAgentEnv({ ...base, harness: "antigravity", developer })
      expect(env.AGENT_SANDBOX_CLASS).toBe("STANDARD")
      expect(env.AGENT_SYSTEM_PROMPT).toContain("Unavailable capabilities include local files, shell")
      expect(env.AGENT_SYSTEM_PROMPT).toContain("invoke a Skill or filesystem tool")
      expect(env.AGENT_SYSTEM_PROMPT).not.toContain("Developer sandbox environment")
    }
  })

  it("omits approved repo sentence when none are provided", () => {
    expect(acpDeveloperSandboxPrompt("antigravity")).not.toContain("Approved repositories:")
    expect(acpDeveloperSandboxPrompt("antigravity", ["acme/web"])).toContain("Approved repositories: `acme/web`.")
  })
})
