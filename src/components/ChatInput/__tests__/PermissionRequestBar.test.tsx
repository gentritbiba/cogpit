import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { PermissionRequestBar } from "../PermissionRequestBar"
import type { PermissionRequest } from "@/hooks/usePermissionRequests"

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function request(
  overrides: Partial<PermissionRequest> = {},
): PermissionRequest {
  return {
    requestId: "approval-1",
    toolName: "Bash",
    input: { command: "bun test" },
    toolUseId: "item-1",
    timestamp: 1,
    availableDecisions: ["allow", "allow_always", "deny"],
    ...overrides,
  }
}

describe("PermissionRequestBar", () => {
  it("shows a request without decisions to a reader who cannot answer", () => {
    render(<PermissionRequestBar requests={[request(), request({ requestId: "second" })]} />)

    expect(screen.getByText("bun test")).toBeInTheDocument()
    expect(screen.getByText("+1 more")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(screen.queryByText(/Resolve this approval/)).not.toBeInTheDocument()
  })

  it("requires an explicit approval for a prompt that defaults to no", () => {
    const onRespond = vi.fn()
    const onRespondAll = vi.fn()
    render(<PermissionRequestBar
      requests={[request({ defaultToNo: true, availableDecisions: ["allow", "deny"] }), request({ requestId: "second" })]}
      responding={new Set()}
      onRespond={onRespond}
      onRespondAll={onRespondAll}
    />)

    expect(screen.getByRole("button", { name: /Deny/ })).toHaveFocus()
    expect(screen.queryByRole("button", { name: /Allow all/ })).not.toBeInTheDocument()
    for (const key of ["a", "s"]) fireEvent.keyDown(window, { key })
    fireEvent.keyDown(window, { key: "A", shiftKey: true })
    expect(onRespond).not.toHaveBeenCalled()
    expect(onRespondAll).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Allow" }))
    expect(onRespond).toHaveBeenCalledWith("approval-1", "allow")
  })

  it("says when auto mode could not check a call, and leaves it out of Allow all", () => {
    render(<PermissionRequestBar requests={[request({ autoModeUnchecked: true }), request({ requestId: "second" })]} onRespond={vi.fn()} onRespondAll={vi.fn()} />)
    expect(screen.getByText("Auto mode couldn't check this one.")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Allow all/ })).not.toBeInTheDocument()
  })

  it("only renders and shortcuts decisions offered by the request", () => {
    const onRespond = vi.fn()
    render(
      <PermissionRequestBar
        requests={[request({ availableDecisions: ["allow", "deny"] })]}
        responding={new Set()}
        onRespond={onRespond}
        onRespondAll={vi.fn()}
      />,
    )

    expect(screen.getByRole("button", { name: /Deny/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /^AllowA$/ })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Session/ })).not.toBeInTheDocument()

    fireEvent.keyDown(window, { key: "s" })
    expect(onRespond).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: "a" })
    expect(onRespond).toHaveBeenCalledWith("approval-1", "allow")
  })

  it("only offers allow-all when every pending request supports one-time allow", () => {
    const { rerender } = render(
      <PermissionRequestBar
        requests={[
          request(),
          request({
            requestId: "approval-2",
            availableDecisions: ["allow_always", "deny"],
          }),
        ]}
        responding={new Set()}
        onRespond={vi.fn()}
        onRespondAll={vi.fn()}
      />,
    )

    expect(screen.queryByRole("button", { name: /Allow all/ })).not.toBeInTheDocument()

    rerender(
      <PermissionRequestBar
        requests={[request(), request({ requestId: "approval-2" })]}
        responding={new Set()}
        onRespond={vi.fn()}
        onRespondAll={vi.fn()}
      />,
    )
    expect(screen.getByRole("button", { name: /Allow all/ })).toBeInTheDocument()
  })

  it("explains when the protocol only offers decisions Cogpit cannot express", () => {
    render(
      <PermissionRequestBar
        requests={[request({ availableDecisions: [] })]}
        responding={new Set()}
        onRespond={vi.fn()}
        onRespondAll={vi.fn()}
      />,
    )

    expect(screen.getByText("Resolve this approval in Codex")).toBeInTheDocument()
    expect(screen.queryAllByRole("button")).toHaveLength(0)
  })

  it("shows terminal input as input to a running terminal rather than a command", () => {
    const onRespond = vi.fn()
    render(
      <PermissionRequestBar
        requests={[request({
          toolName: "write_stdin",
          input: { chars: "y⏎", session_id: "12" },
          description: "Terminal session 12",
          availableDecisions: ["allow", "deny"],
        })]}
        responding={new Set()}
        onRespond={onRespond}
        onRespondAll={vi.fn()}
      />,
    )

    expect(screen.getByText("Send terminal input")).toBeInTheDocument()
    expect(screen.queryByText("Run command")).not.toBeInTheDocument()
    expect(screen.getByText("y⏎")).toBeInTheDocument()
    expect(screen.getByText("Terminal session 12")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Deny/ }))
    expect(onRespond).toHaveBeenCalledWith("approval-1", "deny")
  })

  it("shows an MCP tool call with the agent's question and its arguments", () => {
    const onRespond = vi.fn()
    render(
      <PermissionRequestBar
        requests={[request({
          toolName: "github: Create issue",
          input: { message: "Allow github to create an issue?", arguments: { Title: "Bug" } },
        })]}
        responding={new Set()}
        onRespond={onRespond}
        onRespondAll={vi.fn()}
      />,
    )

    expect(screen.getByText("github: Create issue")).toBeInTheDocument()
    expect(screen.getByText('Allow github to create an issue? · {"Title":"Bug"}')).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Session/ }))
    expect(onRespond).toHaveBeenCalledWith("approval-1", "allow_always")
  })
})
