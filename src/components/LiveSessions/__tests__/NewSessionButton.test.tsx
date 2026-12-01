import type { ButtonHTMLAttributes, ReactElement, ReactNode } from "react"
import { cloneElement, isValidElement } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { NewSessionButton } from "../NewSessionButton"

const mocks = vi.hoisted(() => ({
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
    expect(props.onPickerOpenChange).not.toHaveBeenCalled()
  })

  it("starts where the server says while no project is known, busy until it has", async () => {
    let settle!: (outcome: "started") => void
    const onNewInStartFolder = vi.fn(() => new Promise<"started">((resolve) => { settle = resolve }))
    const props = renderButton({ onNewInStartFolder })
    expect(newSession().getAttribute("title")).toMatch(/^Start a new session \(.+\)$/)

    fireEvent.click(newSession())
    expect(newSession()).toBeDisabled()
    await act(async () => settle("started"))
    expect(onNewInStartFolder).toHaveBeenCalledOnce()
    expect(props.onPickerOpenChange).not.toHaveBeenCalled()
    expect(newSession()).toBeEnabled()
  })

  it("asks which project when the server leaves that to the user", async () => {
    const props = renderButton({ onNewInStartFolder: async () => "none" })
    await act(async () => fireEvent.click(newSession()))
    expect(props.onPickerOpenChange).toHaveBeenCalledExactlyOnceWith(true)
  })

  it("does nothing more once the user moved on", async () => {
    const props = renderButton({ onNewInStartFolder: async () => "moved-on" })
    await act(async () => fireEvent.click(newSession()))
    expect(props.onPickerOpenChange).not.toHaveBeenCalled()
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
