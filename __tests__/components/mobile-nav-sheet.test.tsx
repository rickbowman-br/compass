// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, describe, expect, it, vi } from "vitest"

let mockPathname = "/acme/product/feedback"
vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}))

import { MobileNavSheet, resolveMobileSectionLabel } from "@/components/mobile-nav-sheet"

const baseProps = {
  open: true,
  onOpenChange: vi.fn(),
  orgSlug: "acme",
  workspaceSlug: "product",
  workspaceName: "Product",
}

describe("MobileNavSheet", () => {
  afterEach(() => {
    cleanup()
    mockPathname = "/acme/product/feedback"
    vi.clearAllMocks()
  })

  it("includes Conversations and core workspace sections with 1:1 desktop parity", () => {
    render(<MobileNavSheet {...baseProps} />)

    const nav = screen.getByRole("navigation", { name: "Primary navigation" })
    expect(within(nav).getByRole("link", { name: "Conversations" })).toHaveAttribute(
      "href",
      "/acme/product/conversations",
    )
    expect(within(nav).getByRole("link", { name: "Home" })).toHaveAttribute("href", "/acme/product/home")
    expect(within(nav).getByRole("link", { name: "Decisions" })).toHaveAttribute("href", "/acme/product/decisions")
    expect(within(nav).getByRole("link", { name: "Roadmap" })).toHaveAttribute("href", "/acme/product/roadmap")
    expect(within(nav).getByRole("link", { name: "Tasks" })).toHaveAttribute("href", "/acme/product/tasks")
    expect(within(nav).getByRole("link", { name: "Docs" })).toHaveAttribute("href", "/acme/product/docs")
    expect(within(nav).getByRole("link", { name: "Feedback" })).toHaveAttribute("href", "/acme/product/feedback")
    expect(within(nav).getByRole("link", { name: "Feedback" })).toHaveAttribute("aria-current", "page")
  })

  it("respects the research capture and updates rollout gates", () => {
    const first = render(<MobileNavSheet {...baseProps} researchCaptureEnabled={false} updatesEnabled={false} />)
    expect(screen.queryByRole("link", { name: "Research" })).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Updates" })).not.toBeInTheDocument()
    first.unmount()

    render(<MobileNavSheet {...baseProps} researchCaptureEnabled updatesEnabled />)
    expect(screen.getByRole("link", { name: "Research" })).toHaveAttribute("href", "/acme/product/capture")
    expect(screen.getByRole("link", { name: "Updates" })).toHaveAttribute("href", "/acme/product/updates")
  })

  it("filters views live from the thumb-zone filter input and closes when a destination is tapped", () => {
    const onOpenChange = vi.fn()
    render(<MobileNavSheet {...baseProps} onOpenChange={onOpenChange} />)

    const filterInput = screen.getByRole("searchbox", { name: "Filter views" })
    fireEvent.change(filterInput, { target: { value: "conv" } })

    const nav = screen.getByRole("navigation", { name: "Primary navigation" })
    expect(within(nav).getByRole("link", { name: "Conversations" })).toBeInTheDocument()
    expect(within(nav).queryByRole("link", { name: "Roadmap" })).not.toBeInTheDocument()

    fireEvent.click(within(nav).getByRole("link", { name: "Conversations" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("renders workspace switcher links when multiple workspaces are accessible", () => {
    mockPathname = "/acme/product/roadmap"
    render(
      <MobileNavSheet
        {...baseProps}
        showOrgRoadmap
        workspaces={[
          { id: "ws-1", name: "Product", slug: "product", orgSlug: "acme", orgName: "Acme" },
          { id: "ws-2", name: "Growth", slug: "growth", orgSlug: "acme", orgName: "Acme" },
        ]}
      />,
    )

    expect(screen.getByRole("link", { name: "Growth" })).toHaveAttribute("href", "/acme/growth/roadmap")
    expect(screen.getByRole("link", { name: "All roadmaps" })).toHaveAttribute("href", "/acme/roadmap")
    expect(screen.getByRole("link", { name: "All workspaces" })).toHaveAttribute("href", "/dashboard")
  })
})

describe("resolveMobileSectionLabel", () => {
  const common = {
    orgSlug: "acme",
    workspaceSlug: "product",
    workspaceName: "Product",
    okrsLabel: "OKRs",
    discoveryLabel: "Opportunities",
    solutionsLabel: "Solutions",
  }

  it("resolves workspace and org routes accurately", () => {
    expect(resolveMobileSectionLabel({ ...common, pathname: "/acme/product/conversations" })).toBe("Conversations")
    expect(resolveMobileSectionLabel({ ...common, pathname: "/acme/product/agent" })).toBe("Conversations")
    expect(resolveMobileSectionLabel({ ...common, pathname: "/acme/product/roadmap" })).toBe("Roadmap")
    expect(resolveMobileSectionLabel({ ...common, pathname: "/acme/product/okrs" })).toBe("OKRs")
    expect(resolveMobileSectionLabel({ ...common, pathname: "/acme/product/discovery/abc" })).toBe("Opportunities")
    expect(resolveMobileSectionLabel({ ...common, pathname: "/acme/product/capture" })).toBe("Research")
    expect(resolveMobileSectionLabel({ ...common, pathname: "/acme/roadmap" })).toBe("All roadmaps")
    expect(resolveMobileSectionLabel({ ...common, pathname: "/acme/settings" })).toBe("Org Settings")
    expect(resolveMobileSectionLabel({ ...common, pathname: "/settings/agents" })).toBe("Settings")
  })
})
