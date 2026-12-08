/**
 * The sandbox entry script runs inside a microVM and executes on import, so it is
 * asserted as source text rather than called. What is pinned here is the tool
 * policy: every capability the agent gets must be declared, and nothing may be
 * inherited from the machine it happens to be running on.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const source = readFileSync("scripts/agent/turn-entry.ts", "utf8")

describe("agent entry capability-pack policy", () => {
  it("keeps plugins declarative while Compass owns MCP and no unscoped built-ins are exposed", () => {
    expect(source).toContain("skipMcpDiscovery: true")
    expect(source).toContain("strictMcpConfig: true")
    expect(source).toMatch(/settingSources:\s*\[\]/)
  })

  it("exposes no web built-in tool, and no built-in at all unless the host materialized docs", () => {
    // The list comes from agentTools() (scripts/agent/github-access.ts), whose output is
    // pinned in github-access.test.ts: the failure mode is additive drift, one more
    // "harmless" built-in at a time, none reviewed as a boundary change.
    // The only addition is PLANNING_TOOLS (subagent delegation); it is pinned below so widening it is a reviewed change.
    expect(source).toContain('tools: [...agentTools(Boolean(docsSession), githubShell, { nativeWebSearch: webSearchMode === "native" }), ...PLANNING_TOOLS],')
    expect(source).toContain('const PLANNING_TOOLS = ["Agent", "Task"]')
    // Bash exists only through the jail: it is added by agentTools() when githubShell is
    // true, and githubShell is set only after prepareBashJail() proved the jail user.
    // Nothing else may name it in `tools`.
    for (const forbidden of ["Bash", "MultiEdit", "NotebookEdit", "Grep", "Task", "Skill", "WebSearch", "WebFetch"]) {
      expect(source).not.toMatch(new RegExp(`tools:[^\\n]*"${forbidden}"`))
    }
    expect(source).toMatch(/prepareBashJail\(\{ docsRoot, note, author: gitAuthorFromEnv\(process\.env\), npmToken: [^\n]*\}\)\n\s+githubShell = true/)
    expect(source).toContain('...(githubShell ? ["Bash"] : []),')
    // Every Bash call goes through the policy + jail-rewrite hook, and the CLI gets the
    // GitHub token only on a shell turn.
    // (The optional second argument only hands the hook a progress tracker so a running command can show its output;
    // the policy check and the jail rewrite are unchanged.)
    expect(source).toContain("...(githubShell ? [{ matcher: BASH_MATCHER, hooks: [createBashPreToolUseHook(process.env, toolProgress ?")
    expect(source).toContain("env: scrubbedAgentEnv(process.env, { github: githubShell, npm: githubShell && process.env.AGENT_SANDBOX_CLASS === \"DEVELOPER\" }),")
  })

  it("ADR 0019: scopes the native file tools to the materialized doc tree via cwd", () => {
    // `allowedTools` does nothing under bypassPermissions (see the comment in
    // turn-entry.ts) -- `tools` is the real gate, and `cwd` is what keeps Read/
    // Write/Edit/Glob inside the doc tree.
    expect(source).toContain("...(docsSession && docsRoot ? { cwd: docsRoot } : {})")
  })

  it("admits Compass, web_search, web_fetch, docsfs plus the native doc-file tools (only with docs), and per-turn connector prefixes -- nothing wider", () => {
    // The literal is pinned rather than matched loosely because the failure mode
    // is a silent widening: `allowedTools: ["mcp__*"]`, or dropping the option
    // entirely, both leave a headless agent running in bypassPermissions mode with
    // no allowlist at all. `connectorToolPrefixes` is the only sanctioned way for
    // this list to grow, and it grows per turn from the grants that user holds.
    expect(source).toContain('...(docsSession ? ["mcp__docsfs", "Read", "Write", "Edit", "Glob"] : []),\n      ...(githubShell ? ["Bash"] : []),')
    expect(source).toContain(
      '"mcp__compass",\n      ...PLANNING_TOOLS,\n      ...(webSearchMode === "compass" ? ["mcp__web_search"] : webSearchMode === "native" ? ["WebSearch"] : []),\n      "mcp__web_fetch",',
    )
    // The SDK's built-in WebFetch is neither admitted nor allowed: it would run inside the sandbox, whose egress is deny-by-default.
    const allowedBlock = source.slice(source.indexOf("allowedTools: ["), source.indexOf("disallowedTools: ["))
    expect(allowedBlock).not.toContain('"WebFetch"')
    expect(source).toContain("...connectorToolPrefixes,")
    expect(source).not.toMatch(/allowedTools:\s*\[[^\]]*\*/)
  })

  it("ADR 0019: supersedes write_doc/delete_doc/move_doc for this agent with the native file tools", () => {
    // Comment/history/restore tools are deliberately NOT in this list -- there
    // is no clean filesystem shape for them (spec §2.5), so they stay reachable
    // over MCP exactly as they are for an external agent.
    expect(source).toContain('"mcp__compass__write_doc"')
    expect(source).toContain('"mcp__compass__delete_doc"')
    expect(source).toContain('"mcp__compass__move_doc"')
    expect(source).not.toContain('"mcp__compass__list_doc_history"')
    expect(source).not.toContain('"mcp__compass__restore_doc_version"')
    // The docId-addressed tools act on the saved doc directly and have no file
    // shape; they stay reachable, and stay out of the disallow list.
    for (const kept of ["edit_doc", "edit_canvas", "build_canvas_tree", "capture_canvas"]) {
      expect(source).not.toContain(`"mcp__compass__${kept}"`)
    }
    // ...but only the docs-materialized agent loses the MCP doc writers.
    expect(source).toContain('...(docsSession ? ["mcp__compass__write_doc", "mcp__compass__delete_doc", "mcp__compass__move_doc"] : []),')
  })

  it("ADR 0019: docs are file-shaped only when the host materialized them (claim-scoped runs keep MCP-only docs)", () => {
    expect(source).toContain("const docsRoot = DOCS_ROOT")
    expect(source).toContain("if (docsRoot) {")
    expect(source).toContain("...(docsSession ? { docsfs: buildDocsFsServer(docsSession, deletedByAgent) } : {}),")
    expect(source).not.toContain('requireEnv("DOCS_ROOT"')
  })

  it("ADR 0019: confines the file tools with a PreToolUse path guard and keeps run credentials out of the CLI's environment", () => {
    // Without the hook, `Read /proc/self/environ` returns every secret in this process.
    expect(source).toContain('from "./docs-path-guard.ts"')
    // Same guard and matcher; the only grants beyond the docs root are READ-ONLY roots (repo workdir for a shell turn,
    // plus the sibling uploads dir the host drops attached files into) and Read-only background task output files under the
    // private 0700 CLI temp root (shell turns only). Never a writable root.
    expect(source).toMatch(
      /\{\s*matcher: DOCS_GUARDED_TOOLS_MATCHER,\s*hooks: \[\s*createDocsPreToolUseHook\(docsRoot, \{\s*readOnlyRoots: \[\.\.\.\(githubShell \? \[REPOS_DIR\] : \[\]\), resolvePath\(docsRoot, "\.\.", "uploads"\)\],\s*(?:\/\/[^\n]*\n\s*)*taskOutputRoot: githubShell \? taskOutputRoot : undefined,\s*\}\),\s*\],\s*\}/,
    )
    expect(source).toContain("taskOutputRoot = prepareTaskOutputRoot(resolveTaskOutputRoot(process.env))")
    expect(source).toContain("env: scrubbedAgentEnv(process.env, { github: githubShell, npm: githubShell && process.env.AGENT_SANDBOX_CLASS === \"DEVELOPER\" }),")
    // The path guard and the Bash hook are registered exactly when the file tools are.
    expect(source).toMatch(/\.\.\.\(docsSession && docsRoot\s*\?\s*\[\s*(\/\/[^\n]*\n\s*)*\{\s*matcher: DOCS_GUARDED_TOOLS_MATCHER/)
  })

  it("installs the web_fetch URL guard on every run, including one with no materialized docs tree", () => {
    // `hooks` is a plain property, not behind the docs condition, and the web_fetch matcher sits outside the docs-only spread.
    expect(source).not.toMatch(/\.\.\.\(docsSession && docsRoot\s*\?\s*\{\s*hooks:/)
    expect(source).toMatch(/\n    hooks: \{\n      PreToolUse: \[/)
    const docsOnly = source.slice(source.indexOf("...(docsSession && docsRoot\n          ? ["), source.indexOf("{ matcher: WEB_FETCH_TOOL_MATCHER"))
    expect(docsOnly).toContain(": []),")
    expect(docsOnly).not.toContain("WEB_FETCH_TOOL_MATCHER")
    // Seeded from the prompt, so a run with no URL in it gets an empty allowlist: every fetch denied.
    expect(source).toMatch(/createAllowedUrls\(\s*`\$\{prompt\}/)
  })

  it("ADR 0019: URL fetching is limited to user-supplied and web_search-returned URLs, for web_fetch", () => {
    // The Compass-hosted tool is gated by the allowlist hook, in the unconditional PreToolUse list. No matcher exists for the built-in WebFetch: it is never offered.
    expect(source).not.toMatch(/matcher: WEB_FETCH_MATCHER|matcher: "WebFetch"/)
    expect(source).toContain("{ matcher: WEB_FETCH_TOOL_MATCHER, hooks: [createWebFetchPreToolUseHook(allowedFetchUrls)] }")
    const preToolUse = source.slice(source.indexOf("PreToolUse: ["), source.indexOf("PostToolUse: ["))
    expect(preToolUse.indexOf("{ matcher: WEB_FETCH_TOOL_MATCHER")).toBeGreaterThan(preToolUse.indexOf("...(docsSession && docsRoot"))
    expect(source.match(/createWebFetchPreToolUseHook\(allowedFetchUrls\)/g)).toHaveLength(1)
    // Only web_search results extend the allowlist; a web_fetch result (attacker-controllable page text) never does.
    expect(source.match(/createSearchResultCollector\(/g)).toHaveLength(1)
    expect(source).not.toMatch(/matcher: WEB_FETCH_TOOL_MATCHER, hooks: \[createSearchResultCollector/)
    expect(source).toContain("PostToolUse: [{ matcher: WEB_SEARCH_MATCHER, hooks: [createSearchResultCollector(allowedFetchUrls)] }]")
    // The matcher itself is behaviour-tested in docs-path-guard.test.ts; here, make sure the entry registers the
    // real server and tool the matcher is written for (mcp__web_search__web_search).
    expect(source).toContain("mcpServers.web_search = {")
    // ...and the real server for the Compass-hosted fetch tool (mcp__web_fetch__web_fetch), reached over the Compass origin only.
    expect(source).toContain("mcpServers.web_fetch = {")
    expect(source).toContain('url: new URL("/api/agent/web-fetch/mcp", baseUrl).toString(),')
    expect(readFileSync("app/api/agent/web-fetch/[transport]/route.ts", "utf8")).toContain('"web_fetch",')
    expect(readFileSync("app/api/agent/web-search/[transport]/route.ts", "utf8")).toContain('"web_search",')
    // seeded from the prompt (and the replayed history on a resumed turn), never from agent output
    expect(source).toMatch(/createAllowedUrls\(\s*`\$\{prompt\}/)
  })

  it("hands the final doc state over through the retrying, read-only-aware poster, never a bare fetch", () => {
    const report = source.slice(source.indexOf("async function reportDocState"), source.indexOf("async function main"))
    expect(report).toContain("postDocsReconcile(")
    expect(report).not.toContain("await fetch(")
    expect(report).toContain("DOCS_READ_ONLY_NOTICE")
  })

  it("disallows the SDK's built-in WebFetch in favour of the Compass-hosted web_fetch", () => {
    const disallowed = source.slice(source.indexOf("disallowedTools: ["), source.indexOf("promptSuggestions: true"))
    expect(disallowed).toContain('"WebFetch",')
    // No env switch is relied on: CLAUDE_CODE_DISABLE_WEB_FETCH is not recognised by the pinned CLI (0.3.224).
    expect(source).not.toContain("CLAUDE_CODE_DISABLE_WEB_FETCH")
  })

  it("ADR 0019: reports whether the sandbox's view was complete and which docs the agent deleted on purpose", () => {
    // Collection (refresh first, completeness flags) lives in docs-final-state.ts and is behaviour-tested against a
    // real wiki session in docs-final-state.test.ts; here, make sure the entry uses it and refreshes before acting.
    const finalState = readFileSync("scripts/agent/docs-final-state.ts", "utf8")
    expect(finalState).toContain("await session.refresh()")
    expect(finalState.indexOf("await session.refresh()")).toBeLessThan(finalState.indexOf("session.info()"))
    expect(finalState).toContain("!info.discoveryComplete || !info.noteContentComplete")
    expect(source).toContain("await collectFinalDocState(session, note)")
    // a failed refresh means a stale scan: nothing is reconciled, and the user is told
    expect(source).toContain("if (refreshFailed) {")
    expect(source).toContain("DOCS_REREAD_FAILED_NOTICE")
    const guardIndex = source.indexOf("if (refreshFailed) {")
    expect(guardIndex).toBeGreaterThan(-1)
    expect(guardIndex).toBeLessThan(source.indexOf('emit("AGENT_DOC_STATE"'))
    expect(guardIndex).toBeLessThan(source.indexOf("/api/internal/agent/runs/${AGENT_RUN_ID}/docs"))
    expect(source.match(/await refreshView\(session\)/g)?.length).toBeGreaterThanOrEqual(2)
    expect(source).toContain("deletedByAgent.add(")
    expect(source).toContain("JSON.stringify({ manifest, files: payloadFiles, incomplete, deletedPaths })")
    expect(source).toContain('emit("AGENT_DOC_STATE", { files, incomplete, deletedPaths })')
    // move_local_doc must not count as a deletion: the doc survives at its new path.
    const moveTool = source.slice(source.indexOf('"move_local_doc"'), source.indexOf("// ── doc tree reconciliation hand-off"))
    expect(moveTool).not.toContain("deletedByAgent")
  })

  it("ADR 0019: a detached run reconciles docs over the run callback before its terminal event", () => {
    const reconcile = source.indexOf("await reportDocState(docsSession, baseUrl, finalText, deletedByAgent)")
    const session = source.indexOf("await publishSession(activeStore, activeSessionId, baseUrl)")
    const terminal = source.indexOf('await reporter?.finish("result"')
    expect(reconcile).toBeGreaterThan(-1)
    expect(reconcile).toBeLessThan(terminal)
    expect(reconcile).toBeLessThan(session)
    expect(source).toContain("/api/internal/agent/runs/${AGENT_RUN_ID}/docs")
  })

  it("derives each connector tool prefix from a slug it has re-validated", () => {
    // The slug is interpolated into both a URL path and an `mcp__<slug>` prefix.
    // A stray `*` or `_` in it would widen the allowlist past the one server it
    // was meant to name, so the charset check is part of the policy, not a
    // formatting nicety.
    expect(source).toContain("/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug)")
    expect(source).toContain("connectorToolPrefixes.push(`mcp__${connector.slug}`)")
  })

  it("adds web_search as one fixed server only in compass mode, and reserves the name before connectors are read", () => {
    // The server name and URL are literals; nothing derives the URL from env, and the
    // name is reserved before connectors so a connector slug cannot shadow it.
    expect(source).not.toContain("AGENT_WEB_SEARCH_URL")
    expect(source).toContain('if (webSearchMode === "compass") {')
    expect(source).toContain('new URL("/api/agent/web-search/mcp", baseUrl)')
    expect(source).toContain('connector.slug === "web_search"')
    expect(source.indexOf("mcpServers.web_search")).toBeLessThan(source.indexOf("hasOwnProperty.call(mcpServers, connector.slug)"))
  })

  it("never lets a connector shadow Compass's own MCP entry", () => {
    // Registering a connector under the name `compass` would silently route the
    // agent's entire tool catalog through the gateway.
    expect(source).toContain("hasOwnProperty.call(mcpServers, connector.slug)")
  })
})

describe("agent entry turn-cap handling", () => {
  it("treats error_max_turns as a resumable pause, not a thrown failure", () => {
    expect(source).toContain('} else if (message.subtype === "error_max_turns") {')
    expect(source).toContain('return { kind: "max_turns", usage }')
    // The generic throw is still reserved for every OTHER non-success subtype.
    expect(source).toContain("throw new Error(`query() ended with subtype: ${message.subtype}`)")
  })

  it("carries a thrown attempt failure as data instead of letting it skip the session publish", () => {
    // Every dispatch branch converts a throw into { kind: "failed", error }
    // rather than rethrowing immediately.
    expect(source.match(/outcome = \{ kind: "failed", error \}/g)?.length).toBeGreaterThanOrEqual(3)
    // publishSession is the ONE place every outcome passes through -- it must run
    // BEFORE the carried failure is finally rethrown.
    const session = source.indexOf('await publishSession(activeStore, activeSessionId, baseUrl)')
    const rethrow = source.indexOf('if (outcome.kind === "failed") throw outcome.error')
    expect(session).toBeGreaterThan(-1)
    expect(rethrow).toBeGreaterThan(-1)
    expect(session).toBeLessThan(rethrow)
  })

  it("assigns activeStore before the attempt that can throw, not after it returns", () => {
    // A store assigned only on a successful return is exactly how the session was
    // silently lost on a mid-run failure before this fix -- the assignment must
    // precede the runAttempt call it guards, for both the resume and fresh paths.
    const resumeAssign = source.indexOf("activeStore = resumeStore")
    const resumeAttempt = source.indexOf("resume: requestedSessionId },")
    expect(resumeAssign).toBeGreaterThan(-1)
    expect(resumeAttempt).toBeGreaterThan(-1)
    expect(resumeAssign).toBeLessThan(resumeAttempt)
    const freshAssign = source.indexOf("activeStore = freshStore")
    const freshAttempt = source.indexOf("sessionId: activeSessionId },")
    expect(freshAssign).toBeGreaterThan(-1)
    expect(freshAttempt).toBeGreaterThan(-1)
    expect(freshAssign).toBeLessThan(freshAttempt)
  })

  it("reports a paused turn-cap run with its own code, never the generic AWAITING_USER pause", () => {
    expect(source).toContain('code: "MAX_TURNS"')
    const maxTurnsBranch = source.slice(source.indexOf('if (outcome.kind === "max_turns") {'), source.indexOf('emit("AGENT_RESULT"'))
    expect(maxTurnsBranch).not.toContain("AWAITING_USER")
  })
})

/**
 * Per-connector guidance reaches the model through the system prompt, which makes
 * it the one host-supplied string in this script that the model reads as
 * instructions. Pinned as source text for the same reason as the tool policy: the
 * failure modes are silent. Guidance that stops being passed reverts the v0
 * timeout fix with every test still green, and guidance that is not capped lets
 * the host spend the turn's context budget.
 */
describe("agent entry connector guidance", () => {
  it("passes the prompt that carries the guidance, not the bare host prompt", () => {
    // The whole seam is inert if `query()` is handed `systemPrompt` instead.
    expect(source).toContain("systemPrompt: effectiveSystemPrompt")
    expect(source).not.toMatch(/systemPrompt:\s*systemPrompt\b/)
  })

  it("appends guidance after the host prompt rather than merging into it", () => {
    // Scoped to *this* turn's grants: the host prompt is identical for every user,
    // while this paragraph exists only while the connector it describes is
    // reachable. Appending keeps that distinction legible in the transcript.
    expect(source).toContain("`${systemPrompt}\\n\\n## Connected third-party tools\\n\\n${connectorGuidance.join(\"\\n\\n\")}`")
    // Falls back to the unmodified prompt when no connector had anything to say,
    // so a user with no grants pays no context for an empty section header.
    expect(source).toMatch(/connectorGuidance\.length\s*\n?\s*\?/)
  })

  it("only emits guidance for connectors the turn actually enabled", () => {
    // Collected inside the same loop that registers the MCP server, so a connector
    // the user has not granted can never contribute advice about tools the agent
    // cannot call.
    expect(source).toContain("if (connector.guidance) connectorGuidance.push(")
  })

  it("caps guidance instead of trusting the host's string wholesale", () => {
    expect(source).toContain("MAX_CONNECTOR_GUIDANCE_CHARS")
    expect(source).toContain("guidance.trim().slice(0, MAX_CONNECTOR_GUIDANCE_CHARS)")
    // A bound in the low thousands: room for a paragraph of advice, far short of a
    // budget worth injecting into.
    const cap = source.match(/const MAX_CONNECTOR_GUIDANCE_CHARS = (\d+)/)
    expect(cap).not.toBeNull()
    expect(Number(cap![1])).toBeLessThanOrEqual(4000)
  })

  it("ignores a non-string or blank guidance value", () => {
    // The host is the only writer today, but the parser is the trust boundary for
    // everything arriving as JSON in an env var.
    expect(source).toContain('typeof guidance === "string" && guidance.trim()')
  })
})
