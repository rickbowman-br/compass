// @vitest-environment jsdom
//
// Agent selection in the Option C unified chat composer popover and the Send to agent menu.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }))

import { AgentChat } from "@/components/agent/agent-chat"
import { SendToAgentPicker } from "@/components/agent/send-to-agent-picker"
import { choose, chipValue, hasListbox, optionNames, unifiedTrigger, waitForListbox } from "./composer-chips"

const CHOICES = { agents: [{ id: "a-shared", name: "Triage", shared: true }, { id: "a-mine", name: "Mine", shared: false }], defaultAgentId: "a-shared" }

function sse() {
  const text = `event: status\ndata: ${JSON.stringify({ phase: "running", conversationId: "c-1" })}\n\nevent: result\ndata: ${JSON.stringify({ text: "ok", conversationId: "c-1" })}\n\n`
  return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close() } }), { status: 200 })
}

/** Answers the choices lookup with `choices` and records every other request. */
function stubFetch(choices: unknown, options: { status?: number } = {}) {
  const turns = vi.fn().mockImplementation(async () => sse())
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    String(url).startsWith("/api/agent/choices")
      ? Promise.resolve({ ok: (options.status ?? 200) < 400, status: options.status ?? 200, json: async () => choices })
      : turns(url, init),
  )
  return turns
}
const chatProps = (overrides: Partial<Parameters<typeof AgentChat>[0]> = {}) => ({ workspaceId: "ws-1", basePath: "/acme/product", conversations: [], activeConversationId: null, initialMessages: [], userInitials: "RB", userId: "u1", ...overrides })

beforeEach(() => { Element.prototype.scrollIntoView = vi.fn() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as { __geode?: unknown }).__geode })

async function send(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Message the agent" }), { target: { value: text } })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send message" })) })
}

describe("AgentChat agent selector", () => {
  it("omits the Agent listbox when the member has no cloud agents to pick", async () => {
    stubFetch({ agents: [], defaultAgentId: null })
    render(<AgentChat {...chatProps()} />)
    await act(async () => {})
    expect(await hasListbox("Agent")).toBe(false)
  })

  it("omits the Agent listbox when the lookup fails (the chat behaves as before)", async () => {
    stubFetch({}, { status: 500 })
    render(<AgentChat {...chatProps()} />)
    await act(async () => {})
    expect(await hasListbox("Agent")).toBe(false)
  })

  it("defaults to the resolved default and sends no agentId, leaving the choice to the server", async () => {
    const turns = stubFetch(CHOICES)
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Agent")
    expect(await chipValue("Agent")).toBe("Default (Triage)")
    expect(await optionNames("Agent")).toEqual(["Default (Triage)", "Compass Agent", "Triage (shared)", "Mine"])
    await send("hello")
    await waitFor(() => expect(turns).toHaveBeenCalled())
    expect(JSON.parse(turns.mock.calls[0][1].body)).not.toHaveProperty("agentId")
  })

  it("sends the chosen agent's id", async () => {
    const turns = stubFetch(CHOICES)
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Agent")
    await choose("Agent", "Mine")
    await send("hello")
    await waitFor(() => expect(turns).toHaveBeenCalled())
    expect(JSON.parse(turns.mock.calls[0][1].body).agentId).toBe("a-mine")
  })

  it('sends "builtin" when the built-in agent is chosen on purpose', async () => {
    const turns = stubFetch(CHOICES)
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Agent")
    await choose("Agent", "Compass Agent")
    await send("hello")
    await waitFor(() => expect(turns).toHaveBeenCalled())
    expect(JSON.parse(turns.mock.calls[0][1].body).agentId).toBe("builtin")
  })

  it("starts with the agent from ?agentId when the member can pick it, and ignores one they cannot", async () => {
    stubFetch(CHOICES)
    render(<AgentChat {...chatProps({ initialAgentId: "a-mine" })} />)
    await waitForListbox("Agent")
    expect(await chipValue("Agent")).toBe("Mine")
    cleanup()
    stubFetch(CHOICES)
    render(<AgentChat {...chatProps({ initialAgentId: "someone-elses" })} />)
    await waitForListbox("Agent")
    expect(await chipValue("Agent")).toBe("Default (Triage)")
  })
})

describe("AgentChat composer layout", () => {
  it("has no context strip until there is a status or a chip to show, and a quiet footer trigger", async () => {
    stubFetch({ agents: [], defaultAgentId: null })
    const { container } = render(<AgentChat {...chatProps()} />)
    await act(async () => {})
    expect(container.querySelector('[data-slot="composer-strip"]')).toBeNull()
    const footer = container.querySelector('[data-slot="composer-footer"]')
    expect(footer).not.toBeNull()
    expect(footer).toContainElement(screen.getByRole("button", { name: "Attach a file" }))
    expect(footer).toContainElement(unifiedTrigger())
    expect(await hasListbox("Agent")).toBe(false)
  })

  it("hosts the unified Agent trigger in the footer once there are agents to pick", async () => {
    stubFetch(CHOICES)
    const { container } = render(<AgentChat {...chatProps()} />)
    await waitForListbox("Agent")
    expect(container.querySelector('[data-slot="composer-footer"]')).toContainElement(unifiedTrigger())
    expect(container.querySelector('[data-slot="composer-strip"]')).toBeNull()
  })
})

describe("AgentChat chips follow the composer's disabled state", () => {
  for (const variant of ["page", "rail"] as const) {
    it(`disables the unified Agent/Model trigger when the composer is blocked (${variant})`, async () => {
      vi.stubGlobal("fetch", (url: string) => {
        const u = String(url)
        if (u.startsWith("/api/agent/choices")) return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...CHOICES, models: [{ value: "m1", label: "M1" }, { value: "m2", label: "M2" }], deploymentModel: "m1", modelLabels: {} }) })
        if (u.includes("/processing")) return Promise.resolve(new Response("unavailable", { status: 503 }))
        return Promise.resolve(new Response(JSON.stringify({ run: null, available: true })))
      })
      render(<AgentChat {...chatProps({ variant, activeConversationId: "c-1" })} />)
      await waitFor(() => expect(screen.getByRole("textbox")).toBeDisabled())
      expect(unifiedTrigger()).toBeDisabled()
    })
  }

  it("keeps the unified trigger enabled when nothing blocks the composer", async () => {
    stubFetch({ ...CHOICES, models: [{ value: "m1", label: "M1" }, { value: "m2", label: "M2" }], deploymentModel: "m1", modelLabels: {} })
    render(<AgentChat {...chatProps()} />)
    await waitForListbox("Agent")
    expect(unifiedTrigger()).toBeEnabled()
  })
})

describe("AgentChat in the rail", () => {
  it("renders the same unified composer trigger in the rail variant", async () => {
    stubFetch(CHOICES)
    const { container } = render(<AgentChat {...chatProps({ variant: "rail" })} />)
    await waitForListbox("Agent")
    expect(container.querySelector('[data-slot="composer-card"]')).toContainElement(unifiedTrigger())
    expect(screen.getByRole("textbox", { name: "Message the agent" })).toBeInTheDocument()
    await choose("Agent", "Mine")
    expect(await chipValue("Agent")).toBe("Mine")
  })
})

describe("SendToAgentPicker with cloud agents", () => {
  const picker = () => (
    <SendToAgentPicker orgSlug="acme" workspaceSlug="product" entityType="solutionPlan" entityId="plan-1">Send to agent</SendToAgentPicker>
  )

  async function openMenu() {
    const trigger = await screen.findByRole("button", { name: /send to agent/i, expanded: false }, { timeout: 5000 })
    await act(async () => {
      trigger.focus()
      fireEvent.keyDown(trigger, { key: "ArrowDown" })
    })
    return screen.findByRole("menu", { name: /send to agent/i }, { timeout: 5000 })
  }

  it("stays the plain link when there are no cloud agents", async () => {
    stubFetch({ agents: [], defaultAgentId: null })
    render(picker())
    await act(async () => {})
    expect(screen.getByRole("link", { name: /send to agent/i })).toHaveAttribute("href", "/acme/product/agent?entityType=solutionPlan&entityId=plan-1")
  })

  it("becomes a menu naming the default first and offering every other agent and the built-in one", async () => {
    stubFetch(CHOICES)
    render(picker())
    const menu = within(await openMenu())
    const defaultLink = menu.getByRole("link", { name: "Triage (default)" })
    expect(defaultLink).toHaveAttribute("href", "/acme/product/agent?entityType=solutionPlan&entityId=plan-1")
    expect(menu.getByRole("link", { name: "Mine" })).toHaveAttribute("href", "/acme/product/agent?entityType=solutionPlan&entityId=plan-1&agentId=a-mine")
    expect(menu.getByRole("link", { name: "Built-in cloud agent" })).toHaveAttribute("href", "/acme/product/agent?entityType=solutionPlan&entityId=plan-1&agentId=builtin")
    expect(screen.queryByText("Geode")).toBeNull()
  })

  it("keeps Built-in cloud agent as the first plain link when agents exist but none is the default", async () => {
    stubFetch({ ...CHOICES, defaultAgentId: null })
    render(picker())
    const menu = within(await openMenu())
    expect(menu.getByRole("link", { name: "Built-in cloud agent" })).toHaveAttribute("href", "/acme/product/agent?entityType=solutionPlan&entityId=plan-1")
    expect(menu.getByRole("link", { name: "Triage" })).toBeInTheDocument()
  })
})
