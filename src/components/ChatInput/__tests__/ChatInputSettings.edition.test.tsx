import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { showSession } from "@/__tests__/sessionContextMock"
import { AppProvider, type AppContextValue } from "@/contexts/AppContext"
import type { ComposerControlsProps } from "@/edition/contract"
import { __installEditionUiForTest, __resetEditionUiForTest } from "@/edition/registry"
import { computeSessionDigest } from "../../../../shared/session/sessionDigest"
import { ChatInputSettings } from "../ChatInputSettings"

vi.mock("@/contexts/SessionContext", async () => (await import("@/__tests__/sessionContextMock")).withSessionHooks({
  useSessionContextOptional: () => null,
}))

const dispatch = vi.fn()

function ComposerControls({ sessionId, agentKind, isNewSession, mobile, onOpenMainView }: ComposerControlsProps) {
  return (
    <button type="button" onClick={() => onOpenMainView("accounts")}>
      {[`session ${sessionId}`, agentKind, isNewSession ? "new" : "running", mobile ? "mobile" : "desktop"].join(", ")}
    </button>
  )
}

function renderSettings(props: { isNewSession?: boolean; mobile?: boolean } = {}) {
  render(
    <AppProvider value={{ dispatch } as unknown as AppContextValue}>
      <ChatInputSettings
        agentKind="codex"
        selectedModel=""
        onModelChange={vi.fn()}
        selectedEffort="high"
        onEffortChange={vi.fn()}
        isNewSession={props.isNewSession ?? false}
        mobile={props.mobile}
      />
    </AppProvider>,
  )
}

afterEach(() => {
  cleanup()
  __resetEditionUiForTest()
  dispatch.mockReset()
})

describe("the edition's composer controls", () => {
  it("are nothing without an edition", () => {
    renderSettings()

    expect(screen.queryByRole("button", { name: /session/ })).not.toBeInTheDocument()
  })

  it("know the open session and its agent", () => {
    __installEditionUiForTest({ ComposerControls })
    showSession({ sessionId: "s1", turns: [], digest: computeSessionDigest([]) })
    renderSettings()

    expect(screen.getByRole("button", { name: "session s1, codex, running, desktop" })).toBeInTheDocument()
  })

  it("know the next session has no id yet, even while another is open", () => {
    __installEditionUiForTest({ ComposerControls })
    showSession({ sessionId: "s1", turns: [], digest: computeSessionDigest([]) })
    renderSettings({ isNewSession: true })

    expect(screen.getByRole("button", { name: "session null, codex, new, desktop" })).toBeInTheDocument()
  })

  it("open one of the edition's main views", async () => {
    __installEditionUiForTest({ ComposerControls })
    renderSettings()

    await userEvent.click(screen.getByRole("button", { name: /^session/ }))

    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "OPEN_EXTENSION_VIEW", id: "accounts" })
  })

  it("sit in the mobile settings sheet, which closes as they open a view", async () => {
    __installEditionUiForTest({ ComposerControls })
    renderSettings({ mobile: true })
    expect(screen.queryByRole("button", { name: /^session/ })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Session controls" }))
    await userEvent.click(await screen.findByRole("button", { name: "session null, codex, running, mobile" }))

    expect(dispatch).toHaveBeenCalledWith({ type: "OPEN_EXTENSION_VIEW", id: "accounts" })
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Session controls" })).not.toBeInTheDocument())
  })
})
