// Test helpers for Option C's unified composer Agent/Model popover (`composer-agent-trigger`).
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { expect } from "vitest"

export type ChipKind = "Agent" | "Model"

export const unifiedTrigger = () => screen.getByTestId("composer-agent-trigger")
export const findUnifiedTrigger = () => screen.findByTestId("composer-agent-trigger")

async function openUnified() {
  const trigger = await findUnifiedTrigger()
  if (trigger.getAttribute("aria-expanded") !== "true") {
    await act(async () => { fireEvent.click(trigger) })
  }
  await screen.findByTestId("composer-agent-popover")
}

async function closeUnified() {
  const trigger = screen.queryByTestId("composer-agent-trigger")
  if (trigger && trigger.getAttribute("aria-expanded") === "true") {
    await act(async () => { fireEvent.click(trigger) })
    await waitFor(() => expect(screen.queryByTestId("composer-agent-popover")).toBeNull())
  }
}

export async function waitForListbox(kind: ChipKind): Promise<void> {
  await waitFor(async () => {
    await openUnified()
    try {
      expect(screen.getByRole("listbox", { name: kind })).toBeInTheDocument()
    } finally {
      await closeUnified()
    }
  })
}

export async function hasListbox(kind: ChipKind): Promise<boolean> {
  await openUnified()
  try {
    return screen.queryByRole("listbox", { name: kind }) !== null
  } finally {
    await closeUnified()
  }
}

/** Selected option's accessible label inside the unified popover's Agent or Model listbox. */
export async function chipValue(kind: ChipKind): Promise<string> {
  await openUnified()
  try {
    const box = screen.getByRole("listbox", { name: kind })
    const selected = within(box).getByRole("option", { selected: true })
    return selected.getAttribute("aria-label")!
  } finally {
    await closeUnified()
  }
}

/** Lists option names inside the unified popover's Agent or Model listbox. */
export async function optionNames(kind: ChipKind): Promise<string[]> {
  await openUnified()
  try {
    const box = screen.getByRole("listbox", { name: kind })
    return within(box).getAllByRole("option").map((o) => o.getAttribute("aria-label")!)
  } finally {
    await closeUnified()
  }
}

/** Opens the unified popover and picks the option in the given listbox. */
export async function choose(kind: ChipKind, optionName: string) {
  await openUnified()
  const box = screen.getByRole("listbox", { name: kind })
  const option = within(box).getByRole("option", { name: optionName })
  await act(async () => { fireEvent.click(option) })
  await closeUnified()
}
