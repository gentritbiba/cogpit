import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { AccountPicker } from "../AccountPicker"

vi.mock("@/hooks/useTokenUsage", () => ({ useTokenUsage: () => ({ usage: { fiveHour: { utilization: 30 }, sevenDay: { utilization: 70 } } }) }))
const fetchAccounts = vi.hoisted(() => vi.fn())
vi.mock("@/hooks/useAgentAccounts", () => ({ fetchAccounts }))
const report = {
  administer: true, defaultId: "work",
  accounts: [{ id: "default", label: "System login" }, { id: "work", label: "Work" }, { id: "old", label: "Old", retired: true }],
}

it("loads usage when opened and selects only the requested session account", async () => {
  const onChoose = vi.fn()
  fetchAccounts.mockResolvedValue({ ...report, accounts: [
    { ...report.accounts[0], email: "test@example.com", usage: { sevenDay: { utilization: 12 } } },
    ...report.accounts.slice(1),
  ] })
  render(<AccountPicker report={report} kind="codex" value="work" onChoose={onChoose} />)
  expect(fetchAccounts).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole("button", { name: "Account: Work" }))
  expect(await screen.findByText(/12%/)).toBeInTheDocument()
  expect(screen.queryByText("Old")).toBeNull()
  await userEvent.click(screen.getByRole("button", { name: /System login/ }))
  expect(onChoose).toHaveBeenCalledExactlyOnceWith("default")
})

it("shows the weekly limit next to the current name with one account", () => {
  render(<AccountPicker report={{ ...report, accounts: report.accounts.slice(1) }} kind="codex" value="work" onChoose={vi.fn()} />)
  expect(screen.getByRole("button", { name: "Account: Work" })).toHaveTextContent("Work7d 70%")
})
