// @vitest-environment jsdom

import { createElement } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { UpdatesPage } from "@/lib/workspace-updates"

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    createElement("a", { href, ...rest }, children),
}))

import { UpdatesFeed } from "@/components/updates/updates-feed"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const item = {
  id: "ev-1",
  revision: 1,
  entityType: "TASK",
  entityId: "t1",
  groupType: "TASK",
  groupId: "t1",
  kind: "CREATED",
  title: "Task one",
  groupTitle: "Group one",
  href: "/acme/ws/tasks/t1",
  groupHref: "/acme/ws/tasks/t1",
  actor: "Alice",
  createdAt: "2026-01-01T00:00:00.000Z",
}
const page = (over: Partial<UpdatesPage> = {}) =>
  ({
    available: true,
    items: [item],
    cursor: null,
    markToken: "tok",
    readRevision: 0,
    snapshotRevision: 1,
    ...over,
  }) as unknown as UpdatesPage

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const renderFeed = () =>
  render(createElement(UpdatesFeed, { orgSlug: "acme", workspaceSlug: "ws", initial: page() }))

describe("UpdatesFeed catch-up failures", () => {
  it("refetches the feed when catch-up fails with 400 (expired snapshot)", async () => {
    const fresh = page({ items: [{ ...item, id: "ev-2", title: "Fresh task", groupTitle: "Fresh group" }] as never, markToken: "tok2" })
    const fetchMock = vi.fn(async (url: string) =>
      url.startsWith("/api/updates/catch-up") ? json(400, { error: "Invalid or expired token" }) : json(200, fresh),
    )
    vi.stubGlobal("fetch", fetchMock)
    renderFeed()

    fireEvent.click(screen.getByRole("button", { name: /mark caught up/i }))

    await waitFor(() => expect(screen.getAllByText(/Fresh (task|group)/).length).toBeGreaterThan(0))
    expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("/api/updates?"))).toBe(true)
    // The error is set after the refreshed page, so wait for it instead of reading it synchronously.
    expect(await screen.findByText(/out of date/i)).toBeInTheDocument()
  })

  it("shows a friendly retry message when fetch rejects", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch") }))
    renderFeed()

    fireEvent.click(screen.getByRole("button", { name: /mark caught up/i }))

    await waitFor(() => expect(screen.getByText(/couldn’t reach Compass/i)).toBeInTheDocument())
    expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument()
  })
})
