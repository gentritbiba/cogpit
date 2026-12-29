import { act, fireEvent, render, screen } from "@testing-library/react"
import { createRef } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  waitingDelivery: null as { cancel: () => void } | null,
  source: null as { dirName: string; fileName: string; rawText: string } | null,
}))

vi.mock("@/contexts/SessionContext", async () => (await import("@/__tests__/sessionContextMock")).withSessionHooks({
  useSessionContext: () => ({
    sessionSource: mocks.source,
    isLive: false,
    actions: { handleEditConfig: vi.fn(), handleOpenQuoteSource: vi.fn(async () => true) },
    pendingInteraction: null,
    permissionRequests: [],
    permissionResponding: new Set(),
    respondPermission: vi.fn(),
    respondAllPermissions: vi.fn(),
    slashSuggestions: [],
    slashSuggestionsLoading: false,
    turnError: null,
    promptSuggestion: null,
  }),
  useSessionChatContext: () => ({
    chat: { status: "idle", error: null, waitingDelivery: mocks.waitingDelivery, isConnected: false, sendMessage: mocks.sendMessage, interrupt: vi.fn() },
  }),
}))
vi.mock("@/hooks/useCapability", () => ({ useCapability: () => true }))
vi.mock("@/hooks/useProjectFileSuggestions", () => ({ useProjectFileSuggestions: () => ({ files: [], loading: false }) }))
vi.mock("@/components/SlashSuggestions", () => ({ SlashSuggestions: () => null }))
vi.mock("@/components/FileSuggestions", () => ({ FileSuggestions: () => null }))
vi.mock("@/plugins/RuntimePluginActions", () => ({ RuntimePluginActions: () => null, useComposerPlugins: () => null }))

import { ChatInput, type ChatInputHandle } from "../index"
import { resetUnsentRecoveriesForTest } from "../unsentRecovery"
import { projectDirNameFor } from "@/lib/agents"
import { instanceDirName } from "../../../../shared/session/instances"
import { renderComposerMessage, type ComposerContextItem } from "../../../../shared/session/composerContext"
import { showSession, shownSession } from "@/__tests__/sessionContextMock"

const excerpt: ComposerContextItem = { id: "ctx-excerpt01", kind: "file", path: "src/app.ts", startLine: 4, endLine: 6, text: "const x = 1", comment: "Why?" }
const capture: ComposerContextItem = { id: "ctx-capture01", kind: "browser", note: "Overlap", url: "https://example.test", title: "Home", viewport: { width: 800, height: 600 }, region: { x: 0, y: 0, width: 100, height: 50 }, capturedAt: "2026-10-29T12:00:00.000Z", browser: "default", image: 1 }

function mount(props: Parameters<typeof ChatInput>[0] = {}) {
  const ref = createRef<ChatInputHandle>()
  const view = render(<ChatInput ref={ref} {...props} />)
  return { ref, ...view }
}

beforeEach(() => {
  localStorage.clear(); resetUnsentRecoveriesForTest(); mocks.source = null; mocks.waitingDelivery = null
  mocks.sendMessage.mockReset().mockResolvedValue(true)
  showSession({ sessionId: crypto.randomUUID() })
})

describe("ChatInput waiting for a connection", () => {
  it("says the message will send later and offers to cancel it", () => {
    const cancel = vi.fn()
    mocks.waitingDelivery = { cancel }
    mount()
    expect(screen.getByRole("status")).toHaveTextContent("Your message will send when the connection is back")
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe("ChatInput context", () => {
  it("shows added context as chips and sends the readable message with the capture's image", async () => {
    const { ref } = mount()
    act(() => {
      expect(ref.current!.addContext(excerpt)).toBeNull()
      expect(ref.current!.addContext(capture, [{ id: "img-1", mediaType: "image/jpeg", data: "aGk=" }])).toBeNull()
      expect(ref.current!.addContext(excerpt)).toBeNull()
    })
    expect(screen.getAllByRole("listitem")).toHaveLength(2)
    expect(screen.getByRole("button", { name: /File excerpt: app\.ts:4-6/ })).toBeInTheDocument()
    fireEvent.change(screen.getByRole("combobox", { name: "Message" }), { target: { value: "Fix both" } })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send message" })) })
    expect(mocks.sendMessage).toHaveBeenCalledWith(renderComposerMessage({ text: "Fix both", context: [excerpt, capture] }), [{ data: "aGk=", mediaType: "image/jpeg" }])
    expect(screen.queryAllByRole("listitem")).toHaveLength(0)
    expect(ref.current!.getDraft()).toEqual({ v: 1, text: "", context: [], attachments: [] })
  })

  it("sends context without typed text, and removes a chip from the keyboard with the image it brought", async () => {
    const { ref } = mount()
    act(() => { ref.current!.addContext(capture, [{ id: "img-1", mediaType: "image/jpeg", data: "aGk=" }]) })
    expect(ref.current!.getDraft().attachments).toEqual([{ id: "img-1", mediaType: "image/jpeg", data: "aGk=", contextId: "ctx-capture01" }])
    fireEvent.keyDown(screen.getByRole("button", { name: /Browser annotation: Browser · Home/ }), { key: "Delete" })
    expect(ref.current!.getDraft()).toMatchObject({ context: [], attachments: [] })
    act(() => { ref.current!.addContext(excerpt) })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send message" })) })
    expect(mocks.sendMessage).toHaveBeenCalledWith(renderComposerMessage({ text: "", context: [excerpt] }), undefined)
  })

  it("puts a refused message's context back, and keeps a draft across setDraft/getDraft", async () => {
    mocks.sendMessage.mockResolvedValue(false)
    const { ref } = mount()
    act(() => { ref.current!.addContext(excerpt) })
    fireEvent.change(screen.getByRole("combobox", { name: "Message" }), { target: { value: "Please" } })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send message" })) })
    expect(ref.current!.getDraft()).toMatchObject({ text: "Please", context: [excerpt] })
    const draft = { v: 1 as const, text: "Restored", context: [capture], attachments: [{ id: "img-9", mediaType: "image/png", data: "eA==", contextId: capture.id }] }
    act(() => ref.current!.setDraft(draft))
    expect(ref.current!.getDraft()).toEqual(draft)
    expect(screen.getByRole("combobox", { name: "Message" })).toHaveValue("Restored")
  })

  it("refuses context past its bounds, and an image capture where the model takes no images", () => {
    const { ref, rerender } = mount()
    let refusal: string | null = null
    act(() => { refusal = ref.current!.addContext({ id: "ctx-huge0001", kind: "terminal", text: "x".repeat(20_001) }) })
    expect(refusal).toMatch(/longer than/)
    expect(screen.getByRole("alert")).toHaveTextContent(/longer than/)
    rerender(<ChatInput ref={ref} allowImages={false} />)
    act(() => { refusal = ref.current!.addContext(capture, [{ id: "img-1", mediaType: "image/jpeg", data: "aGk=" }]) })
    expect(refusal).toMatch(/does not accept images/)
    expect(ref.current!.getDraft().context).toEqual([])
  })

  it("pastes a copied message with context back as the same chips", () => {
    const { ref } = mount()
    const message = screen.getByRole("combobox", { name: "Message" })
    fireEvent.paste(message, { clipboardData: { getData: () => renderComposerMessage({ text: "again", context: [excerpt] }), items: [] } })
    expect(ref.current!.getDraft()).toMatchObject({ text: "again", context: [excerpt] })
  })
})


it("has no saved-draft UI, persistence, stash shortcut or sent recall without a plugin", async () => {
  const read = vi.spyOn(localStorage, "getItem")
  const write = vi.spyOn(localStorage, "setItem")
  const view = mount()
  expect(screen.queryByText(/Saved drafts|Saved prompts|Stash/)).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "draft" } })
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "s", ctrlKey: true, shiftKey: true })
  expect(view.ref.current!.getDraft().text).toBe("draft")
  await act(async () => { fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" }) })
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowUp" })
  expect(view.ref.current!.getDraft().text).toBe("")
  expect(read.mock.calls.filter(([key]) => key.includes("composer-v1"))).toHaveLength(0)
  expect(write.mock.calls.filter(([key]) => key.includes("composer-v1"))).toHaveLength(0)
  read.mockRestore(); write.mockRestore()
})

it.each(["text", "context", "capture", "switch"])("keeps an immutable failed capture separate from newer %s", async (newer) => {
  let refuse!: (sent: boolean) => void
  mocks.sendMessage.mockReturnValueOnce(new Promise<boolean>((resolve) => { refuse = resolve }))
  const view = mount({ projectCwd: "/repo" })
  const firstSession = shownSession()!
  act(() => { view.ref.current!.setDraft({ v: 1, text: "first capture", context: [capture], attachments: [{ id: "capture-a", mediaType: "image/png", data: "eA==", contextId: capture.id }] }) })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send message" })) })
  if (newer === "text" || newer === "switch") fireEvent.change(screen.getByRole("combobox"), { target: { value: "newer typing" } })
  if (newer === "context") act(() => { view.ref.current!.addContext(excerpt) })
  if (newer === "capture") act(() => { view.ref.current!.addContext({ ...capture, id: "ctx-capture02" }, [{ id: "capture-b", mediaType: "image/png", data: "eQ==" }]) })
  const current = view.ref.current!.getDraft()
  if (newer === "switch") { showSession({ sessionId: "elsewhere" }); view.rerender(<ChatInput ref={view.ref} projectCwd="/repo" allowImages={false} />) }
  await act(async () => { refuse(false) })
  if (newer === "switch") {
    expect(view.ref.current!.getDraft().text).toBe("")
    showSession(firstSession); view.rerender(<ChatInput ref={view.ref} projectCwd="/repo" />)
  }
  expect(view.ref.current!.getDraft()).toEqual(current)
  expect(screen.getByRole("button", { name: "Restore unsent message" })).toBeDisabled()
  act(() => view.ref.current!.setDraft({ v: 1, text: "", context: [], attachments: [] }))
  fireEvent.click(screen.getByRole("button", { name: "Restore unsent message" }))
  expect(view.ref.current!.getDraft()).toMatchObject({ text: "first capture", context: [capture], attachments: [{ data: "eA==" }] })
})

it("retains oversized restored context for correction and blocks its send", async () => {
  const view = mount()
  const invalid = { v: 1 as const, text: "keep this original", context: [{ id: "ctx-metadata1", kind: "terminal" as const, text: "snapshot", label: "x".repeat(200_000) }], attachments: [] }
  act(() => view.ref.current!.setDraft(invalid))
  await act(async () => { fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" }) })
  expect(mocks.sendMessage).not.toHaveBeenCalled()
  expect(view.ref.current!.getDraft()).toEqual(invalid)
  expect(screen.getAllByRole("alert").some((alert) => /longer|could not be saved/.test(alert.textContent!))).toBe(true)
})

describe("a draft before its session starts", () => {
  const codex = projectDirNameFor("codex", "/repo")
  const message = () => screen.getByRole("combobox", { name: "Message" })

  it("stays with the folder as its provider is switched", () => {
    showSession(null)
    const view = mount({ projectCwd: "/repo", composerIdentity: "-repo", agentKind: "claude" })
    fireEvent.change(message(), { target: { value: "plan the week" } })

    view.rerender(<ChatInput ref={view.ref} projectCwd="/repo" composerIdentity={codex} agentKind="codex" />)
    expect(message()).toHaveValue("plan the week")
  })

  it("belongs to that folder alone, under whichever account", () => {
    showSession(null)
    const view = mount({ projectCwd: "/repo", composerIdentity: "-repo", agentKind: "claude" })
    fireEvent.change(message(), { target: { value: "plan the week" } })

    view.rerender(<ChatInput ref={view.ref} projectCwd="/repo" composerIdentity={instanceDirName("work", "-repo")} agentKind="claude" />)
    expect(message()).toHaveValue("plan the week")

    view.rerender(<ChatInput ref={view.ref} projectCwd="/elsewhere" composerIdentity="-elsewhere" agentKind="claude" />)
    expect(message()).toHaveValue("")
  })

  it("is not an open session's, which keeps its own", () => {
    showSession(null)
    const view = mount({ projectCwd: "/repo", composerIdentity: "-repo", agentKind: "claude" })
    fireEvent.change(message(), { target: { value: "plan the week" } })

    showSession({ sessionId: "opened" })
    view.rerender(<ChatInput ref={view.ref} projectCwd="/repo" composerIdentity="-repo" agentKind="claude" />)
    expect(message()).toHaveValue("")
  })
})
