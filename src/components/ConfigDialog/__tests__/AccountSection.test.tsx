import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"
import { AccountSection } from "../AccountSection"

const mocks = vi.hoisted(() => ({ authFetch: vi.fn(), signIn: vi.fn(() => true) }))
vi.mock("@/lib/auth", () => ({ authFetch: mocks.authFetch }))
vi.mock("@/lib/agents/signIn", () => ({ useCanRunSignIn: () => true, startAgentSignIn: mocks.signIn, useSignInCommand: () => null }))
vi.mock("@/lib/agents/availability", () => ({ refreshAgentAvailability: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  let defaultId = "default"
  mocks.authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url.endsWith("/switch")) defaultId = JSON.parse(String(options?.body)).instanceId
    if (url === "/api/provider-instances") return Response.json({ instance: { id: "new" } })
    return Response.json({ defaultId, administer: true, accounts: [
      { id: "default", label: "System login" },
      { id: "work", label: "Work", usage: { sevenDay: { utilization: 79 } } },
    ] })
  })
})

it("sets the default and shows quota", async () => {
  render(<AccountSection kind="codex" disabled={false} />)
  await userEvent.click(await screen.findByRole("button", { name: /Codex accounts/ }))
  expect(await screen.findByText(/79%/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: "Make Work default" }))
  await waitFor(() => expect(screen.getByRole("button", { name: /Codex accounts/ })).toHaveTextContent("Work · 2 accounts"))
})

it("starts sign-in only for the newly created account", async () => {
  render(<AccountSection kind="claude" disabled={false} />)
  await userEvent.click(await screen.findByRole("button", { name: /Claude Code accounts/ }))
  await userEvent.type(screen.getByLabelText("Account name"), "Side project")
  await userEvent.click(screen.getByRole("button", { name: "Add account" }))
  expect(mocks.signIn).toHaveBeenCalledWith({ kind: "claude", instanceId: "new" })
})

it("hides mutations for read-only users", async () => {
  render(<AccountSection kind="codex" disabled />)
  await userEvent.click(await screen.findByRole("button", { name: /Codex accounts/ }))
  expect(screen.queryByRole("button", { name: /Make|Add|Sign in|Archive/ })).toBeNull()
})
