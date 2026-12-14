import type { ReactNode } from "react"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ProjectScopePicker } from "../ProjectScopePicker"
import type { ProjectScopeOption } from "../projectScope"

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverTrigger: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...props} />,
  PopoverContent: ({ children }: { children: ReactNode }) => <div data-testid="popover">{children}</div>,
}))
vi.mock("@/components/ProjectContextMenu", () => ({
  ProjectContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/ProjectFavicon", () => ({
  ProjectFavicon: ({ fallback }: { fallback: ReactNode }) => <>{fallback}</>,
}))

const options: ProjectScopeOption[] = [
  { key: "work/app", customName: "App", dirName: "-work-app", cwd: "/work/app", dirNames: ["-work-app"], total: 12, live: 2, needsYou: 1, worktrees: 0, crews: 0 },
  { key: "work/lib", dirName: "-work-lib", cwd: "/work/lib", dirNames: ["-work-lib"], total: 3, live: 0, needsYou: 0, worktrees: 0, crews: 0 },
]

Element.prototype.scrollIntoView = vi.fn()

afterEach(cleanup)

describe("ProjectScopePicker", () => {
  it("describes the all-projects scope and lets the user pick a project", () => {
    const onChange = vi.fn()
    render(<ProjectScopePicker options={options} value={null} focused={null} totalSessions={15} onChange={onChange} />)

    const trigger = screen.getByRole("button", { name: "Choose a project to focus on" })
    expect(trigger).toHaveTextContent("All projects")
    expect(trigger).toHaveAttribute("title", "2 projects, 15 sessions")

    const list = within(screen.getByTestId("popover"))
    const app = list.getByText("App").closest("[cmdk-item]")!
    expect(app).toHaveTextContent("work/app")
    expect(within(app as HTMLElement).getByLabelText("1 request waiting for you")).toBeInTheDocument()
    expect(within(app as HTMLElement).getByLabelText("2 live sessions")).toBeInTheDocument()
    expect(list.getByText("All projects").closest("[cmdk-item]")).toHaveAttribute("data-checked", "true")

    fireEvent.click(app)
    expect(onChange).toHaveBeenCalledWith("work/app")
  })

  it("becomes the focused project's header row with its actions beside it", () => {
    const onChange = vi.fn()
    render(
      <ProjectScopePicker
        options={options}
        value="work/app"
        focused={options[0]}
        totalSessions={15}
        onChange={onChange}
        onRenameProject={vi.fn()}
      >
        <button type="button">New</button>
      </ProjectScopePicker>,
    )

    const trigger = screen.getByRole("button", { name: "Focused on App. Change project" })
    expect(trigger).toHaveTextContent("App")
    expect(trigger).toHaveAttribute("title", "12 sessions, 2 live")
    expect(trigger).not.toHaveTextContent("12 sessions")
    const action = screen.getByRole("button", { name: "New" })
    expect(trigger.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(within(screen.getByTestId("popover")).getByText("All projects"))
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it("shortens unique folders while keeping matching project names distinct", () => {
    const props = { value: "work/lib", focused: options[1], totalSessions: 15, onChange: vi.fn() }
    const { rerender } = render(<ProjectScopePicker {...props} options={options} />)
    const trigger = screen.getByRole("button", { name: "Focused on work/lib. Change project" })
    expect(trigger).toHaveTextContent("lib")
    expect(trigger).not.toHaveTextContent("work/")
    rerender(<ProjectScopePicker {...props} options={[...options, { ...options[1], key: "other/lib" }]} />)
    expect(trigger).toHaveTextContent("work/lib")
  })

  it("shows how many requests in other projects are waiting while focused", () => {
    render(<ProjectScopePicker options={options} value="work/lib" focused={options[1]} totalSessions={15} onChange={vi.fn()} />)
    expect(screen.getByLabelText("1 request in another project is waiting for you")).toHaveTextContent("1")
    cleanup()

    render(<ProjectScopePicker options={options} value="work/app" focused={options[0]} totalSessions={15} onChange={vi.fn()} />)
    expect(screen.queryByLabelText(/in another project/)).not.toBeInTheDocument()
    cleanup()

    render(<ProjectScopePicker options={options} value={null} focused={null} totalSessions={15} onChange={vi.fn()} />)
    expect(screen.queryByLabelText(/in another project/)).not.toBeInTheDocument()
  })

  it("keeps a focused project that has no listed sessions selectable", () => {
    render(<ProjectScopePicker options={options} value="work/gone" focused={null} totalSessions={15} onChange={vi.fn()} />)

    const trigger = screen.getByRole("button", { name: "Focused on work/gone. Change project" })
    expect(trigger).toHaveAttribute("title", "No sessions listed")
  })

  it("keeps the project switcher and actions on one row below the window controls", () => {
    const { container } = render(
      <ProjectScopePicker options={options} value={null} focused={null} totalSessions={15} onChange={vi.fn()}>
        <button type="button">New</button>
      </ProjectScopePicker>,
    )

    const row = container.firstElementChild as HTMLElement
    expect(row).not.toHaveClass("window-inset-start")
    const parts = Array.from(row.children).filter((child) => child.getAttribute("data-testid") !== "popover")
    expect(parts).toHaveLength(3)
    expect(parts[0]).toBe(screen.getByRole("button", { name: "Choose a project to focus on" }))
    expect(parts[1]).toHaveClass("flex-1")
    expect(parts[2]).toBe(screen.getByRole("button", { name: "New" }))
  })
})
