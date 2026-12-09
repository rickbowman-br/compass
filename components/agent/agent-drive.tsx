"use client"

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { usePathname, useRouter } from "next/navigation"
import { Bot, OctagonX } from "lucide-react"

import { Button } from "@/components/ui/button"
import { parseSseFrames } from "@/lib/sse-frames"
import { keepConversationPanelOpen, resolveNavigationPath, UI_SCREENSHOT_MAX_BASE64, type UiCommandKind } from "@/lib/ui-control"

/**
 * "Let agent drive".
 *
 * The user opts a tab in; from then on an agent can move it between screens,
 * read where it is, and ask for a screenshot of what is on screen. It cannot
 * click or type. While on, a banner with a Stop button is always visible, and
 * every element of this component is marked `data-agent-drive-ui` so it is left
 * out of screenshots.
 *
 * Deliberately lives in the workspace layout: that is the only component that
 * survives navigation between screens, which is exactly what the agent causes.
 */

/**
 * The chat rail renders <AgentDriveSlot /> in its Agent view; the idle "Let agent drive" control is portalled into it. The rail
 * unmounts when closed, so the slot registers itself in a tiny external store rather than being looked up once at mount. A floating
 * button in the viewport corner sat on top of whatever the page docks there (the opportunity composer's Submit, detail panels), and
 * no z-index fixes that for a control that has to stay clickable. The opted-in banner below stays fixed and visible even with the
 * rail closed: it is a deliberate, short-lived status the user chose to turn on.
 */
type SlotRegistration = { el: HTMLElement; variant: "bar" | "header" }
let slotRegistration: SlotRegistration | null = null
const slotListeners = new Set<() => void>()
const subscribeSlot = (listener: () => void) => {
  slotListeners.add(listener)
  return () => void slotListeners.delete(listener)
}
function registerSlot(el: HTMLElement | null, variant: "bar" | "header") {
  // Ignore a null from a stale unmount when a newer slot has already registered.
  if (el === null && slotRegistration !== null && slotRegistration.el.isConnected) return
  slotRegistration = el ? { el, variant } : null
  slotListeners.forEach((listener) => listener())
}

/**
 * Empty mount point for the "Let agent drive" control; collapses away while empty (desktop only).
 * In `header` mode (Option C), renders inline inside the single 42px ConversationHeader with no extra bar.
 */
export function AgentDriveSlot({ variant = "bar" }: { variant?: "bar" | "header" }) {
  const ref = useCallback((el: HTMLElement | null) => registerSlot(el, variant), [variant])
  return (
    <div
      ref={ref}
      className={variant === "header" ? "max-md:hidden empty:hidden inline-flex items-center" : "max-md:hidden empty:hidden"}
    />
  )
}

type StreamCommand = { id: string; kind: UiCommandKind; args: Record<string, unknown> }
type Phase = "off" | "connecting" | "on"

const newTabId = () => {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function visibleHeadings(): string[] {
  const out: string[] = []
  for (const el of Array.from(document.querySelectorAll("h1, h2, h3"))) {
    if (el.closest("[data-agent-drive-ui]")) continue
    const rect = (el as HTMLElement).getBoundingClientRect()
    const inView = rect.bottom > 0 && rect.top < window.innerHeight && rect.width > 0
    const text = el.textContent?.trim()
    if (inView && text) out.push(text.slice(0, 120))
    if (out.length >= 20) break
  }
  return out
}

/**
 * Turn whatever a failed capture threw into a message the agent can act on.
 * html-to-image rejects with a DOM Event (no message) when an image or other
 * resource fails to load, so checking for an Error instance alone loses the
 * reason and the agent only ever saw a generic failure.
 */
export function describeCaptureError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (typeof Event !== "undefined" && error instanceof Event) {
    const target = error.target
    const src =
      target instanceof HTMLImageElement ? target.currentSrc || target.src
      : target instanceof HTMLElement ? target.tagName.toLowerCase()
      : ""
    return "A resource failed to load while capturing the screen (" + error.type + (src ? ": " + src.slice(0, 200) : "") + ")."
  }
  if (typeof error === "string" && error) return error.slice(0, 500)
  return "Screenshot capture failed with a non-Error value."
}

// A 1x1 transparent PNG, drawn in place of any image that cannot be inlined.
const IMAGE_PLACEHOLDER =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

async function captureScreenshot() {
  const { toPng } = await import("html-to-image")
  const base = {
    cacheBust: true,
    width: window.innerWidth,
    height: window.innerHeight,
    imagePlaceholder: IMAGE_PLACEHOLDER,
    filter: (node: Node) => !(node instanceof HTMLElement && node.hasAttribute("data-agent-drive-ui")),
  }
  // First try with fonts embedded; if the capture throws, retry once without
  // them, since an unreachable font file is a common reason a capture fails.
  const attempts: { skipFonts?: boolean }[] = [{}, { skipFonts: true }]
  let lastError: unknown = null
  for (const extra of attempts) {
    // Smaller pixel ratios until the PNG fits the server ceiling.
    for (const pixelRatio of [1, 0.6, 0.4, 0.25]) {
      let dataUrl: string
      try {
        dataUrl = await toPng(document.body, { ...base, ...extra, pixelRatio })
      } catch (error) {
        lastError = error
        console.error("[agent-drive] screenshot capture failed", { skipFonts: Boolean(extra.skipFonts), error })
        break
      }
      const pngBase64 = dataUrl.slice(dataUrl.indexOf(",") + 1)
      if (pngBase64.length <= UI_SCREENSHOT_MAX_BASE64) {
        return {
          pngBase64,
          path: window.location.pathname + window.location.search,
          width: Math.round(window.innerWidth * pixelRatio),
          height: Math.round(window.innerHeight * pixelRatio),
        }
      }
      lastError = new Error("Screenshot is too large to send even when downscaled.")
    }
  }
  throw lastError instanceof Error ? lastError : new Error(describeCaptureError(lastError))
}

export function AgentDrive({ workspaceId, basePath }: { workspaceId: string; basePath: string }) {
  const router = useRouter()
  const pathname = usePathname()
  const [phase, setPhase] = useState<Phase>("off")
  const [error, setError] = useState<string | null>(null)
  // Where the idle control lives: the chat rail's slot, present only while the rail is open.
  const slot = useSyncExternalStore(subscribeSlot, () => slotRegistration, () => null)
  const tabId = useRef<string>("")
  const sessionId = useRef<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  const navigateRef = useRef(router.push)
  navigateRef.current = router.push

  const postResult = useCallback(async (commandId: string, body: { ok: boolean; result?: unknown; error?: string }) => {
    await fetch(`/api/ui-control/commands/${commandId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => undefined)
  }, [])

  const execute = useCallback(
    async (command: StreamCommand) => {
      try {
        if (command.kind === "navigate") {
          // Validated again here: the server already did, but the browser is the
          // last line of defence for where it will agree to go.
          const target = keepConversationPanelOpen(
            resolveNavigationPath(String(command.args.path ?? ""), basePath),
            window.location.search,
          )
          navigateRef.current(target)
          // Give the route a beat to commit so the reported title is the new one.
          await new Promise((resolve) => setTimeout(resolve, 600))
          await postResult(command.id, { ok: true, result: { path: target, title: document.title } })
        } else if (command.kind === "get_state") {
          await postResult(command.id, {
            ok: true,
            result: {
              path: window.location.pathname + window.location.search,
              title: document.title,
              headings: visibleHeadings(),
              viewport: { width: window.innerWidth, height: window.innerHeight },
            },
          })
        } else if (command.kind === "screenshot") {
          await postResult(command.id, { ok: true, result: await captureScreenshot() })
        } else {
          await postResult(command.id, { ok: false, error: `Unsupported command: ${String(command.kind)}` })
        }
      } catch (e) {
        console.error("[agent-drive] command failed", { kind: command.kind, error: e })
        await postResult(command.id, { ok: false, error: describeCaptureError(e) })
      }
    },
    [basePath, postResult],
  )

  const stop = useCallback(async () => {
    abort.current?.abort()
    abort.current = null
    const id = sessionId.current
    sessionId.current = null
    setPhase("off")
    if (id) {
      await fetch("/api/ui-control/session", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: id }),
        keepalive: true,
      }).catch(() => undefined)
    }
  }, [])

  const start = useCallback(async () => {
    setError(null)
    setPhase("connecting")
    if (!tabId.current) tabId.current = newTabId()
    try {
      const res = await fetch("/api/ui-control/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, tabId: tabId.current, currentPath: window.location.pathname }),
      })
      if (!res.ok) throw new Error("Could not start agent control.")
      const { sessionId: id } = (await res.json()) as { sessionId: string }
      sessionId.current = id
      const controller = new AbortController()
      abort.current = controller
      setPhase("on")

      // Reader loop: reconnects until the user stops or the server ends the session.
      void (async () => {
        let backoff = 500
        while (!controller.signal.aborted) {
          let ended = false
          try {
            const stream = await fetch(`/api/ui-control/stream?sessionId=${id}`, { signal: controller.signal })
            if (stream.status === 410 || stream.status === 401 || stream.status === 404) break
            if (!stream.ok || !stream.body) throw new Error("stream unavailable")
            backoff = 500
            const reader = stream.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ""
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              const parsed = parseSseFrames(buffer)
              buffer = parsed.rest
              for (const frame of parsed.frames) {
                if (frame.event === "command") void execute(JSON.parse(frame.data) as StreamCommand)
                else if (frame.event === "ended") ended = true
              }
            }
          } catch {
            if (controller.signal.aborted) return
          }
          if (ended) break
          await new Promise((resolve) => setTimeout(resolve, backoff))
          backoff = Math.min(backoff * 2, 8_000)
        }
        if (!controller.signal.aborted) {
          abort.current = null
          sessionId.current = null
          setPhase("off")
        }
      })()
    } catch (e) {
      setPhase("off")
      setError(e instanceof Error ? e.message : "Could not start agent control.")
    }
  }, [execute, workspaceId])

  // Report location changes so the server knows where this tab is.
  useEffect(() => {
    const id = sessionId.current
    if (phase !== "on" || !id) return
    void fetch("/api/ui-control/session", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: id, currentPath: pathname }),
    }).catch(() => undefined)
  }, [pathname, phase])

  // Leaving the workspace layout (or the page) ends control.
  useEffect(() => {
    const onHide = () => {
      const id = sessionId.current
      if (id) {
        void fetch("/api/ui-control/session", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: id }),
          keepalive: true,
        }).catch(() => undefined)
      }
    }
    window.addEventListener("pagehide", onHide)
    return () => {
      window.removeEventListener("pagehide", onHide)
      abort.current?.abort()
      onHide()
    }
  }, [])

  if (phase === "off") {
    if (!slot) return null
    if (slot.variant === "header") {
      return createPortal(
        <div data-agent-drive-ui className="inline-flex items-center">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={start}
            aria-label="Let agent drive"
            title={error ? `Let agent drive (${error})` : "Let an agent move you between screens and see this screen"}
            className="size-7 text-text-subtle hover:text-text-primary"
          >
            <Bot className="size-3.5" aria-hidden="true" />
          </Button>
        </div>,
        slot.el,
      )
    }
    return createPortal(
      <div data-agent-drive-ui className="border-b border-border-default px-3 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={start}
          title="Let an agent move you between screens and see this screen"
          className="gap-1.5 text-text-secondary"
        >
          <Bot className="size-4 text-text-subtle" aria-hidden="true" />
          <span>Let agent drive</span>
        </Button>
        {error ? <p role="alert" className="mt-1 px-2 text-xs text-destructive">{error}</p> : null}
      </div>,
      slot.el,
    )
  }

  if (slot?.variant === "header") {
    return createPortal(
      <div
        data-agent-drive-ui
        role="status"
        className="inline-flex h-7 items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 pr-1 pl-2 text-xs font-medium text-primary"
      >
        <span className="relative flex size-2">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-75" />
          <span className="relative inline-flex size-2 rounded-full bg-primary" />
        </span>
        <span>{phase === "connecting" ? "Connecting…" : "Driving"}</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={stop}
          aria-label="Stop agent drive"
          className="h-5 gap-1 rounded-full px-1.5 text-[11px] text-primary hover:bg-primary/15 hover:text-primary"
        >
          <OctagonX className="size-3" aria-hidden="true" />
          Stop
        </Button>
      </div>,
      slot.el,
    )
  }

  // Bottom-left, not bottom-right: the docked chat panel that hosts the idle control sits on the right, and a banner there
  // covered the composer's model picker and send row.
  return (
    <div
      data-agent-drive-ui
      role="status"
      className="fixed bottom-4 left-4 z-50 flex items-center gap-3 rounded-full border bg-background px-4 py-2 text-sm shadow-lg"
    >
      <span className="relative flex size-2.5">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-status-warning opacity-75" />
        <span className="relative inline-flex size-2.5 rounded-full bg-status-warning" />
      </span>
      <span>{phase === "connecting" ? "Connecting…" : "An agent can move this tab and see your screen"}</span>
      <Button type="button" variant="destructive" size="sm" onClick={stop}>
        <OctagonX className="size-4" />
        Stop
      </Button>
    </div>
  )
}
