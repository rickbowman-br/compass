// @vitest-environment node
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_PROGRESS_EVENTS, ToolProgressTracker, progressFileFor, readTail, tailLines, type ToolProgressEvent } from "../../scripts/agent/tool-progress"
import { buildJailedCommand, createBashPreToolUseHook } from "../../scripts/agent/github-access"
import { applyAgentSdkEvent, applyToolProgress, emptyAgentTurnState, formatElapsed } from "@/lib/agent-run-stream"

describe("tailLines", () => {
  it("keeps the last few lines, drops blanks, escapes and carriage-return redraws", () => {
    const raw = "one\n\n\u001b[32mtwo\u001b[0m\nprogress 10%\rprogress 90%\nthree\nfour\nfive\nsix\nseven\n"
    expect(tailLines(raw, 3)).toBe("five\nsix\nseven")
    expect(tailLines("a\n\u001b[1;31mred\u001b[0m\n")).toBe("a\nred")
    expect(tailLines("loading 1%\rloading 99%\n")).toBe("loading 99%")
  })
  it("strips OSC sequences (titles, hyperlinks) ended by BEL or ST, and two-character escapes", () => {
    expect(tailLines("\u001b]0;my title\u0007hello\n")).toBe("hello")
    expect(tailLines("\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\ text\n")).toBe("link text")
    expect(tailLines("\u001bMplain\n")).toBe("plain")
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
    clock = 1_000
    dir = mkdtempSync(path.join(tmpdir(), "tp-"))
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  let clock = 1_000
  const make = (events: ToolProgressEvent[]) => new ToolProgressTracker({ emit: (e) => events.push(e), dir, intervalMs: 1000, now: () => clock })

  it("reports at start, then only when the output changes", () => {
    const events: ToolProgressEvent[] = []
    const t = make(events)
    t.start("t1")
    expect(events).toEqual([{ toolUseId: "t1", elapsedMs: 0, tail: "" }])
    vi.advanceTimersByTime(1000) // second report always goes (it may have beaten the tool_use event to the client)
    expect(events).toHaveLength(2)
    vi.advanceTimersByTime(3000) // quiet: nothing more
    expect(events).toHaveLength(2)
    writeFileSync(progressFileFor("t1", dir), "installing\n")
    clock = 8_000
    vi.advanceTimersByTime(1000)
    expect(events.at(-1)).toEqual({ toolUseId: "t1", elapsedMs: 7_000, tail: "installing" })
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

  it("deletes the file when the call ends and when the turn does, and a reused id starts empty", () => {
    const t = make([])
    writeFileSync(progressFileFor("old", dir), "stale from a previous call\n")
    t.start("old")
    expect(existsSync(progressFileFor("old", dir))).toBe(false)
    writeFileSync(progressFileFor("old", dir), "fresh\n")
    t.observe({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "old", content: "ok" }] } })
    expect(existsSync(progressFileFor("old", dir))).toBe(false)
    t.start("left")
    writeFileSync(progressFileFor("left", dir), "x\n")
    writeFileSync(path.join(dir, "orphan.out"), "x\n")
    t.dispose()
    expect(existsSync(progressFileFor("left", dir))).toBe(false)
    expect(existsSync(path.join(dir, "orphan.out"))).toBe(false)
  })

  it("backs off for a long call and stops at the per-turn cap", () => {
    const events: ToolProgressEvent[] = []
    const t = make(events)
    t.start("slow")
    let n = 0
    for (let i = 0; i < 400; i += 1) {
      writeFileSync(progressFileFor("slow", dir), `line ${(n += 1)}\n`)
      vi.advanceTimersByTime(1000)
    }
    expect(events.length).toBeLessThan(100) // 400 s with changing output, far fewer than one per poll
    for (let i = 0; i < 5000; i += 1) {
      writeFileSync(progressFileFor("slow", dir), `line ${(n += 1)}\n`)
      vi.advanceTimersByTime(1000)
    }
    expect(events.length).toBeLessThanOrEqual(MAX_PROGRESS_EVENTS)
    t.dispose()
  })

  it("turns progress off when the directory is not one this process made", () => {
    const real = path.join(dir, "real")
    mkdirSync(real)
    const link = path.join(dir, "link")
    symlinkSync(real, link)
    const t = new ToolProgressTracker({ emit: () => {}, dir: link })
    t.prepare()
    expect(t.fileFor("x")).toBeUndefined()
  })

  it("never throws on a missing file", () => {
    const events: ToolProgressEvent[] = []
    const t = make(events)
    expect(() => t.start("nope")).not.toThrow()
    t.dispose()
  })
})

describe("readTail hardening (the file is written by the untrusted jail user)", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "tp-rt-"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("reads a regular file", () => {
    writeFileSync(path.join(dir, "a.out"), "one\ntwo\n")
    expect(readTail(path.join(dir, "a.out"))).toBe("one\ntwo")
  })

  it("does not follow a symlink", () => {
    writeFileSync(path.join(dir, "secret"), "TOKEN=hunter2\n")
    symlinkSync(path.join(dir, "secret"), path.join(dir, "t.out"))
    expect(readTail(path.join(dir, "t.out"))).toBe("")
  })

  it("does not block on a FIFO", () => {
    const fifo = path.join(dir, "f.out")
    execFileSync("mkfifo", [fifo])
    const started = Date.now()
    expect(readTail(fifo)).toBe("")
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it("refuses a file with extra hard links", () => {
    writeFileSync(path.join(dir, "a.out"), "x\n")
    execFileSync("ln", [path.join(dir, "a.out"), path.join(dir, "b.out")])
    expect(readTail(path.join(dir, "b.out"))).toBe("")
  })

  it("reads only the end of a large file and does not start inside a multi-byte character", () => {
    // 4096-byte window ends up starting one byte into a 3-byte character
    const body = "€".repeat(3000) + "\nlast line\n"
    writeFileSync(path.join(dir, "u.out"), body)
    const tail = readTail(path.join(dir, "u.out"))
    expect(tail.endsWith("last line")).toBe(true)
    expect(tail).not.toContain("\ufffd")
  })
})

describe("jailed command output tee", () => {
  it("copies output through and stops writing the file at the limit, without breaking the command's output", () => {
    const d = mkdtempSync(path.join(tmpdir(), "tp-tee-"))
    try {
      const file = path.join(d, "o.out")
      const cmd = buildJailedCommand("true", {} as NodeJS.ProcessEnv, file)
      const tee = cmd.slice(cmd.indexOf("umask 022"), cmd.indexOf("umask 002")).replaceAll("'\\''", "'").replace(/ulimit -f \d+/, "ulimit -f 4") // undo the outer shell quoting
      const out = execFileSync("bash", ["-c", `${tee}yes | head -c 200000; echo end`], { encoding: "utf8" })
      expect(out.length).toBe(200_004)
      expect(readFileSync(file).length).toBe(4096)
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
  it("is unchanged without an output file", () => {
    expect(buildJailedCommand("echo hi", {} as NodeJS.ProcessEnv)).not.toContain("tee")
  })
  it("tees into the file before running the command, with the file readable by the agent", () => {
    const cmd = buildJailedCommand("echo hi", {} as NodeJS.ProcessEnv, "/tmp/.compass-tool-output/t1.out")
    expect(cmd).toContain("exec tee -a ")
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
    const next = applyToolProgress({ toolUseId: "t1", elapsedMs: 5, tail: "Progress: 10" }, s, 100)
    expect(next.steps[0]?.progress).toEqual({ startedAt: 95, tail: "Progress: 10" })
    expect(applyToolProgress({ toolUseId: "other", elapsedMs: 5, tail: "x" }, s)).toBe(s)
    expect(applyToolProgress({ toolUseId: "t1", elapsedMs: "x" }, s)).toBe(s)
    expect(applyToolProgress(null, s)).toBe(s)
    expect(applyToolProgress({ toolUseId: "t1", elapsedMs: 9, tail: "Progress: 10" }, next, 200)).toBe(next)
  })

  it("drops progress when the result lands, and a late update cannot reopen it", () => {
    const running = applyToolProgress({ toolUseId: "t1", elapsedMs: 5, tail: "x" }, withStep())
    const done = applyAgentSdkEvent(
      { type: "user", message: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] } } },
      running,
    )
    expect(done.steps[0]?.status).toBe("done")
    expect(done.steps[0]?.progress).toBeUndefined()
    expect(applyToolProgress({ toolUseId: "t1", elapsedMs: 5, tail: "late" }, done)).toBe(done)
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
