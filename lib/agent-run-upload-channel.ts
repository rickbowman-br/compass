/**
 * The app's half of the run channel's upload requests: the one thing a sandbox does mid-turn that needs an ANSWER from the app
 * (`show_image` hands over a screenshot and gets back the markdown that displays it). A sandbox that cannot call the Compass origin
 * sends the request over the socket the app itself opened. It is a purpose-built frame pair rather than a replayed HTTP request,
 * because the HTTP route's credential (the run's worker token) is not something the app holds: only its hash is stored.
 *
 *   sandbox -> app: mupreq {id, kind, name}, mupbody {id, data (base64), end}, mupabort {id}
 *   app -> sandbox: mupres {id, status, body}
 *
 * The sandbox is untrusted, so:
 *  - WHICH run is never read from a frame. This handler is built for one run (the socket the tailer opened to that run's sandbox), and
 *    the run row it consults is that run's. A frame cannot name another run, conversation or workspace; the workspace the image lands
 *    in comes from the run row, exactly as on the HTTP route.
 *  - The equivalent of the worker-token check: the run must be RUNNING and inside its deadline, checked on every upload, so a run that
 *    ended or was canceled is refused at once.
 *  - The kind is a closed list (one entry, `image`), so a frame cannot ask for a different persistence path. Type (magic bytes), filename
 *    cleaning, the write-access check and storage are the HTTP route's own code (`storeAgentRunImage`).
 *  - Everything is bounded while the bytes arrive, and before they are decoded: the image limit the HTTP route enforces, a limit on
 *    one frame, a limit on how many frames one upload may use, a limit on uploads in flight per run, and a time limit on an upload
 *    that never finishes (so a stalled one cannot hold a slot for the life of the connection).
 */

import type { AppPrismaClient } from "@/lib/db"
import { AGENT_IMAGE_MAX_BYTES, storeAgentRunImage, type AgentImageResult } from "@/lib/agent-image-callback"

/** A frame as the tailer hands it over: untrusted JSON. */
export type UploadFrame = { t?: unknown; id?: unknown; [key: string]: unknown }
/** Sends a frame to the sandbox; false when the connection is gone. */
export type SendFrame = (frame: Record<string, unknown>) => boolean

/** What a sandbox may ask the app to store. One entry today; adding one is a deliberate, reviewed change. */
export const UPLOAD_KINDS = ["image"] as const
export type UploadKind = (typeof UPLOAD_KINDS)[number]

/** Uploads one run may have in flight (each can hold up to the image limit, 10 MiB, in memory). */
export const MAX_CONCURRENT_UPLOADS = 2
/** A `mupbody` frame whose data is longer than this (in base64 characters) is refused outright; the sandbox sends about 128 KB at a time. */
export const MAX_UPLOAD_FRAME_CHARS = 512 * 1024
/** One upload may use at most this many frames, so a stream of tiny frames cannot grow the chunk list without bound. */
export const MAX_UPLOAD_FRAMES = 512
/** An upload that has not finished this long after it started is dropped (the sandbox's own wait is 90 seconds). */
export const UPLOAD_TTL_MS = 120_000

type Upload = { id: string; name: string | null; chunks: Buffer[]; size: number; frames: number; startedAt: number; processing: boolean }

export type UploadHandlerOptions = {
  runId: string
  prisma: AppPrismaClient
  /** The image persistence (the HTTP route's own); overridable only so tests need no storage. */
  storeImage?: typeof storeAgentRunImage
  storage?: Parameters<typeof storeAgentRunImage>[3]
  maxImageBytes?: number
  maxConcurrent?: number
  ttlMs?: number
  now?: () => Date
  log?: (event: string, fields: Record<string, unknown>) => void
}

export function createRunUploadHandler(opts: UploadHandlerOptions) {
  const storeImage = opts.storeImage ?? storeAgentRunImage
  const maxBytes = opts.maxImageBytes ?? AGENT_IMAGE_MAX_BYTES
  const maxConcurrent = opts.maxConcurrent ?? MAX_CONCURRENT_UPLOADS
  const ttlMs = opts.ttlMs ?? UPLOAD_TTL_MS
  const now = opts.now ?? (() => new Date())
  const log = opts.log ?? (() => {})
  const uploads = new Map<string, Upload>()

  const answer = (send: SendFrame, id: string, result: AgentImageResult) => {
    send({ t: "mupres", id, status: result.status, body: result.body })
  }
  const refuse = (send: SendFrame, id: string, status: number, error: string, code: string) => answer(send, id, { status, body: { error, code } })

  /** The channel's version of the worker-token check: the run is this handler's, and must be live. */
  async function authorizeRun() {
    const run = await opts.prisma.agentRun.findUnique({ where: { id: opts.runId }, select: { id: true, status: true, kind: true, workspaceId: true, deadlineAt: true } })
    if (!run || run.status !== "RUNNING" || now() >= run.deadlineAt) return null
    return run
  }

  async function finish(upload: Upload, send: SendFrame) {
    try {
      const run = await authorizeRun()
      if (!run) return refuse(send, upload.id, 409, "This run is no longer running", "RUN_NOT_RUNNING")
      const bytes = new Uint8Array(Buffer.concat(upload.chunks))
      answer(send, upload.id, await storeImage(run, bytes, upload.name, opts.storage, opts.prisma))
    } catch (error) {
      // The message can carry internals (a host, a port); the sandbox gets a generic one.
      log("upload_failed", { id: upload.id, message: error instanceof Error ? error.message.slice(0, 160) : String(error) })
      refuse(send, upload.id, 500, "Agent image upload failed", "UPLOAD_FAILED")
    }
  }

  /** Drops uploads that were started and never finished, and tells the sandbox, so their slots are free for the next request. */
  function evictStale(send: SendFrame) {
    const cutoff = now().getTime() - ttlMs
    for (const [id, upload] of uploads) {
      if (upload.processing || upload.startedAt > cutoff) continue
      uploads.delete(id)
      refuse(send, id, 408, "The upload took too long", "UPLOAD_TIMED_OUT")
    }
  }

  /** One frame from the sandbox. Frames that do not belong to a known upload are ignored. */
  function onFrame(frame: UploadFrame, send: SendFrame): void {
    const id = typeof frame.id === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(frame.id) ? frame.id : null
    if (!id) return
    if (frame.t === "mupreq") {
      if (uploads.has(id)) return
      if (!(UPLOAD_KINDS as readonly string[]).includes(frame.kind as string)) return refuse(send, id, 400, "Unsupported upload", "UNSUPPORTED_UPLOAD")
      evictStale(send)
      if (uploads.size >= maxConcurrent) return refuse(send, id, 429, "Too many uploads in flight", "TOO_MANY_UPLOADS")
      const name = typeof frame.name === "string" ? frame.name.slice(0, 400) : null
      uploads.set(id, { id, name, chunks: [], size: 0, frames: 0, startedAt: now().getTime(), processing: false })
    } else if (frame.t === "mupbody") {
      const upload = uploads.get(id)
      if (!upload || upload.processing) return
      if (typeof frame.data === "string" && frame.data.length > 0) {
        // Refuse on the encoded length before anything is decoded, so an oversized frame never allocates its buffer.
        const tooLarge = () => {
          uploads.delete(id)
          refuse(send, id, 413, "Image is too large", "IMAGE_TOO_LARGE")
        }
        if (frame.data.length > MAX_UPLOAD_FRAME_CHARS) return tooLarge()
        if (upload.size + Math.floor((frame.data.length * 3) / 4) - 2 > maxBytes) return tooLarge()
        upload.frames += 1
        if (upload.frames > MAX_UPLOAD_FRAMES) return tooLarge()
        const chunk = Buffer.from(frame.data, "base64")
        upload.size += chunk.length
        if (upload.size > maxBytes) return tooLarge()
        upload.chunks.push(chunk)
      }
      if (frame.end === true) {
        upload.processing = true
        void finish(upload, send).finally(() => uploads.delete(id))
      }
    } else if (frame.t === "mupabort") {
      const upload = uploads.get(id)
      if (upload && !upload.processing) uploads.delete(id)
    }
  }

  /** The connection to the sandbox went away, or the run ended: nothing is waiting for these answers. */
  function abortAll(): void {
    uploads.clear()
  }

  return { onFrame, abortAll, inFlight: () => uploads.size }
}
