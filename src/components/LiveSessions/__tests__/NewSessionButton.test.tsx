import type { ButtonHTMLAttributes, ReactElement, ReactNode } from "react"
import { cloneElement, isValidElement } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { NewSessionButton } from "../NewSessionButton"

const mocks = vi.hoisted(() => ({
  fetchStartFolder: vi.fn(),
  useProjectList: vi.fn((_enabled: boolean) => [] as unknown[]),
  pickerProps: null as null | {
    onNewSession: (dirName: string, cwd?: string) => void
    onNewFolder: (cwd: string) => void
    defaultAgentKind: string
  },
}))

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ open, children }: { open: boolean; children: ReactNode }) => (
    <div data-testid="picker" data-open={open}>{children}</div>
  ),
  PopoverTrigger: ({ render: renderProp, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { render?: ReactElement }) => (
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>, props, children)
      : <button type="button" {...props}>{children}</button>
  ),
  PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/ProjectSwitcherList", () => ({
  useProjectList: mocks.useProjectList,
  ProjectSwitcherList: (props: NonNullable<typeof mocks.pickerProps>) => {
    mocks.pickerProps = props
    return <div data-testid="project-list" />
  },
}))

vi.mock("@/lib/folders", () => ({ fetchStartFolder: mocks.fetchStartFolder }))

beforeEach(() => { mocks.fetchStartFolder.mockReset().mockResolvedValue(null) })
afterEach(() => {
  cleanup()
  mocks.pickerProps = null
  mocks.useProjectList.mockClear()
})

function renderButton(overrides: Partial<Parameters<typeof NewSessionButton>[0]> = {}) {
  const props = {
    project: null,
    onNewSession: vi.fn(),
    onNewFolder: vi.fn(),
    defaultAgentKind: "claude" as const,
    pickerOpen: false,
    onPickerOpenChange: vi.fn(),
    ...overrides,
  }
  render(<NewSessionButton {...props} />)
  return props
}

const newSession = () => screen.getByRole("button", { name: "New session" })
const anotherFolder = () => screen.getByRole("button", { name: "New session in another folder" })

describe("NewSessionButton", () => {
  const project = { dirName: "-work-app", cwd: "/work/app", label: "App" }

  it("starts in the project at hand in one click, saying which and its shortcut", () => {
    const props = renderButton({ project })

    expect(newSession()).toHaveTextContent("New session")
    expect(newSession().getAttribute("title")).toMatch(/^New session in App \(.+\)$/)
    fireEvent.click(newSession())

    expect(props.onNewSession).toHaveBeenCalledExactlyOnceWith("-work-app", "/work/app")
    expect(mocks.fetchStartFolder).not.toHaveBeenCalled()
    expect(props.onPickerOpenChange).not.toHaveBeenCalled()
  })

  it("starts in the server's folder while no project is known, busy until it answers", async () => {
    let answer!: (path: string | null) => void
    mocks.fetchStartFolder.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const props = renderButton()
    expect(newSession().getAttribute("title")).toMatch(/^Start a new session \(.+\)$/)

    fireEvent.click(newSession())
    expect(newSession()).toBeDisabled()
    expect(anotherFolder()).toBeDisabled()

    await act(async () => answer("/home/amanda"))
    expect(props.onNewFolder).toHaveBeenCalledExactlyOnceWith("/home/amanda")
    expect(props.onPickerOpenChange).not.toHaveBeenCalled()
    expect(newSession()).toBeEnabled()
  })

  it.each([
    ["names none", () => mocks.fetchStartFolder.mockResolvedValue(null)],
    ["cannot be asked", () => mocks.fetchStartFolder.mockRejectedValue(new Error("offline"))],
  ])("asks for a folder where the server %s", async (_label, answer) => {
    answer()
    const props = renderButton()

    await act(async () => { fireEvent.click(newSession()) })

    expect(props.onPickerOpenChange).toHaveBeenCalledExactlyOnceWith(true)
    expect(props.onNewFolder).not.toHaveBeenCalled()
  })

  it("is disabled with a spinner while a session is being created", () => {
    renderButton({ project, creatingSession: true })

    expect(newSession()).toBeDisabled()
    expect(newSession().querySelector(".animate-spin")).not.toBeNull()
    expect(anotherFolder()).toBeDisabled()
  })

  it("offers every other project beside it, loaded only while the picker is open", () => {
    renderButton({ project })
    expect(anotherFolder()).toBeEnabled()
    expect(mocks.useProjectList).toHaveBeenLastCalledWith(false)
    expect(mocks.pickerProps?.defaultAgentKind).toBe("claude")
    cleanup()

    renderButton({ project, pickerOpen: true })
    expect(mocks.useProjectList).toHaveBeenLastCalledWith(true)
    expect(screen.getByTestId("picker")).toHaveAttribute("data-open", "true")
  })

  it("closes the picker and starts in the chosen project", () => {
    const props = renderButton({ project, pickerOpen: true })

    mocks.pickerProps!.onNewSession("-work-other", "/work/other")

    expect(props.onPickerOpenChange).toHaveBeenCalledWith(false)
    expect(props.onNewSession).toHaveBeenCalledExactlyOnceWith("-work-other", "/work/other")
  })

  it("closes the picker and starts in a chosen folder", () => {
    const props = renderButton({ project, pickerOpen: true })

    mocks.pickerProps!.onNewFolder("/work/new-thing")

    expect(props.onPickerOpenChange).toHaveBeenCalledWith(false)
    expect(props.onNewFolder).toHaveBeenCalledWith("/work/new-thing")
  })
})
