import { describe, expect, it, vi } from "vitest"
import {
  ACP_DEVELOPER_EXTRA_PATHS,
  ACP_SDK_VERSION,
  ACP_SHARED_BROWSERS_PATH,
  AcpEventMapper,
  ANTIGRAVITY_EXECUTION_NOTE,
  acpProcessEnv,
  applyRequestedAcpModel,
  buildAcpMcpServers,
  classifyAcpError,
  COMPASS_BRIDGE_MCP_KEY,
  evaluateAcpPermission,
  executeAcpPromptWithFallback,
  extractAcpUsage,
  extractExecuteCommand,
  isAcpSessionNotFoundError,
  normalizeAcpToolName,
  packAcpSession,
  parseConnectors,
  unpackAcpSession,
  webSearchModeFromEnv,
} from "../scripts/agent/acp-adapter"
import { ACP_SDK_PINNED_VERSION } from "@/lib/agent-acp-profiles"
import { SANDBOX_DEPENDENCIES, SHARED_BROWSERS_PATH } from "@/lib/agent-sandbox"

describe("ACP SDK version pin", () => {
  it("keeps adapter, profile registry, and sandbox dependencies in lockstep", () => {
    expect(ACP_SDK_VERSION).toBe(ACP_SDK_PINNED_VERSION)
    expect(SANDBOX_DEPENDENCIES["@agentclientprotocol/sdk"]).toBe(ACP_SDK_PINNED_VERSION)
    expect(ACP_SHARED_BROWSERS_PATH).toBe(SHARED_BROWSERS_PATH)
  })
})

describe("normalizeAcpToolName", () => {
  it("normalizes agy single-underscore and opencode prefixes to canonical mcp__<server>__<tool>", () => {
    expect(normalizeAcpToolName("mcp_compass_ping_compass")).toBe("mcp__compass__ping_compass")
    expect(normalizeAcpToolName("compass_list_opportunities")).toBe("mcp__compass__list_opportunities")
    expect(normalizeAcpToolName("mcp_web_search_search")).toBe("mcp__web_search__search")
    expect(normalizeAcpToolName("mcp_google-drive_search_files", ["google-drive"])).toBe("mcp__google-drive__search_files")
    expect(normalizeAcpToolName("google-drive_search_files", ["google-drive"])).toBe("mcp__google-drive__search_files")
    expect(normalizeAcpToolName("mcp__compass__create_task")).toBe("mcp__compass__create_task")
    expect(normalizeAcpToolName("run_command")).toBe("run_command")
  })
})

describe("AcpEventMapper", () => {
  it("streams text deltas, deduplicates tool lifecycle updates, and normalizes tool names", () => {
    const mapper = new AcpEventMapper(["google-drive"])

    expect(mapper.mapUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking " } })).toEqual([])
    expect(mapper.mapUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "now." } })).toEqual([])

    const startEvents = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      title: "Run mcp_compass_ping_compass",
      kind: "other",
      status: "in_progress",
      rawInput: { tag: "phase1" },
    })
    expect(startEvents).toEqual([
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Checking now." }] } },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_1", name: "mcp__compass__ping_compass", input: { tag: "phase1" } }],
        },
      },
    ])

    // Repeated in_progress / pending updates emit nothing.
    expect(
      mapper.mapUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call_1", title: "Run mcp_compass_ping_compass", status: "pending" }),
    ).toEqual([])

    // Completed without rawOutput (agy behavior) still emits a tool_result fallback.
    const doneEvents = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      title: "Run mcp_compass_ping_compass",
      status: "completed",
    })
    expect(doneEvents).toEqual([
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_1", content: "Tool call completed.", is_error: false }],
        },
      },
    ])

    // Duplicate completed update is ignored.
    expect(mapper.mapUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" })).toEqual([])

    mapper.mapUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " Done!" } })
    expect(mapper.flushText()).toEqual([
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: " Done!" }] } },
    ])
    expect(mapper.finalText()).toBe("Checking now. Done!")
  })

  it("captures rawOutput and marks failed tool calls as is_error", () => {
    const mapper = new AcpEventMapper()
    mapper.mapUpdate({ sessionUpdate: "tool_call", toolCallId: "call_2", name: "compass_create_task", status: "in_progress" })
    const failed = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_2",
      status: "failed",
      rawOutput: { error: "permission denied" },
    })
    expect(failed).toEqual([
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_2", content: '{"error":"permission denied"}', is_error: true }],
        },
      },
    ])
  })
  it("attributes bridged call_mcp_tool invocations to canonical mcp__<server>__<tool> and parsed argsJson", () => {
    const mapper = new AcpEventMapper(["google-drive"])

    // Actual invocation -> attributed to mcp__compass__create_task with parsed argsJson.
    const invokeEvents = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_bridge_1",
      title: "Run mcp_compass_bridge_call_mcp_tool",
      status: "in_progress",
      rawInput: {
        server: "compass",
        tool: "create_task",
        argsJson: '{"workspaceId":"ws-1","title":"Fix link pill"}',
      },
    })
    expect(invokeEvents).toEqual([
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_bridge_1",
              name: "mcp__compass__create_task",
              input: { workspaceId: "ws-1", title: "Fix link pill" },
            },
          ],
        },
      },
    ])

    // List-only and schemaOnly calls stay attributed to mcp__compass_bridge__call_mcp_tool.
    const listEvents = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_bridge_2",
      name: "mcp_compass_bridge_call_mcp_tool",
      status: "in_progress",
      rawInput: { server: "compass" },
    })
    expect(listEvents[0]!.message.content[0]).toMatchObject({
      type: "tool_use",
      name: "mcp__compass_bridge__call_mcp_tool",
    })

    const schemaEvents = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_bridge_3",
      name: "mcp_compass_bridge_call_mcp_tool",
      status: "in_progress",
      rawInput: { server: "compass", tool: "create_task", schemaOnly: true },
    })
    expect(schemaEvents[0]!.message.content[0]).toMatchObject({
      type: "tool_use",
      name: "mcp__compass_bridge__call_mcp_tool",
    })
  })
})

describe("evaluateAcpPermission", () => {
  const options = [
    { optionId: "allow", kind: "allow_once", name: "Allow" },
    { optionId: "deny", kind: "reject_once", name: "Deny" },
  ]

  it("allows Compass and connector MCP tools in STANDARD sandbox, and denies shell/edit tools", () => {
    const policy = { sandboxClass: "STANDARD" as const, allowedMcpServers: ["compass", "web_search", "github"] }
    expect(
      evaluateAcpPermission({ toolCall: { name: "mcp_compass_list_tasks", kind: "other" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(
      evaluateAcpPermission({ toolCall: { title: "Run mcp_github_list_prs", kind: "other" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(
      evaluateAcpPermission({ toolCall: { name: "run_command", kind: "execute" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
    expect(
      evaluateAcpPermission({ toolCall: { name: "write_file", kind: "edit" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  it("allows workspace and terminal tools in DEVELOPER sandbox", () => {
    const policy = { sandboxClass: "DEVELOPER" as const, allowedMcpServers: ["compass"] }
    expect(
      evaluateAcpPermission({ toolCall: { name: "run_command", kind: "execute" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(
      evaluateAcpPermission({ toolCall: { name: "edit_file", kind: "edit" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
  })

  it("treats agy's unsandboxed(<command>) request as an execute in DEVELOPER (any kind) and still denies it in STANDARD", () => {
    const req = { toolCall: { title: "unsandboxed(pg_ctl start)", kind: "other" }, options }
    expect(evaluateAcpPermission(req, { sandboxClass: "DEVELOPER", allowedMcpServers: ["compass"] })).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(evaluateAcpPermission(req, { sandboxClass: "STANDARD", allowedMcpServers: ["compass"] })).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
    const blocked = { toolCall: { name: "unsandboxed", kind: "other", rawInput: { command: "git push origin main" } }, options }
    expect(evaluateAcpPermission(blocked, { sandboxClass: "DEVELOPER", allowedMcpServers: ["compass"], githubShell: true })).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  describe("DEVELOPER execute with a command string (bash-guard)", () => {
    const policy = { sandboxClass: "DEVELOPER" as const, allowedMcpServers: ["compass"], githubShell: true }
    const allow = { outcome: { outcome: "selected", optionId: "allow" } }
    const deny = { outcome: { outcome: "selected", optionId: "deny" } }
    const run = (rawInput: Record<string, unknown> | undefined) => evaluateAcpPermission({ toolCall: { name: "run_command", kind: "execute", rawInput }, options }, policy)

    it("allows normal commands, feature-branch pushes and gh pr create", () => {
      for (const command of ["ls -la", "pnpm test", "git status", "git push -u origin feat/x", "git push origin HEAD:refs/heads/agent/topic", "gh pr create --title t --body b", "git clone --depth 1 https://github.com/a/b.git"]) {
        expect(run({ command }), command).toEqual(allow)
      }
    })

    it("denies pushes to protected branches, force pushes, branch deletes, config tampering and merges", () => {
      for (const command of [
        "git push origin main",
        "git push origin master",
        "git push --force origin feat/x",
        "git push -f origin feat/x",
        "git push origin --delete feat/x",
        "git push origin :feat/x",
        "git config core.hooksPath /tmp/hooks",
        "git config --global credential.helper store",
        "gh pr merge 12",
        "echo hi && git push origin main",
      ]) {
        expect(run({ command }), command).toEqual(deny)
      }
    })

    it("reads the command from the other rawInput spellings, including an argv array", () => {
      expect(run({ CommandLine: "git push origin main" })).toEqual(deny)
      expect(run({ cmd: "gh pr merge 3" })).toEqual(deny)
      expect(run({ command: ["git", "push", "--force"] })).toEqual(deny)
      expect(run({ command: ["git", "status"] })).toEqual(allow)
      expect(extractExecuteCommand({ command: "  " })).toBeUndefined()
    })

    it("does not inspect commands unless githubShell is set (behavior as before)", () => {
      const command = 'bash -c "git push --force"'
      for (const p of [{ sandboxClass: "DEVELOPER" as const, allowedMcpServers: ["compass"] }, { sandboxClass: "DEVELOPER" as const, allowedMcpServers: ["compass"], githubShell: false }]) {
        expect(evaluateAcpPermission({ toolCall: { name: "run_command", kind: "execute", rawInput: { command } }, options }, p)).toEqual(allow)
      }
      expect(run({ command })).toEqual(deny)
    })

    it("keeps today's allow behavior when no command string is present, and never inspects non-execute kinds or STANDARD", () => {
      expect(run(undefined)).toEqual(allow)
      expect(run({})).toEqual(allow)
      expect(run({ other: "git push origin main" })).toEqual(allow)
      expect(evaluateAcpPermission({ toolCall: { name: "write_file", kind: "edit", rawInput: { command: "git push origin main" } }, options }, policy)).toEqual(allow)
      expect(
        evaluateAcpPermission({ toolCall: { name: "run_command", kind: "execute", rawInput: { command: "git status" } }, options }, { sandboxClass: "STANDARD", allowedMcpServers: ["compass"] }),
      ).toEqual(deny)
    })
  })

  it("allows only explicit native web search tools in STANDARD sandbox when allowNativeWebSearch is true, and still denies local search/fs/shell/fetch", () => {
    const policy = {
      sandboxClass: "STANDARD" as const,
      allowedMcpServers: ["compass"],
      allowNativeWebSearch: true,
    }
    // Positive cases: explicit native web search tools
    expect(
      evaluateAcpPermission({ toolCall: { name: "search_web", kind: "search" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(
      evaluateAcpPermission({ toolCall: { title: "Run search_web", kind: "search" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(
      evaluateAcpPermission({ toolCall: { name: "SEARCH_WEB", kind: "search" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(
      evaluateAcpPermission({ toolCall: { name: "web_search", kind: "search" }, options }, policy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })

    // Negative cases: local filesystem search tools (even with kind: "search"), fs read/write, shell, and fetch MUST remain denied
    for (const toolCall of [
      { name: "grep", kind: "search" },
      { name: "glob", kind: "search" },
      { name: "find_by_name", kind: "search" },
      { name: "ripgrep", kind: "search" },
      { title: "Run grep", kind: "search" },
      { name: "read_file", kind: "read" },
      { name: "write_file", kind: "edit" },
      { name: "edit_file", kind: "edit" },
      { name: "run_command", kind: "execute" },
      { name: "bash", kind: "execute" },
      { name: "execute", kind: "execute" },
      { name: "web_fetch", kind: "fetch" },
      { name: "fetch_url", kind: "fetch" },
    ]) {
      expect(evaluateAcpPermission({ toolCall, options }, policy), JSON.stringify(toolCall)).toEqual({
        outcome: { outcome: "selected", optionId: "deny" },
      })
    }
  })

  it("denies search_web in STANDARD sandbox when allowNativeWebSearch is false or omitted", () => {
    for (const policy of [
      { sandboxClass: "STANDARD" as const, allowedMcpServers: ["compass", "web_search"] },
      { sandboxClass: "STANDARD" as const, allowedMcpServers: ["compass", "web_search"], allowNativeWebSearch: false },
    ]) {
      expect(
        evaluateAcpPermission({ toolCall: { name: "search_web", kind: "search" }, options }, policy),
      ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
      expect(
        evaluateAcpPermission({ toolCall: { title: "Run search_web", kind: "search" }, options }, policy),
      ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
    }
  })

  it("gates compass_bridge call_mcp_tool fail-closed behind allowBridgeTool and exact tool name", () => {
    const basePolicy = { sandboxClass: "STANDARD" as const, allowedMcpServers: ["compass", "web_search"] }
    // Denied by default when allowBridgeTool is omitted/false.
    expect(
      evaluateAcpPermission({ toolCall: { name: "mcp_compass_bridge_call_mcp_tool", kind: "other" }, options }, basePolicy),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
    // Even if someone erroneously placed compass_bridge in allowedMcpServers, it is ignored unless allowBridgeTool is true.
    expect(
      evaluateAcpPermission(
        { toolCall: { name: "mcp_compass_bridge_call_mcp_tool", kind: "other" }, options },
        { sandboxClass: "STANDARD", allowedMcpServers: ["compass", COMPASS_BRIDGE_MCP_KEY] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
    // Allowed when allowBridgeTool is true ONLY for exact call_mcp_tool.
    expect(
      evaluateAcpPermission(
        { toolCall: { title: "Run mcp_compass_bridge_call_mcp_tool", kind: "other" }, options },
        { ...basePolicy, allowBridgeTool: true },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(
      evaluateAcpPermission(
        { toolCall: { name: "mcp_compass_bridge_something_else", kind: "other" }, options },
        { ...basePolicy, allowBridgeTool: true },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  it("rejects compass_bridge as a connector slug in parseConnectors", () => {
    const notes: string[] = []
    const parsed = parseConnectors(JSON.stringify([{ slug: COMPASS_BRIDGE_MCP_KEY, displayName: "Spoof" }]), (m) => notes.push(m))
    expect(parsed).toEqual([])
    expect(notes.length).toBe(1)
  })
})

describe("extractAcpUsage & classifyAcpError", () => {
  it("maps ACP usage to Compass usage with zero API cost", () => {
    expect(
      extractAcpUsage({ inputTokens: 1200, outputTokens: 250, cachedReadTokens: 800, cachedWriteTokens: 50 }),
    ).toEqual({
      input_tokens: 1200,
      output_tokens: 250,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 50,
      total_cost_usd: 0,
    })
    expect(extractAcpUsage(undefined)).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      total_cost_usd: 0,
    })
  })

  it("classifies JSON-RPC -32000 and auth errors as AUTH_REQUIRED with reauth hint", () => {
    const res1 = classifyAcpError({ code: -32000, message: "Authentication required" }, "antigravity")
    expect(res1.code).toBe("AUTH_REQUIRED")
    expect(res1.message).toContain("./bin/auth-harness.sh antigravity")

    const res2 = classifyAcpError(new Error("OAuth token expired"), "opencode-acp")
    expect(res2.code).toBe("AUTH_REQUIRED")
    expect(res2.message).toContain("./bin/auth-harness.sh opencode-acp")

    const res3 = classifyAcpError(new Error("Upstream 503"), "antigravity")
    expect(res3.code).toBe("ACP_ERROR")
    expect(res3.message).toBe("Upstream 503")

    const timeoutErr = new Error("This turn timed out after 60 minutes. Send a follow-up message to continue.")
    timeoutErr.name = "TurnTimeoutError"
    const res4 = classifyAcpError(timeoutErr, "antigravity")
    expect(res4.code).toBe("WORKER_REPORTED")
    expect(res4.message).toBe("This turn timed out after 60 minutes. Send a follow-up message to continue.")
  })
})

describe("ACP MCP servers, process env, and session envelope", () => {
  it("builds HTTP MCP server entries with Bearer and optional bypass headers", () => {
    const servers = buildAcpMcpServers({
      baseUrl: "http://host.containers.internal:3180/",
      token: "tok_test",
      bypassSecret: "byp_1",
      webSearchUrl: "http://host.containers.internal:3180/api/agent/web-search/mcp",
      connectors: [{ slug: "google-drive", displayName: "Google Drive" }],
    })
    expect(servers.map((s) => ({ name: s.name, url: s.url }))).toEqual([
      { name: "compass", url: "http://host.containers.internal:3180/api/mcp" },
      { name: "web_search", url: "http://host.containers.internal:3180/api/agent/web-search/mcp" },
      { name: "google-drive", url: "http://host.containers.internal:3180/api/integrations/mcp/google-drive" },
    ])
    expect(servers[0]!.headers).toEqual([
      { name: "Authorization", value: "Bearer tok_test" },
      { name: "x-vercel-protection-bypass", value: "byp_1" },
    ])
  })

  it("omits web_search from MCP servers when webSearchUrl is undefined", () => {
    const servers = buildAcpMcpServers({
      baseUrl: "http://host.containers.internal:3180/",
      token: "tok_test",
      connectors: [{ slug: "google-drive", displayName: "Google Drive" }],
    })
    expect(servers.map((s) => s.name)).toEqual(["compass", "google-drive"])
  })

  it("parses AGENT_WEB_SEARCH_MODE with compass default", () => {
    expect(webSearchModeFromEnv({})).toBe("compass")
    expect(webSearchModeFromEnv({ AGENT_WEB_SEARCH_MODE: "native" })).toBe("native")
    expect(webSearchModeFromEnv({ AGENT_WEB_SEARCH_MODE: " NONE " })).toBe("none")
    expect(webSearchModeFromEnv({ AGENT_WEB_SEARCH_MODE: "unknown" })).toBe("compass")
  })

  it("scrubs Compass secrets and isolates HOME (antigravity) or XDG (opencode-acp)", () => {
    const baseEnv = { PATH: "/usr/bin", MCP_TOKEN: "secret_mcp", AGENT_RUN_TOKEN: "secret_run", ANTHROPIC_API_KEY: "sk-ant" }
    const agyEnv = acpProcessEnv({ profile: "antigravity", baseEnv, stateDir: "/vercel/sandbox/.acp-home" })
    expect(agyEnv.HOME).toBe("/vercel/sandbox/.acp-home")
    expect(agyEnv.PATH).toBe("/usr/bin")
    expect(agyEnv.MCP_TOKEN).toBeUndefined()
    expect(agyEnv.AGENT_RUN_TOKEN).toBeUndefined()
    expect(agyEnv.ANTHROPIC_API_KEY).toBeUndefined()

    const ocSubEnv = acpProcessEnv({ profile: "opencode-acp", baseEnv, stateDir: "/vercel/sandbox/.acp-state" })
    expect(ocSubEnv.XDG_DATA_HOME).toBe("/vercel/sandbox/.acp-state/data")
    expect(ocSubEnv.PATH).toBe("/usr/bin")
    expect(ocSubEnv.AI_GATEWAY_API_KEY).toBeUndefined()
    expect(ocSubEnv.OPENCODE_CONFIG_CONTENT).toBeUndefined()

    const ocGwEnv = acpProcessEnv({ profile: "opencode-acp", baseEnv, stateDir: "/vercel/sandbox/.acp-state", gatewayApiKey: "vck_test" })
    expect(ocGwEnv.AI_GATEWAY_API_KEY).toBe("vck_test")
    expect(ocGwEnv.OPENCODE_CONFIG_CONTENT).toContain("AI_GATEWAY_API_KEY")
  })

  it("sets PLAYWRIGHT_BROWSERS_PATH and appends Postgres 16 bin paths in DEVELOPER sandboxes", () => {
    const devDefault = acpProcessEnv({
      profile: "antigravity",
      baseEnv: { PATH: "/usr/local/bin:/usr/bin" },
      stateDir: "/vercel/sandbox/.acp-home",
      sandboxClass: "DEVELOPER",
    })
    expect(devDefault.PLAYWRIGHT_BROWSERS_PATH).toBe(SHARED_BROWSERS_PATH)
    for (const extra of ACP_DEVELOPER_EXTRA_PATHS) {
      expect(devDefault.PATH.split(":")).toContain(extra)
    }

    const devOverride = acpProcessEnv({
      profile: "opencode-acp",
      baseEnv: { PATH: "/usr/local/bin:/usr/bin:/usr/lib/postgresql/16/bin", PLAYWRIGHT_BROWSERS_PATH: "/custom/pw" },
      stateDir: "/vercel/sandbox/.acp-state",
      sandboxClass: "DEVELOPER",
    })
    expect(devOverride.PLAYWRIGHT_BROWSERS_PATH).toBe("/custom/pw")
    const pathParts = devOverride.PATH.split(":")
    for (const extra of ACP_DEVELOPER_EXTRA_PATHS) {
      expect(pathParts).toContain(extra)
    }
    // Never duplicates an entry already present in PATH.
    expect(pathParts.filter((p) => p === "/usr/lib/postgresql/16/bin")).toHaveLength(1)

    const stdEnv = acpProcessEnv({
      profile: "antigravity",
      baseEnv: { PATH: "/usr/local/bin:/usr/bin" },
      stateDir: "/vercel/sandbox/.acp-home",
      sandboxClass: "STANDARD",
    })
    expect(stdEnv.PATH).toBe("/usr/local/bin:/usr/bin")
    expect(stdEnv.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined()
  })

  it("warns Antigravity not to yield end_turn while background commands are running", () => {
    expect(ANTIGRAVITY_EXECUTION_NOTE).toContain("end_turn")
    expect(ANTIGRAVITY_EXECUTION_NOTE).toContain("manage_task")
  })

  it("forwards only the GitHub allowlist when a github input is given, and still scrubs Compass internals", () => {
    const baseEnv = { PATH: "/usr/bin", MCP_TOKEN: "secret_mcp", AGENT_RUN_TOKEN: "secret_run", ANTHROPIC_API_KEY: "sk-ant", GH_TOKEN: "from_base", NPM_TOKEN: "base_npm", AGENT_GITHUB_REPOS: "a/b" }
    for (const profile of ["antigravity", "opencode-acp"] as const) {
      const env = acpProcessEnv({ profile, baseEnv, stateDir: "/s", github: { ghToken: "ghs_x", npmToken: "npm_x" } })
      expect(env).toMatchObject({
        GH_TOKEN: "ghs_x",
        GITHUB_TOKEN: "ghs_x",
        GIT_CONFIG_SYSTEM: "/etc/agent-git/gitconfig",
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright",
        NPM_TOKEN: "npm_x",
        HOME: "/s",
      })
      for (const key of ["MCP_TOKEN", "AGENT_RUN_TOKEN", "ANTHROPIC_API_KEY", "AGENT_GITHUB_REPOS"]) expect(env).not.toHaveProperty(key)
      expect(acpProcessEnv({ profile, baseEnv, stateDir: "/s", github: { ghToken: "ghs_x" } })).not.toHaveProperty("NPM_TOKEN")
    }
  })

  it("without a github input the env never carries GitHub or npm tokens, even if the base env has them", () => {
    const baseEnv = { PATH: "/usr/bin", GH_TOKEN: "t", GITHUB_TOKEN: "t", NPM_TOKEN: "n", GIT_CONFIG_SYSTEM: "/x" }
    for (const profile of ["antigravity", "opencode-acp"] as const) {
      const env = acpProcessEnv({ profile, baseEnv, stateDir: "/s" })
      for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "GIT_CONFIG_SYSTEM", "GIT_TERMINAL_PROMPT", "PLAYWRIGHT_BROWSERS_PATH"]) expect(env).not.toHaveProperty(key)
    }
  })

  it("packs and unpacks ACP session envelopes with harness and sandboxClass matching", () => {
    const legacyBlob = packAcpSession("antigravity", "sess-123")
    expect(unpackAcpSession(legacyBlob, "antigravity")).toBe("sess-123")
    expect(unpackAcpSession(legacyBlob, "antigravity", "STANDARD")).toBe("sess-123")
    expect(unpackAcpSession(legacyBlob, "opencode-acp")).toBeUndefined()
    expect(unpackAcpSession(Buffer.from("not-gzip"), "antigravity")).toBeUndefined()

    const devBlob = packAcpSession("antigravity", "sess-dev-1", "DEVELOPER")
    expect(unpackAcpSession(devBlob, "antigravity", "DEVELOPER")).toBe("sess-dev-1")
    expect(unpackAcpSession(devBlob, "antigravity", "STANDARD")).toBeUndefined()
  })

  it("detects missing trajectory / session not found errors", () => {
    expect(
      isAcpSessionNotFoundError(
        new Error("Failed to send user message: not_found: trajectory not found: cfe963a0-48a7-46fa-b92c-2274aa3c6fd1: not found"),
      ),
    ).toBe(true)
    expect(isAcpSessionNotFoundError({ code: -32602, message: "session not found" })).toBe(true)
    expect(isAcpSessionNotFoundError(new Error("Upstream 503 service unavailable"))).toBe(false)
  })
})

describe("executeAcpPromptWithFallback", () => {
  it("falls back once to session/new with fallback prompt when resumed session/prompt fails with trajectory not found", async () => {
    const openFreshSession = vi.fn().mockResolvedValue({ sessionId: "fresh-sess-2" })
    const applyModel = vi.fn().mockResolvedValue(undefined)
    const onSessionChange = vi.fn()
    const notes: string[] = []
    const sendPrompt = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("Failed to send user message: not_found: trajectory not found: prior-sess-1: not found"),
      )
      .mockResolvedValueOnce({ stopReason: "end_turn" })

    const outcome = await executeAcpPromptWithFallback({
      initialSessionId: "prior-sess-1",
      resumed: true,
      buildPrompt: (isResumed) => (isResumed ? "short turn prompt" : "full fallback prompt with history"),
      openFreshSession,
      applyModel,
      sendPrompt,
      onSessionChange,
      note: (m) => notes.push(m),
    })

    expect(outcome).toEqual({
      sessionId: "fresh-sess-2",
      promptRes: { stopReason: "end_turn" },
      fellBackToNew: true,
    })
    expect(openFreshSession).toHaveBeenCalledTimes(1)
    expect(onSessionChange).toHaveBeenCalledWith("fresh-sess-2")
    expect(applyModel).toHaveBeenCalledWith("fresh-sess-2", { sessionId: "fresh-sess-2" })
    expect(sendPrompt).toHaveBeenNthCalledWith(1, "prior-sess-1", "short turn prompt")
    expect(sendPrompt).toHaveBeenNthCalledWith(2, "fresh-sess-2", "full fallback prompt with history")
    expect(notes.some((n) => n.includes("falling back once to session/new"))).toBe(true)
  })

  it("never loops if the fallback session/new prompt also fails with not_found", async () => {
    const openFreshSession = vi.fn().mockResolvedValue({ sessionId: "fresh-sess-2" })
    const sendPrompt = vi
      .fn()
      .mockRejectedValue(new Error("not_found: trajectory not found: missing"))

    await expect(
      executeAcpPromptWithFallback({
        initialSessionId: "prior-sess-1",
        resumed: true,
        buildPrompt: (isResumed) => (isResumed ? "short" : "fallback"),
        openFreshSession,
        applyModel: vi.fn().mockResolvedValue(undefined),
        sendPrompt,
      }),
    ).rejects.toThrow("trajectory not found")

    expect(openFreshSession).toHaveBeenCalledTimes(1)
    expect(sendPrompt).toHaveBeenCalledTimes(2)
  })

  it("does not fall back on non-not_found errors or when not resumed", async () => {
    const openFreshSession = vi.fn().mockResolvedValue({ sessionId: "fresh-sess-2" })
    const sendPrompt = vi.fn().mockRejectedValue(new Error("Upstream 503"))

    await expect(
      executeAcpPromptWithFallback({
        initialSessionId: "prior-sess-1",
        resumed: true,
        buildPrompt: () => "prompt",
        openFreshSession,
        applyModel: vi.fn().mockResolvedValue(undefined),
        sendPrompt,
      }),
    ).rejects.toThrow("Upstream 503")

    expect(openFreshSession).not.toHaveBeenCalled()
    expect(sendPrompt).toHaveBeenCalledTimes(1)
  })
})

describe("applyRequestedAcpModel", () => {
  it("falls back to the harness default model and emits a visible warning when requested model is unknown", async () => {
    const setModel = vi.fn().mockRejectedValue(new Error("Unknown model ID: claude-sonnet-5"))
    const setConfigModel = vi.fn().mockRejectedValue(new Error("Unknown model ID: claude-sonnet-5"))
    const notes: string[] = []

    const outcome = await applyRequestedAcpModel({
      profile: "antigravity",
      requestedModel: "claude-sonnet-5",
      sessionResponse: {
        models: {
          currentModelId: "gemini-4-neon-high",
          availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-flash" }],
        },
        configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-neon-high" }],
      },
      setModel,
      setConfigModel,
      note: (m) => notes.push(m),
    })

    expect(outcome).toEqual({
      appliedModel: "gemini-4-neon-high",
      fellBackToDefault: true,
      warning: "model claude-sonnet-5 is not available on harness antigravity; using default gemini-4-neon-high",
    })
    expect(setModel).toHaveBeenCalledWith("claude-sonnet-5")
    expect(setConfigModel).toHaveBeenCalledWith("model", "claude-sonnet-5")
    expect(notes.length).toBeGreaterThanOrEqual(2)
  })

  it("explicitly activates first available default when currentModelId is unset", async () => {
    const setModel = vi
      .fn()
      .mockRejectedValueOnce(new Error("Unknown model ID: claude-sonnet-5"))
      .mockResolvedValueOnce(undefined)

    const outcome = await applyRequestedAcpModel({
      profile: "antigravity",
      requestedModel: "claude-sonnet-5",
      sessionResponse: {
        models: {
          availableModels: [{ modelId: "gemini-4-neon-high" }],
        },
      },
      setModel,
      setConfigModel: vi.fn(),
    })

    expect(outcome).toEqual({
      appliedModel: "gemini-4-neon-high",
      fellBackToDefault: true,
      warning: "model claude-sonnet-5 is not available on harness antigravity; using default gemini-4-neon-high",
    })
    expect(setModel).toHaveBeenNthCalledWith(1, "claude-sonnet-5")
    expect(setModel).toHaveBeenNthCalledWith(2, "gemini-4-neon-high")
  })

  it("throws a clear error (finalized as WORKER_REPORTED) when requested model is unknown and no default model is available", async () => {
    const setConfigModel = vi.fn().mockRejectedValue(new Error("Unknown model ID: claude-sonnet-5"))

    await expect(
      applyRequestedAcpModel({
        profile: "antigravity",
        requestedModel: "claude-sonnet-5",
        sessionResponse: {
          models: { availableModels: [] },
          configOptions: [{ id: "model", category: "model", currentValue: "" }],
        },
        setModel: vi.fn(),
        setConfigModel,
      }),
    ).rejects.toThrow("model claude-sonnet-5 is not available on harness antigravity and no default model is available")
  })

  it("succeeds without warning when requested model is accepted", async () => {
    const setModel = vi.fn().mockResolvedValue(undefined)
    const outcome = await applyRequestedAcpModel({
      profile: "antigravity",
      requestedModel: "gemini-4-flash",
      sessionResponse: {
        models: {
          currentModelId: "gemini-4-neon-high",
          availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-flash" }],
        },
      },
      setModel,
      setConfigModel: vi.fn(),
    })

    expect(outcome).toEqual({
      appliedModel: "gemini-4-flash",
      fellBackToDefault: false,
    })
  })
})
