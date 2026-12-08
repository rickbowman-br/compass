// Live status for a running Bash step: when it started and the last lines it printed.
//
// The Bash tool returns nothing until the command ends, so a slow `pnpm install` or a hung server start looked like a
// blind spinner. The jailed command also tees its output into a file (see buildJailedCommand); this tracker tails the
// file of every Bash call that is still running and reports changes as `status` events. The event carries the elapsed
// time (the server's clock, so browser clock skew cannot show up) and the client ticks it forward itself, so a quiet
// command costs one event, not one per second.
//
// The file is written by the untrusted jail user, so it is read defensively: opened without following symlinks and
// without blocking (a FIFO swapped in would otherwise hang the agent's event loop), and only ever read if it is a plain
// file. Files are deleted when the call ends and when the turn does.
//
// `status` events are persisted like any other run event and count against the per-run event and byte budget
// (MAX_AGENT_RUN_EVENTS), so progress is rate limited: a slow poll, a back-off per call, and a hard cap per turn.

import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync } from "node:fs"
import path from "node:path"

export const PROGRESS_DIR = "/tmp/.compass-tool-output"
const TAIL_BYTES = 4096
const TAIL_LINES = 6
const LINE_CHARS = 200
/** Most progress events one turn may emit, across all calls. Well under the 2000-event run budget. */
export const MAX_PROGRESS_EVENTS = 150
/** The tee into the output file stops at this many KiB (see buildJailedCommand): `yes` cannot fill /tmp. */
export const OUTPUT_FILE_LIMIT_KIB = 2048

export type ToolProgressEvent = { toolUseId: string; elapsedMs: number; tail: string }

/** Where a Bash call's output is teed. Ids are tool_use ids; anything else is flattened so the name stays one path segment. */
export function progressFileFor(toolUseId: string, dir = PROGRESS_DIR): string {
  return path.join(dir, `${toolUseId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}.out`)
}

/** The last few printable lines of a chunk of command output. Terminal escapes and carriage-return redraws are flattened. */
export function tailLines(raw: string, lines = TAIL_LINES): string {
  const text = raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "") // OSC (window titles, hyperlinks): ESC ] ... BEL or ESC \
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\n]*\r(?!\n)/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
  const all = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.length > 0)
  return all.slice(-lines).map((l) => (l.length > LINE_CHARS ? `${l.slice(0, LINE_CHARS)}…` : l)).join("\n")
}

/** Logged once per file, so a hostile jail cannot flood the log either. */
const complained = new Set<string>()
function complain(file: string, why: string): void {
  if (complained.has(file) || complained.size > 50) return
  complained.add(file)
  console.error(`tool-progress: skipping ${file}: ${why}`)
}

export function readTail(file: string): string {
  let fd: number | undefined
  try {
    // NOFOLLOW: a symlink swapped in would otherwise show the agent's own readable files (/proc/<pid>/environ) in the UI.
    // NONBLOCK: opening a FIFO for reading would otherwise block forever. Neither flag matters for a regular file.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) return complain(file, "not a regular file"), ""
    if (st.nlink !== 1) return complain(file, "file has extra hard links"), ""
    const start = Math.max(0, st.size - TAIL_BYTES)
    const buf = Buffer.alloc(Math.min(st.size - start, TAIL_BYTES))
    const read = readSync(fd, buf, 0, buf.length, start)
    let from = 0
    // Do not begin in the middle of a UTF-8 sequence: skip continuation bytes (10xxxxxx) at the cut.
    if (start > 0) while (from < read && from < 4 && (buf[from]! & 0xc0) === 0x80) from += 1
    return tailLines(buf.toString("utf8", from, read))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ELOOP") complain(file, "symlink")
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
  private readonly running = new Map<string, { startedAt: number; lastTail: string | null; sent: number; polls: number }>()
  private timer: NodeJS.Timeout | undefined
  private emitted = 0
  private usable = true
  private readonly o: Required<ToolProgressTrackerOptions>

  constructor(opts: ToolProgressTrackerOptions) {
    this.o = { dir: PROGRESS_DIR, intervalMs: 10_000, now: Date.now, readTail, ...opts }
  }

  /**
   * Makes the directory the jailed command writes into (world-writable with the sticky bit, like /tmp). If the path already
   * exists as anything but a real directory this process owns, progress is turned off rather than trusting it.
   */
  prepare(): void {
    try {
      mkdirSync(this.o.dir, { recursive: true, mode: 0o1777 })
      const st = lstatSync(this.o.dir)
      const me = process.getuid?.()
      if (!st.isDirectory() || (me !== undefined && st.uid !== me)) {
        this.usable = false
        return
      }
      chmodSync(this.o.dir, 0o1777)
    } catch {
      this.usable = false // progress is best effort: without the directory the command still runs, it just reports no output
    }
  }

  /** The file a call's output is teed into, or undefined when progress is off for this turn. */
  fileFor(toolUseId: string): string | undefined {
    return this.usable ? progressFileFor(toolUseId, this.o.dir) : undefined
  }

  start(toolUseId: string): void {
    if (!this.usable || this.running.has(toolUseId)) return
    // A reused id must not append to an older call's output. Removing the name never follows a symlink.
    this.remove(toolUseId)
    this.running.set(toolUseId, { startedAt: this.o.now(), lastTail: null, sent: 0, polls: 0 })
    this.report(toolUseId)
    if (!this.timer) {
      this.timer = setInterval(() => this.poll(), this.o.intervalMs)
      this.timer.unref?.()
    }
  }

  finish(toolUseId: string): void {
    if (this.running.delete(toolUseId)) this.remove(toolUseId)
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

  /** End of the turn: stop polling and delete every output file, including ones whose result never arrived. */
  dispose(): void {
    this.running.clear()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (!this.usable) return
    try {
      for (const name of readdirSync(this.o.dir)) if (name.endsWith(".out")) this.removePath(path.join(this.o.dir, name))
    } catch {
      /* directory already gone */
    }
  }

  private remove(toolUseId: string): void {
    this.removePath(progressFileFor(toolUseId, this.o.dir))
  }

  private removePath(file: string): void {
    try {
      unlinkSync(file)
    } catch {
      /* already gone */
    }
  }

  private poll(): void {
    for (const [id, entry] of this.running) {
      entry.polls += 1
      // Back off for a long-running call: every 10 s at first, then every 20 s, 30 s ... capped at a minute.
      const every = Math.min(6, 1 + Math.floor(entry.sent / 8))
      if (entry.polls % every === 0) this.report(id)
    }
  }

  /** Sends on change. The first two reports go regardless: the first can beat the step's own tool_use event to the client. */
  private report(toolUseId: string): void {
    const entry = this.running.get(toolUseId)
    if (!entry) return
    if (this.emitted >= MAX_PROGRESS_EVENTS) return
    const tail = this.o.readTail(progressFileFor(toolUseId, this.o.dir))
    if (tail === entry.lastTail && entry.sent >= 2) return
    entry.lastTail = tail
    entry.sent += 1
    this.emitted += 1
    this.o.emit({ toolUseId, elapsedMs: Math.max(0, this.o.now() - entry.startedAt), tail })
  }
}
