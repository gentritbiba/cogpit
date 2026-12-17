import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ authFetch: vi.fn() }))
vi.mock("@/lib/auth", () => ({ authFetch: mocks.authFetch }))

import { DevicePaneProvider } from "@/contexts/DevicePaneContext"
import { ConfigDialog } from "@/components/ConfigDialog"
import { PASSWORD_MIN_LENGTH } from "../../../../shared/contracts/password"
import { MISSING_CODEX, agentCheck } from "@/components/AgentCheck/__tests__/fixtures"

const SAVED_CONFIG = {
  claudeDir: "/Users/me/.claude",
  agentExecutable: { source: "auto" } as Record<string, unknown>,
  networkAccess: false,
  networkPassword: null,
  terminalApp: "",
  editorApp: "cursor",
  useBuiltInEditor: false,
  codeMode: false,
}

const ACCOUNTS_REPORT = {
  status: "ok",
  tool: "claude-swap",
  version: "0.26.0",
  activeSlot: 2,
  accounts: [
    { slot: 1, alias: "work", email: "work@example.com", organization: null, active: false, disabled: false, usageStatus: "ok", usage: null },
    { slot: 2, alias: null, email: "me@example.com", organization: null, active: true, disabled: false, usageStatus: "ok", usage: null },
  ],
}

function mockConfig(
  overrides: Partial<typeof SAVED_CONFIG> = {},
  accounts: unknown = { status: "missing" },
  agentChecks: unknown[] = [],
) {
  mocks.authFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/agent-accounts/claude") return Promise.resolve({ ok: true, json: async () => accounts })
    if (url === "/api/config" && init?.method === "POST") {
      return Promise.resolve({ ok: true, json: async () => ({ success: true, claudeDir: SAVED_CONFIG.claudeDir }) })
    }
    if (url === "/api/config") {
      return Promise.resolve({ ok: true, json: async () => ({ ...SAVED_CONFIG, ...overrides }) })
    }
    if (url === "/api/shares") return Promise.resolve({ ok: true, json: async () => [] })
    if (url === "/api/agent-check") {
      return Promise.resolve({ ok: true, json: async () => ({ agents: agentChecks, checkedAt: "2026-11-04T00:00:00.000Z" }) })
    }
    if (url === "/api/agent-executable/claude") {
      return Promise.resolve({ ok: true, json: async () => EXECUTABLE_REPORT })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
}

const EXECUTABLE_REPORT = {
  choice: { source: "auto" },
  candidates: [
    { source: "path", path: "/Users/me/.local/bin/claude", version: "2.1.258" },
    { source: "bundled", path: "/Users/me/app/node_modules/sdk/claude", version: "2.1.245" },
  ],
  active: { source: "path", path: "/Users/me/.local/bin/claude", version: "2.1.258" },
}

function renderDialog(deviceId = "local") {
  const onSaved = vi.fn()
  render(
    <DevicePaneProvider value={deviceId}>
      <ConfigDialog
        open
        theme={{ theme: "dark", activeTheme: "dark", setTheme: vi.fn(), setPreview: vi.fn() }}
        currentPath={SAVED_CONFIG.claudeDir}
        onClose={vi.fn()}
        onSaved={onSaved}
      />
    </DevicePaneProvider>,
  )
  return { onSaved }
}

function editorInput() {
  return screen.getByLabelText("Editor application")
}

describe("ConfigDialog editor routing", () => {
  beforeEach(() => {
    mocks.authFetch.mockReset()
  })

  it("leaves the editor field editable while files open externally", async () => {
    mockConfig()
    renderDialog()

    await waitFor(() => expect(editorInput()).toHaveValue("cursor"))
    expect(editorInput()).toBeEnabled()
    expect(screen.getByText(/Leave blank to use \$VISUAL/)).toBeInTheDocument()
  })

  it("disables the editor field as soon as files are routed into Cogpit", async () => {
    const user = userEvent.setup()
    mockConfig()
    const { onSaved } = renderDialog()

    await waitFor(() => expect(editorInput()).toHaveValue("cursor"))
    await user.click(screen.getByRole("switch", { name: /Open files in Cogpit/ }))

    expect(editorInput()).toBeDisabled()
    expect(screen.getByText("Not used while files open in Cogpit.")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(SAVED_CONFIG.claudeDir))
    const save = mocks.authFetch.mock.calls.find((call) => call[0] === "/api/config" && call[1]?.method === "POST")
    expect(JSON.parse(save?.[1]?.body as string)).toMatchObject({
      editorApp: "cursor",
      useBuiltInEditor: true,
    })
  })

  it("restores the persisted preference when reopened", async () => {
    mockConfig({ useBuiltInEditor: true })
    renderDialog()

    await waitFor(() => expect(editorInput()).toBeDisabled())
    expect(screen.getByRole("switch", { name: /Open files in Cogpit/ })).toBeChecked()
    // Nothing changed yet, so there is nothing to save.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })
})

describe("ConfigDialog Code Mode", () => {
  beforeEach(() => {
    mocks.authFetch.mockReset()
  })

  it("saves starting new sessions in Code Mode, and shows it saved", async () => {
    const user = userEvent.setup()
    mockConfig()
    const { onSaved } = renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))

    const checkbox = await screen.findByRole("switch", { name: /Run Claude Code sessions in Code Mode/ })
    await waitFor(() => expect(editorInput()).toHaveValue("cursor"))
    expect(checkbox).not.toBeChecked()
    await user.click(checkbox)
    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(SAVED_CONFIG.claudeDir))
    const save = mocks.authFetch.mock.calls.find((call) => call[0] === "/api/config" && call[1]?.method === "POST")
    expect(JSON.parse(save?.[1]?.body as string)).toMatchObject({ codeMode: true })
  })

  it("lets a failed save be retried without reopening Settings", async () => {
    const user = userEvent.setup()
    mockConfig()
    const respond = mocks.authFetch.getMockImplementation()!
    let attempts = 0
    mocks.authFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/config" && init?.method === "POST" && attempts++ === 0) return Promise.reject(new Error("offline"))
      return respond(url, init)
    })
    const { onSaved } = renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))
    await user.click(await screen.findByRole("switch", { name: /Run Claude Code sessions in Code Mode/ }))
    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(await screen.findByText(/Could not save/)).toBeInTheDocument()
    expect(onSaved).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(SAVED_CONFIG.claudeDir))
  })

  it("restores the saved choice when reopened", async () => {
    mockConfig({ codeMode: true })
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))

    await waitFor(() => expect(screen.getByRole("switch", { name: /Run Claude Code sessions in Code Mode/ })).toBeChecked())
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })
})

describe("ConfigDialog network password", () => {
  beforeEach(() => {
    mocks.authFetch.mockReset()
  })

  it("holds the network password to the server's password rule", async () => {
    const user = userEvent.setup()
    mockConfig()
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Sharing" }))

    await user.click(screen.getByRole("switch", { name: "Network Access" }))
    const password = screen.getByLabelText("Password")
    await user.type(password, "a".repeat(PASSWORD_MIN_LENGTH - 1))
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

    await user.type(password, "a")
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
  })
})

describe("ConfigDialog executable picker", () => {
  beforeEach(() => {
    mocks.authFetch.mockReset()
  })

  async function expandPicker(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", { name: /Claude Code executable/ }))
  }

  it("starts collapsed, summarising the choice and the running version", async () => {
    mockConfig()
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))

    const trigger = await screen.findByRole("button", { name: /Claude Code executable/ })
    await waitFor(() => expect(trigger).toHaveTextContent("Automatic · v2.1.258"))
    expect(screen.queryByRole("radio", { name: "Automatic" })).not.toBeInTheDocument()
  })

  it("lists each detected binary with its version and what is running now", async () => {
    const user = userEvent.setup()
    mockConfig()
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))
    await expandPicker(user)

    await waitFor(() => expect(screen.getByText(/Now running: v2\.1\.258/)).toBeInTheDocument())
    expect(screen.getByRole("radio", { name: "Automatic" })).toBeChecked()
    expect(screen.getByText("v2.1.245 · /Users/me/app/node_modules/sdk/claude")).toBeInTheDocument()
    // Nothing behind the npm option on this machine, so it cannot be picked.
    expect(screen.getByRole("radio", { name: "Global npm install" })).toBeDisabled()
    expect(screen.getByText("Not found on this machine.")).toBeInTheDocument()
  })

  it("saves the picked source", async () => {
    const user = userEvent.setup()
    mockConfig()
    const { onSaved } = renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))
    await expandPicker(user)

    await waitFor(() => expect(screen.getByRole("radio", { name: "Automatic" })).toBeChecked())
    await user.click(screen.getByRole("radio", { name: "Bundled with Cogpit" }))
    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    const save = mocks.authFetch.mock.calls.find((call) => call[0] === "/api/config" && call[1]?.method === "POST")
    expect(JSON.parse(save?.[1]?.body as string)).toMatchObject({
      agentExecutable: { source: "bundled" },
    })
  })

  it("will not save a custom source without a path", async () => {
    const user = userEvent.setup()
    mockConfig()
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))
    await expandPicker(user)

    await waitFor(() => expect(screen.getByRole("radio", { name: "Automatic" })).toBeChecked())
    await user.click(screen.getByRole("radio", { name: "Custom path" }))
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

    await user.type(screen.getByLabelText("Claude Code executable path"), "/opt/claude")
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
  })

  it("keeps a saved npm choice selectable even when the shim has gone", async () => {
    const user = userEvent.setup()
    mockConfig({ agentExecutable: { source: "npm" } })
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))
    await expandPicker(user)

    await waitFor(() => expect(screen.getByRole("radio", { name: "Global npm install" })).toBeChecked())
    expect(screen.getByRole("radio", { name: "Global npm install" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })
})

describe("ConfigDialog account switcher", () => {
  beforeEach(() => {
    mocks.authFetch.mockReset()
  })

  it("shows no accounts section when the switcher is not installed", async () => {
    mockConfig()
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))

    await screen.findByRole("button", { name: /Claude Code executable/ })
    await waitFor(() => expect(mocks.authFetch).toHaveBeenCalledWith("/api/agent-accounts/claude"))
    expect(screen.queryByRole("button", { name: /Claude Code accounts/ })).not.toBeInTheDocument()
  })

  it("shows the managed accounts when the switcher is installed", async () => {
    mockConfig({}, ACCOUNTS_REPORT)
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))

    const trigger = await screen.findByRole("button", { name: /Claude Code accounts/ })
    expect(trigger).toHaveTextContent("me@example.com · 2 accounts")
  })
})

describe("ConfigDialog agents section", () => {
  beforeEach(() => {
    mocks.authFetch.mockReset()
  })

  it("summarises how many agents are ready and lists each one with its next step", async () => {
    mockConfig({}, { status: "missing" }, [agentCheck(), MISSING_CODEX])
    const user = userEvent.setup()
    renderDialog()
    await userEvent.click(screen.getByRole("tab", { name: "Agents" }))

    const trigger = await screen.findByRole("button", { name: /Agents.*1 of 2 ready/ })
    await user.click(trigger)

    expect(screen.getByText("Ready")).toBeInTheDocument()
    expect(screen.getByText("npm install -g @openai/codex")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument()
  })
})

it("keeps pending changes across tabs and exposes appearance and shortcut controls", async () => {
  const user = userEvent.setup()
  mockConfig()
  renderDialog()
  await waitFor(() => expect(editorInput()).toHaveValue("cursor"))
  await user.type(screen.getByLabelText("Terminal application"), "Ghostty")
  await user.click(screen.getByRole("tab", { name: "Appearance" }))
  expect(screen.getByRole("button", { name: "Default Dark" })).toHaveAttribute("aria-pressed", "true")
  expect(screen.getByText("Unsaved changes")).toBeVisible()
  await user.click(screen.getByRole("tab", { name: "Shortcuts" }))
  expect(screen.getByLabelText("Search keyboard shortcuts")).toBeVisible()
  await user.click(screen.getByRole("tab", { name: "General" }))
  expect(screen.getByLabelText("Terminal application")).toHaveValue("Ghostty")
})

it("hides local sharing controls when configuring a remote machine", async () => {
  mockConfig({ networkAccess: true })
  renderDialog("remote")
  await waitFor(() => expect(editorInput()).toHaveValue("cursor"))
  expect(screen.queryByRole("tab", { name: "Sharing" })).not.toBeInTheDocument()
  expect(screen.queryByLabelText("Network Access")).not.toBeInTheDocument()
})

it("points back to Sharing when a missing password blocks saving on another tab", async () => {
  const user = userEvent.setup()
  mockConfig()
  renderDialog()
  await waitFor(() => expect(editorInput()).toHaveValue("cursor"))
  await user.click(screen.getByRole("tab", { name: "Sharing" }))
  await user.click(screen.getByRole("switch", { name: "Network Access" }))
  await user.click(screen.getByRole("tab", { name: "General" }))
  expect(screen.getByText("Check the password in Sharing")).toBeVisible()
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
})
