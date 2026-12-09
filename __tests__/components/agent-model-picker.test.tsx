// @vitest-environment jsdom
//
// Model selection inside Option C's unified composer popover + contextual override pill.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }))

import { AgentChat } from "@/components/agent/agent-chat"
import { defaultModelFor, harnessBadgeForModel, lastConversationModel, modelPickStorageKey } from "@/components/agent/model-picker"
import type { AgentChoices } from "@/components/agent/use-agent-choices"
import { choose, chipValue, hasListbox, optionNames, unifiedTrigger, waitForListbox } from "./composer-chips"

const MODELS = [
  { value: "claude-sonnet-5", label: "Claude Sonnet 5" },
  { value: "claude-opus-9", label: "Claude Opus 9" },
]
const CHOICES: AgentChoices = {
  agents: [
    { id: "a-shared", name: "Triage", shared: true, model: "claude-opus-9" },
    { id: "a-mine", name: "Mine", shared: false, model: null },
  ],
  defaultAgentId: "a-shared",
  connectors: [],
  models: MODELS,
  deploymentModel: "claude-sonnet-5",
  modelLabels: { "claude-sonnet-5": "Claude Sonnet 5", "claude-opus-9": "Claude Opus 9" },
  loaded: true,
}
const wire = (choices: Partial<AgentChoices>) => ({ ...CHOICES, ...choices, loaded: undefined })

function sse() {
  const text = `event: status\ndata: ${JSON.stringify({ phase: "running", conversationId: "c-1" })}\n\nevent: result\ndata: ${JSON.stringify({ text: "ok", conversationId: "c-1" })}\n\n`
  return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close() } }), { status: 200 })
}

function stubFetch(choices: unknown, extra: (url: string) => Response | undefined = () => undefined) {
  const turns = vi.fn().mockImplementation(async () => sse())
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const special = extra(String(url))
    if (special) return Promise.resolve(special)
    return String(url).startsWith("/api/agent/choices")
      ? Promise.resolve({ ok: true, status: 200, json: async () => choices })
      : turns(url, init)
  })
  return turns
}
const chatProps = (overrides: Partial<Parameters<typeof AgentChat>[0]> = {}) => ({ workspaceId: "ws-1", basePath: "/acme/product", conversations: [], activeConversationId: null, initialMessages: [], userInitials: "RB", userId: "u1", ...overrides })
const KEY = modelPickStorageKey("u1", "ws-1")

beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); window.localStorage.clear() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as { __geode?: unknown }).__geode })

async function send(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Message the agent" }), { target: { value: text } })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send message" })) })
}

describe("defaultModelFor", () => {
  it("resolves to the selected agent's model, else the deployment default", () => {
    expect(defaultModelFor(CHOICES, "")).toBe("claude-opus-9")
    expect(defaultModelFor(CHOICES, "a-mine")).toBe("claude-sonnet-5")
    expect(defaultModelFor(CHOICES, "builtin")).toBe("claude-sonnet-5")
    expect(defaultModelFor({ ...CHOICES, defaultAgentId: null }, "")).toBe("claude-sonnet-5")
  })
})

describe("AgentChat model picker", () => {
  it("omits the Model section when the deployment offers no model choice (e.g. Bedrock)", async () => {
    stubFetch(wire({ models: [] }))
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Agent")
    expect(await hasListbox("Model")).toBe(false)
  })

  it("omits the Model section when the only model on offer is what Default already gives", async () => {
    stubFetch(wire({ agents: [], defaultAgentId: null, models: [MODELS[0]] }))
    render(<AgentChat {...chatProps()} />)
    await act(async () => {})
    expect(await hasListbox("Model")).toBe(false)
  })

  it("appears for the built-in assistant alone (no cloud agents) when there are models to choose from", async () => {
    stubFetch(wire({ agents: [], defaultAgentId: null }))
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    expect(await hasListbox("Agent")).toBe(false)
    expect(await optionNames("Model")).toEqual(["Default (Claude Sonnet 5)", "Claude Sonnet 5", "Claude Opus 9"])
  })

  it("shows the effective model in the Default option, and follows the agent until the user picks one", async () => {
    stubFetch(CHOICES)
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    expect(await chipValue("Model")).toBe("Default (Claude Opus 9)")
    expect(await optionNames("Model")).toEqual(["Default (Claude Opus 9)", "Claude Sonnet 5", "Claude Opus 9"])

    await choose("Agent", "Mine")
    expect(await chipValue("Model")).toBe("Default (Claude Sonnet 5)")
    await choose("Agent", "Compass Agent")
    expect(await chipValue("Model")).toBe("Default (Claude Sonnet 5)")
  })

  it("sends no model while on Default and keeps the override pill hidden", async () => {
    const turns = stubFetch(CHOICES)
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    expect(screen.queryByTestId("composer-model-override-pill")).toBeNull()
    await send("hello")
    await waitFor(() => expect(turns).toHaveBeenCalled())
    expect(JSON.parse(turns.mock.calls[0][1].body)).not.toHaveProperty("model")
  })

  it("sends the explicit pick, shows the contextual override pill, and remembers it per user and workspace", async () => {
    const turns = stubFetch(CHOICES)
    const { unmount } = render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    await choose("Model", "Claude Sonnet 5")
    expect(screen.getByTestId("composer-model-override-pill")).toHaveTextContent("Claude Sonnet 5")
    await send("hello")
    await waitFor(() => expect(turns).toHaveBeenCalled())
    expect(JSON.parse(turns.mock.calls[0][1].body)).toMatchObject({ model: "claude-sonnet-5" })
    expect(window.localStorage.getItem(KEY)).toBe("claude-sonnet-5")
    expect(window.localStorage.getItem(modelPickStorageKey("u2", "ws-1"))).toBeNull()
    expect(window.localStorage.getItem(modelPickStorageKey("u1", "ws-2"))).toBeNull()
    unmount()

    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    expect(await chipValue("Model")).toBe("Claude Sonnet 5")
    expect(screen.getByTestId("composer-model-override-pill")).toHaveTextContent("Claude Sonnet 5")
  })

  it("an explicit pick survives an agent change; picking Default again clears the memory", async () => {
    stubFetch(CHOICES)
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    await choose("Model", "Claude Sonnet 5")
    await choose("Agent", "Mine")
    expect(await chipValue("Model")).toBe("Claude Sonnet 5")
    await choose("Model", "Default (Claude Sonnet 5)")
    expect(window.localStorage.getItem(KEY)).toBeNull()
    expect(screen.queryByTestId("composer-model-override-pill")).toBeNull()
  })

  it("resets to Default, and forgets, a remembered model that is no longer offered", async () => {
    window.localStorage.setItem(KEY, "claude-retired-1")
    const turns = stubFetch(CHOICES)
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull())
    expect(await chipValue("Model")).toBe("Default (Claude Opus 9)")
    await send("hello")
    await waitFor(() => expect(turns).toHaveBeenCalled())
    expect(JSON.parse(turns.mock.calls[0][1].body)).not.toHaveProperty("model")
  })

  it("does not judge a remembered pick before the choices have loaded (or when they fail to)", async () => {
    window.localStorage.setItem(KEY, "claude-opus-9")
    vi.stubGlobal("fetch", () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) }))
    render(<AgentChat {...chatProps()} />)
    await act(async () => {})
    expect(window.localStorage.getItem(KEY)).toBe("claude-opus-9")
    expect(await hasListbox("Model")).toBe(false)
  })

  it("names the model a live run answers on, beside the agent's name", async () => {
    const run = { id: "r-1", conversationId: "c-1", status: "RUNNING", lastSeq: 0, done: false, error: null, errorCode: null, deadlineAt: "2099-01-01T00:00:00Z", startedByUserId: "u1", agentName: "Triage", model: "claude-opus-9" }
    stubFetch(CHOICES, (url) => (url.includes("/conversations/c-1/run") ? new Response(JSON.stringify({ run, available: true })) : url.startsWith("/api/agent/runs/") ? new Response("", { status: 404 }) : undefined))
    render(<AgentChat {...chatProps({ activeConversationId: "c-1" })} />)
    expect(await screen.findByText("Triage is answering on Claude Opus 9.")).toBeInTheDocument()
  })

  it("disables the unified trigger while a turn streams", async () => {
    const stuck = vi.fn().mockImplementation(() => new Promise(() => {}))
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => String(url).startsWith("/api/agent/choices") ? Promise.resolve({ ok: true, status: 200, json: async () => CHOICES }) : stuck(url, init))
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    await send("hello")
    await waitFor(() => expect(unifiedTrigger()).toBeDisabled())
  })
})

describe("AgentChat model picker: workspace changes and early sends", () => {
  const OTHER_CHOICES = { ...CHOICES, agents: [], defaultAgentId: null, models: [MODELS[0], { value: "claude-haiku-9", label: "Claude Haiku 9" }], loaded: undefined }

  it("does not judge workspace B's remembered pick against workspace A's models when the workspace changes", async () => {
    window.localStorage.setItem(modelPickStorageKey("u1", "ws-2"), "claude-haiku-9")
    vi.stubGlobal("fetch", (url: string) =>
      String(url).startsWith("/api/agent/choices")
        ? Promise.resolve({ ok: true, status: 200, json: async () => (String(url).includes("ws-2") ? OTHER_CHOICES : { ...CHOICES, loaded: undefined }) })
        : Promise.reject(new Error("unexpected")),
    )
    const { rerender } = render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    await choose("Model", "Claude Sonnet 5")
    rerender(<AgentChat {...chatProps({ workspaceId: "ws-2" })} />)
    await waitFor(() => expect(screen.getByTestId("composer-model-override-pill")).toHaveTextContent("Claude Haiku 9"))
    expect(window.localStorage.getItem(modelPickStorageKey("u1", "ws-2"))).toBe("claude-haiku-9")
    expect(window.localStorage.getItem(modelPickStorageKey("u1", "ws-1"))).toBe("claude-sonnet-5")
  })

  it("sends no model before the choices have loaded, even with a remembered pick (it is validated first)", async () => {
    window.localStorage.setItem(KEY, "claude-sonnet-5")
    const turns = vi.fn().mockImplementation(async () => sse())
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (String(url).startsWith("/api/agent/choices") ? new Promise(() => {}) : turns(url, init)))
    render(<AgentChat {...chatProps()} />)
    await send("early")
    await waitFor(() => expect(turns).toHaveBeenCalled())
    expect(JSON.parse(turns.mock.calls[0][1].body)).not.toHaveProperty("model")
    expect(window.localStorage.getItem(KEY)).toBe("claude-sonnet-5")
  })

  it("keeps the rail's and the page's triggers independent when both are mounted", async () => {
    stubFetch(CHOICES)
    render(<><AgentChat {...chatProps()} /><AgentChat {...chatProps()} /></>)
    const triggers = await screen.findAllByTestId("composer-agent-trigger")
    expect(triggers).toHaveLength(2)
    const [first, second] = triggers
    await act(async () => { fireEvent.click(first!) })
    await screen.findByRole("listbox", { name: "Model" })
    expect(first).toHaveAttribute("aria-expanded", "true")
    expect(second).toHaveAttribute("aria-expanded", "false")
    expect(first!.getAttribute("aria-controls")).not.toBe(second!.getAttribute("aria-controls"))
  })
})

describe("per-chat model-driven harness switching and message badges", () => {
  const MULTI_HARNESS_CHOICES: AgentChoices = {
    agents: [{ id: "a-claude", name: "Claude Agent", shared: true, model: "claude-sonnet-5", harness: "claude" }],
    defaultAgentId: "a-claude",
    connectors: [],
    models: [
      { value: "claude-sonnet-5", label: "Claude Sonnet 5", harness: "claude" },
      { value: "gemini-4-neon-high", label: "Gemini 4 Neon High", harness: "antigravity" },
      { value: "anthropic/claude-sonnet-5.5", label: "Anthropic / Claude Sonnet 5.5", harness: "opencode-acp" },
    ],
    deploymentModel: "claude-sonnet-5",
    modelLabels: {
      "claude-sonnet-5": "Claude Sonnet 5",
      "gemini-4-neon-high": "Gemini 4 Neon High",
      "anthropic/claude-sonnet-5.5": "Anthropic / Claude Sonnet 5.5",
    },
    loaded: true,
  }

  it("derives compact harness badges from message model ids", () => {
    expect(harnessBadgeForModel("claude-sonnet-5", MULTI_HARNESS_CHOICES)).toEqual({
      harness: "claude",
      label: "Claude",
      title: "Claude Sonnet 5 · Claude (Agent SDK)",
    })
    expect(harnessBadgeForModel("gemini-4-neon-high", MULTI_HARNESS_CHOICES)).toEqual({
      harness: "antigravity",
      label: "Antigravity",
      title: "Gemini 4 Neon High · Gemini Antigravity (ACP)",
    })
    expect(harnessBadgeForModel("anthropic/claude-sonnet-5.5", MULTI_HARNESS_CHOICES)).toEqual({
      harness: "opencode-acp",
      label: "OpenCode",
      title: "Anthropic / Claude Sonnet 5.5 · OpenCode (ACP)",
    })
    expect(harnessBadgeForModel("us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toMatchObject({
      harness: "claude",
      label: "Claude",
    })
    expect(harnessBadgeForModel(null)).toBeNull()
    expect(harnessBadgeForModel("")).toBeNull()
  })

  it("finds the last assistant message model in a conversation", () => {
    expect(
      lastConversationModel([
        { role: "user", model: null },
        { role: "assistant", model: "claude-sonnet-5" },
        { role: "user", model: null },
        { role: "assistant", model: "gemini-4-neon-high" },
        { role: "user", model: null },
      ]),
    ).toBe("gemini-4-neon-high")
    expect(lastConversationModel([{ role: "user", model: "gemini-4-neon-high" }])).toBeNull()
  })

  it("sends the matching harness when switching models in the unified picker, and omits harness on Default", async () => {
    const turns = stubFetch(wire(MULTI_HARNESS_CHOICES))
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Model")
    await send("default turn")
    await waitFor(() => expect(turns).toHaveBeenCalledTimes(1))
    const firstBody = JSON.parse(turns.mock.calls[0][1].body)
    expect(firstBody).not.toHaveProperty("model")
    expect(firstBody).not.toHaveProperty("harness")

    await choose("Model", "Gemini 4 Neon High")
    await send("gemini turn")
    await waitFor(() => expect(turns).toHaveBeenCalledTimes(2))
    expect(JSON.parse(turns.mock.calls[1][1].body)).toMatchObject({
      model: "gemini-4-neon-high",
      harness: "antigravity",
    })
  })

  it("restores the conversation's last-used model on reload and renders per-message harness badges", async () => {
    const turns = stubFetch(wire(MULTI_HARNESS_CHOICES), (url) => {
      if (url.startsWith("/api/agent/choices") || url.startsWith("/api/agent/turn")) return undefined
      if (url.includes("/processing")) return new Response("", { status: 404 })
      return new Response(JSON.stringify({}), { status: 200 })
    })
    render(
      <AgentChat
        {...chatProps({
          activeConversationId: "c-multi",
          initialMessages: [
            { id: "m1", role: "user", content: "First question" },
            { id: "m2", role: "assistant", content: "Claude answer", model: "claude-sonnet-5" },
            { id: "m3", role: "user", content: "Second question" },
            { id: "m4", role: "assistant", content: "Gemini answer", model: "gemini-4-neon-high" },
          ],
        })}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("composer-model-override-pill")).toHaveTextContent("Gemini 4 Neon High"))

    const badges = screen.getAllByTestId("message-harness-badge")
    expect(badges).toHaveLength(2)
    expect(badges[0]).toHaveAttribute("data-harness", "claude")
    expect(badges[0]).toHaveTextContent("Claude")
    expect(badges[1]).toHaveAttribute("data-harness", "antigravity")
    expect(badges[1]).toHaveTextContent("Antigravity")

    await send("follow up")
    await waitFor(() => expect(turns).toHaveBeenCalledTimes(1))
    expect(JSON.parse(turns.mock.calls[0][1].body)).toMatchObject({
      model: "gemini-4-neon-high",
      harness: "antigravity",
    })

    await choose("Model", "Anthropic / Claude Sonnet 5.5")
    expect(screen.getByTestId("composer-model-override-pill")).toHaveTextContent("Anthropic / Claude Sonnet 5.5")
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })
})
