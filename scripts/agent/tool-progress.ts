// Live status for a running Bash step: when it started and the last lines it printed.
//
// The Bash tool returns nothing until the command ends, so a slow `pnpm install` or a hung server start looked like a
// blind spinner. The jailed command also tees its output into a file (see buildJailedCommand); this tracker tails the
// file of every Bash call that is still running and reports changes as `status` events. The client
// ticks the elapsed time itself from `startedAt`, so a quiet command costs one event, not one per second.

import { closeSync, mkdirSync, openSync, readSync, fstatSync, chmodSync } from "node:fs"
import path from "node:path"

export const PROGRESS_DIR = "/tmp/.compass-tool-output"
const TAIL_BYTES = 4096
const TAIL_LINES = 6
const LINE_CHARS = 200

export type ToolProgressEvent = { toolUseId: string; startedAt: number; tail: string }

/** Where a Bash call's output is teed. Ids are tool_use ids; anything else is flattened so the name stays one path segment. */
export function progressFileFor(toolUseId: string, dir = PROGRESS_DIR): string {
  return path.join(dir, `${toolUseId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}.out`)
}

/** The last few printable lines of a chunk of command output. Terminal escapes and carriage-return redraws are flattened. */
export function tailLines(raw: string, lines = TAIL_LINES): string {
  const text = raw
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\n]*\r(?!\n)/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
  const all = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.length > 0)
  return all.slice(-lines).map((l) => (l.length > LINE_CHARS ? `${l.slice(0, LINE_CHARS)}…` : l)).join("\n")
}

function readTail(file: string): string {
  let fd: number | undefined
  try {
    fd = openSync(file, "r")
    const size = fstatSync(fd).size
    const start = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    return tailLines(buf.toString("utf8"))
  } catch {
    return ""
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export type ToolProgressTrackerOptions = {
  emit: (event: ToolProgressEvent) => void
  dir?: string
  intervalMs?: number
  now?: () => number
  readTail?: (file: string) => string
}

export class ToolProgressTracker {
  private readonly running = new Map<string, { startedAt: number; lastTail: string | null; sent: number }>()
  private timer: NodeJS.Timeout | undefined
  private readonly o: Required<ToolProgressTrackerOptions>

  constructor(opts: ToolProgressTrackerOptions) {
    this.o = { dir: PROGRESS_DIR, intervalMs: 4_000, now: Date.now, readTail, ...opts }
  }

  /** Makes the directory the jailed command writes into (world-writable with the sticky bit, like /tmp). */
  prepare(): void {
    try {
      mkdirSync(this.o.dir, { recursive: true, mode: 0o1777 })
      chmodSync(this.o.dir, 0o1777)
    } catch {
      /* progress is best effort: without the directory the command still runs, it just reports no output */
    }
  }

  fileFor(toolUseId: string): string {
    return progressFileFor(toolUseId, this.o.dir)
  }

  start(toolUseId: string): void {
    if (this.running.has(toolUseId)) return
    this.running.set(toolUseId, { startedAt: this.o.now(), lastTail: null, sent: 0 })
    this.report(toolUseId)
    if (!this.timer) {
      this.timer = setInterval(() => this.poll(), this.o.intervalMs)
      this.timer.unref?.()
    }
  }

  finish(toolUseId: string): void {
    this.running.delete(toolUseId)
    if (this.running.size === 0 && this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** Stops tracking a call once the SDK message that carries its result goes by. */
  observe(message: unknown): void {
    const content = (message as { type?: string; message?: { content?: unknown } } | null)?.message?.content
    if (!Array.isArray(content)) return
    for (const block of content as { type?: string; tool_use_id?: unknown }[]) {
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") this.finish(block.tool_use_id)
    }
  }

  dispose(): void {
    this.running.clear()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  private poll(): void {
    for (const id of this.running.keys()) this.report(id)
  }

  /** Sends on change. The first two reports go regardless: the first can beat the step's own tool_use event to the client. */
  private report(toolUseId: string): void {
    const entry = this.running.get(toolUseId)
    if (!entry) return
    const tail = this.o.readTail(progressFileFor(toolUseId, this.o.dir))
    if (tail === entry.lastTail && entry.sent >= 2) return
    entry.lastTail = tail
    entry.sent += 1
    this.o.emit({ toolUseId, startedAt: entry.startedAt, tail })
  }
}
