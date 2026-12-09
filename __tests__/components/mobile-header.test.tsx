// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"

let mockPathname = "/rbcodelabs/compass/okrs"
vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock("@/lib/actions/auth-actions", () => ({ signOutAction: vi.fn() }))

vi.mock("@/lib/meta-feedback-actions", () => ({ sendCompassFeedback: vi.fn() }))

vi.mock("@/components/panels/panel-context", () => ({
  usePanelContext: () => ({ openPanel: vi.fn() }),
}))

import { MobileHeader } from "@/components/mobile-header"

const baseProps = {
  orgSlug: "rbcodelabs",
  workspaceSlug: "compass",
  workspaceName: "Compass",
  userName: "Rick Bowman",
  userEmail: "rick@rbcodelabs.com",
}

function openAccountMenu(isOrgAdmin = false) {
  render(<MobileHeader {...baseProps} isOrgAdmin={isOrgAdmin} />)
  fireEvent.click(screen.getByRole("button", { name: "Account" }))
}

afterEach(() => {
  cleanup()
  mockPathname = "/rbcodelabs/compass/okrs"
})

describe("MobileHeader Option C navigation", () => {
  it("offers 1-tap access to Conversations directly in the mobile header", () => {
    render(<MobileHeader {...baseProps} />)

    const conversationsLink = screen.getByTestId("mobile-header-conversations")
    expect(conversationsLink).toHaveAttribute("href", "/rbcodelabs/compass/conversations")
    expect(conversationsLink).not.toHaveAttribute("aria-current")
  })

  it("marks the header Conversations trigger active on /conversations", () => {
    mockPathname = "/rbcodelabs/compass/conversations"
    render(<MobileHeader {...baseProps} />)

    const conversationsLink = screen.getByTestId("mobile-header-conversations")
    expect(conversationsLink).toHaveAttribute("aria-current", "page")
    expect(screen.getByTestId("mobile-nav-trigger")).toHaveTextContent("Conversations")
  })

  it("shows the current section in the quiet top switcher and opens the bottom sheet nav", async () => {
    mockPathname = "/rbcodelabs/compass/roadmap"
    render(<MobileHeader {...baseProps} researchCaptureEnabled updatesEnabled />)

    const trigger = screen.getByTestId("mobile-nav-trigger")
    expect(trigger).toHaveTextContent("Roadmap")
    expect(trigger).toHaveAttribute("aria-expanded", "false")

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute("aria-expanded", "true")

    const nav = await screen.findByRole("navigation", { name: "Primary navigation" })
    expect(within(nav).getByRole("link", { name: "Conversations" })).toHaveAttribute(
      "href",
      "/rbcodelabs/compass/conversations",
    )
    expect(within(nav).getByRole("link", { name: "Roadmap" })).toHaveAttribute("aria-current", "page")
    expect(within(nav).getByRole("link", { name: "Docs" })).toHaveAttribute("href", "/rbcodelabs/compass/docs")
    expect(within(nav).getByRole("link", { name: "Research" })).toHaveAttribute(
      "href",
      "/rbcodelabs/compass/capture",
    )
    expect(within(nav).getByRole("link", { name: "Updates" })).toHaveAttribute(
      "href",
      "/rbcodelabs/compass/updates",
    )
  })

  it("opens the workspace search palette from the mobile header search icon", async () => {
    render(<MobileHeader {...baseProps} />)

    fireEvent.click(screen.getByRole("button", { name: "Search workspace" }))
    expect(await screen.findByRole("combobox", { name: "Search workspace" })).toBeInTheDocument()
  })
})

describe("MobileHeader account menu", () => {
  /**
   * Mirrors the equivalent assertion in sidebar.test.tsx. The account-wide
   * `/settings/*` routes have no main-nav entry and no workspace-scoped
   * equivalent, so this dropdown is their only route into the UI — on mobile
   * it is the *only* one at all, since the sidebar is hidden below `md`.
   * `/settings/passkeys` shipped unreachable once because every test navigated
   * to it by URL; assert the link exists, not merely that the page renders.
   */
  it("links to both account-wide settings routes", async () => {
    openAccountMenu()

    expect(await screen.findByRole("link", { name: "My agents" })).toHaveAttribute(
      "href",
      "/settings/agents"
    )
    expect(await screen.findByRole("link", { name: "Passkeys" })).toHaveAttribute(
      "href",
      "/settings/passkeys"
    )
  })

  it("keeps workspace-scoped and User Guide links alongside them", async () => {
    openAccountMenu(true)

    expect(await screen.findByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/rbcodelabs/compass/settings"
    )
    expect(await screen.findByRole("link", { name: "Org Settings" })).toHaveAttribute(
      "href",
      "/rbcodelabs/settings"
    )
    expect(await screen.findByRole("link", { name: "User Guide" })).toHaveAttribute("href", "/help")
  })

  it("hides Org Settings from non-admins", async () => {
    openAccountMenu(false)

    expect(await screen.findByRole("link", { name: "User Guide" })).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Org Settings" })).not.toBeInTheDocument()
  })
})
