// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ToolProgressTracker, progressFileFor, tailLines, type ToolProgressEvent } from "../../scripts/agent/tool-progress"
import { buildJailedCommand, createBashPreToolUseHook } from "../../scripts/agent/github-access"
import { applyAgentSdkEvent, applyToolProgress, emptyAgentTurnState, formatElapsed } from "@/lib/agent-run-stream"

describe("tailLines", () => {
  it("keeps the last few lines, drops blanks, escapes and carriage-return redraws", () => {
    const raw = "one\n\n\u001b[32mtwo\u001b[0m\nprogress 10%\rprogress 90%\nthree\nfour\nfive\nsix\nseven\n"
    expect(tailLines(raw, 3)).toBe("five\nsix\nseven")
    expect(tailLines("a\n\u001b[1;31mred\u001b[0m\n")).toBe("a\nred")
    expect(tailLines("loading 1%\rloading 99%\n")).toBe("loading 99%")
  })
  it("truncates a very long line", () => {
    expect(tailLines("x".repeat(500)).length).toBeLessThan(250)
  })
})

describe("progressFileFor", () => {
  it("keeps the tool id to one safe path segment", () => {
    expect(progressFileFor("toolu_01ABC", "/d")).toBe("/d/toolu_01ABC.out")
    expect(progressFileFor("../../etc/passwd", "/d")).toBe("/d/______etc_passwd.out")
  })
})

describe("ToolProgressTracker", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "tp-"))
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  const make = (events: ToolProgressEvent[]) => new ToolProgressTracker({ emit: (e) => events.push(e), dir, intervalMs: 1000, now: () => 1_000 })

  it("reports at start, then only when the output changes", () => {
    const events: ToolProgressEvent[] = []
    const t = make(events)
    t.start("t1")
    expect(events).toEqual([{ toolUseId: "t1", startedAt: 1_000, tail: "" }])
    vi.advanceTimersByTime(1000) // second report always goes (it may have beaten the tool_use event to the client)
    expect(events).toHaveLength(2)
    vi.advanceTimersByTime(3000) // quiet: nothing more
    expect(events).toHaveLength(2)
    writeFileSync(progressFileFor("t1", dir), "installing\n")
    vi.advanceTimersByTime(1000)
    expect(events.at(-1)).toEqual({ toolUseId: "t1", startedAt: 1_000, tail: "installing" })
    expect(events).toHaveLength(3)
    t.dispose()
  })

  it("stops when the tool result goes by, and tracks several calls independently", () => {
    const events: ToolProgressEvent[] = []
    const t = make(events)
    t.start("a")
    t.start("b")
    writeFileSync(progressFileFor("a", dir), "A\n")
    writeFileSync(progressFileFor("b", dir), "B\n")
    vi.advanceTimersByTime(1000)
    t.observe({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] } })
    writeFileSync(progressFileFor("a", dir), "A2\n")
    writeFileSync(progressFileFor("b", dir), "B2\n")
    vi.advanceTimersByTime(1000)
    expect(events.filter((e) => e.toolUseId === "a").at(-1)?.tail).toBe("A")
    expect(events.filter((e) => e.toolUseId === "b").at(-1)?.tail).toBe("B2")
    t.dispose()
  })

  it("never throws on a missing file", () => {
    const events: ToolProgressEvent[] = []
    const t = make(events)
    expect(() => t.start("nope")).not.toThrow()
    t.dispose()
  })
})

describe("jailed command output tee", () => {
  it("is unchanged without an output file", () => {
    expect(buildJailedCommand("echo hi", {} as NodeJS.ProcessEnv)).not.toContain("tee")
  })
  it("tees into the file before running the command, with the file readable by the agent", () => {
    const cmd = buildJailedCommand("echo hi", {} as NodeJS.ProcessEnv, "/tmp/.compass-tool-output/t1.out")
    expect(cmd).toContain("exec > >(tee -a ")
    expect(cmd).toContain("/tmp/.compass-tool-output/t1.out")
    expect(cmd.indexOf("umask 022")).toBeLessThan(cmd.indexOf("exec >"))
    expect(cmd.indexOf("exec >")).toBeLessThan(cmd.indexOf("base64 -d"))
  })
  it("the hook starts tracking and points the command at the file; without a tool id it behaves as before", async () => {
    const started: string[] = []
    const hook = createBashPreToolUseHook({} as NodeJS.ProcessEnv, { fileFor: (id) => `/p/${id}.out`, onStart: (id) => started.push(id) })
    const out = (await hook({ tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "ls" } })) as { hookSpecificOutput: { updatedInput: { command: string } } }
    expect(started).toEqual(["toolu_1"])
    expect(out.hookSpecificOutput.updatedInput.command).toContain("/p/toolu_1.out")
    const noId = (await hook({ tool_name: "Bash", tool_input: { command: "ls" } })) as { hookSpecificOutput: { updatedInput: { command: string } } }
    expect(noId.hookSpecificOutput.updatedInput.command).not.toContain("tee")
    expect(started).toEqual(["toolu_1"])
  })
})

describe("applyToolProgress (client)", () => {
  const withStep = () =>
    applyAgentSdkEvent(
      { type: "assistant", message: { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm install" } }] } } },
      emptyAgentTurnState,
    )

  it("attaches progress to the running step and ignores unknown or malformed updates", () => {
    const s = withStep()
    const next = applyToolProgress({ toolUseId: "t1", startedAt: 5, tail: "Progress: 10" }, s)
    expect(next.steps[0]?.progress).toEqual({ startedAt: 5, tail: "Progress: 10" })
    expect(applyToolProgress({ toolUseId: "other", startedAt: 5, tail: "x" }, s)).toBe(s)
    expect(applyToolProgress({ toolUseId: "t1", startedAt: "x" }, s)).toBe(s)
    expect(applyToolProgress(null, s)).toBe(s)
    expect(applyToolProgress({ toolUseId: "t1", startedAt: 5, tail: "Progress: 10" }, next)).toBe(next)
  })

  it("drops progress when the result lands, and a late update cannot reopen it", () => {
    const running = applyToolProgress({ toolUseId: "t1", startedAt: 5, tail: "x" }, withStep())
    const done = applyAgentSdkEvent(
      { type: "user", message: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] } } },
      running,
    )
    expect(done.steps[0]?.status).toBe("done")
    expect(done.steps[0]?.progress).toBeUndefined()
    expect(applyToolProgress({ toolUseId: "t1", startedAt: 5, tail: "late" }, done)).toBe(done)
  })
})

describe("formatElapsed", () => {
  it("reads naturally", () => {
    expect(formatElapsed(-5)).toBe("0s")
    expect(formatElapsed(45_000)).toBe("45s")
    expect(formatElapsed(125_000)).toBe("2m 05s")
    expect(formatElapsed(3_780_000)).toBe("1h 03m")
  })
})
