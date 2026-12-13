import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AdminConnector, HostAccess, NewConnector, SignInApp } from "../../../../shared/contracts/connections"
import { ConnectionsView } from "../ConnectionsView"
import { CALLBACK_URL, connection, connectionsServer, connector, json, resetConnections, status, type ConnectionsServer } from "./connectionsUi"

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

const ADMIN = "/api/connections/admin"
const GOOGLE_APP: SignInApp = { id: "google", provider: "google", label: "Google", clientId: "client-1", hasSecret: true }

let server: ConnectionsServer

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  toast.success.mockReset()
  toast.error.mockReset()
  server = connectionsServer()
  vi.stubGlobal("open", vi.fn(() => ({ opener: window })))
})

afterEach(resetConnections)

async function openManage() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  render(<ConnectionsView onClose={vi.fn()} />)
  await user.click(await screen.findByRole("tab", { name: "Manage" }))
  await screen.findByText("Sign-in apps")
  return user
}

/** Adds whatever the form asks for, as the server would. */
function acceptNewConnector(overrides: Partial<AdminConnector> = {}) {
  server.on("POST", ADMIN, (body) => {
    const { name, kind, presetId, audience, tools } = body as NewConnector
    const created = connector("new", name, {
      kind, presetId, audience, tools,
      shared: kind === "shared" ? status("disconnected") : null,
      ...overrides,
    })
    server.admin = { ...server.admin, connectors: [...server.admin.connectors, created] }
    return json(created)
  })
}

async function row(name: string) {
  return within(await screen.findByRole("listitem", { name }))
}

describe("the first connection", () => {
  it("is one click away under Manage", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<ConnectionsView onClose={vi.fn()} />)
    await user.click(await screen.findByRole("tab", { name: "Manage" }))

    const first = within(await screen.findByRole("region", { name: "Add your first connection" }))
    await user.click(first.getByRole("button", { name: /^ClickUp/ }))

    expect(await screen.findByRole("dialog", { name: "Add ClickUp" })).toBeInTheDocument()
  })
})

describe("adding a connection", () => {
  beforeEach(() => {
    server.admin.connectors = [connector("slack", "Slack")]
  })

  it("finds a service by name and adds it with what its preset suggests", async () => {
    acceptNewConnector()
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    const dialog = within(await screen.findByRole("dialog"))
    expect(dialog.getByRole("region", { name: "Google" })).toBeInTheDocument()
    expect(dialog.getByRole("button", { name: /^Slack/ })).toHaveTextContent("Added")
    await user.type(dialog.getByRole("searchbox", { name: "Search services" }), "click")
    expect(dialog.queryByRole("region", { name: "Google" })).not.toBeInTheDocument()
    await user.click(dialog.getByRole("button", { name: /^ClickUp/ }))

    expect(dialog.getByLabelText("Name")).toHaveValue("ClickUp")
    expect(dialog.queryByText("Whose account")).not.toBeInTheDocument()
    expect(dialog.queryByText("Who can use it")).not.toBeInTheDocument()
    await user.click(dialog.getByRole("button", { name: "Add connection" }))

    expect(await screen.findByRole("dialog", { name: "ClickUp is added" })).toBeInTheDocument()
    expect(server.sent("POST", ADMIN)).toEqual([
      { presetId: "clickup", name: "ClickUp", kind: "personal", audience: { everyone: true }, tools: { mode: "all" } },
    ])
    expect(await screen.findByRole("listitem", { name: "ClickUp", hidden: true })).toBeInTheDocument()
  })

  it("offers the caller's own account once one is added", async () => {
    acceptNewConnector()
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^ClickUp/ }))
    server.mine = [connection("new", "ClickUp")]
    await user.click(screen.getByRole("button", { name: "Add connection" }))

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
  })

  it("adds the services it includes, for the owner's own account", async () => {
    server.admin.apps = [GOOGLE_APP]
    acceptNewConnector()
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    const dialog = within(await screen.findByRole("dialog"))
    await user.click(dialog.getByRole("button", { name: /^Google Workspace/ }))
    await user.click(dialog.getByRole("radio", { name: /^Read only/ }))
    await user.click(dialog.getByRole("checkbox", { name: "Slides" }))
    await user.click(dialog.getByRole("checkbox", { name: "Drive" }))
    await user.click(dialog.getByRole("button", { name: "Add connection" }))

    await screen.findByRole("dialog", { name: "Google Workspace is added" })
    expect(server.sent("POST", ADMIN)).toEqual([{
      presetId: "google",
      name: "Google Workspace",
      kind: "personal",
      audience: { everyone: true },
      tools: { mode: "read" },
      services: ["gmail", "slides"],
      appId: "google",
    }])
  })

  it("keeps one whose preset suggests a shared login the owner's own", async () => {
    server.admin.apps = [GOOGLE_APP]
    acceptNewConnector()
    server.mine = [connection("new", "Google Analytics")]
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^Google Analytics/ }))
    expect(screen.queryByRole("radio", { name: /^Shared/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Add connection" }))

    const dialog = within(await screen.findByRole("dialog", { name: "Google Analytics is added" }))
    expect(dialog.getByText("Connect your account, and agents can use it.")).toBeInTheDocument()
    expect(dialog.getByRole("button", { name: "Connect Google Analytics" })).toBeInTheDocument()
    expect(server.sent("POST", ADMIN)).toEqual([expect.objectContaining({ kind: "personal", audience: { everyone: true } })])
  })

  it("asks for a key on the owner's own sign-in, never along the way", async () => {
    acceptNewConnector({ auth: { type: "key", header: "Authorization", prefix: "Bearer " } })
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^Keyword Tool/ }))

    expect(screen.queryByLabelText("API key")).not.toBeInTheDocument()
  })

  it("goes on to the one-time setup a provider still needs", async () => {
    acceptNewConnector({ setupProblem: "Google sign-in is not set up yet." })
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^Google Workspace/ }))
    expect(screen.getByText(/Google needs a one-time setup/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Add connection" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Google Workspace is added" }))
    expect(dialog.getByText("One step left. Google sign-in is not set up yet.")).toBeInTheDocument()
    await user.click(dialog.getByRole("button", { name: "Set up Google sign-in" }))

    expect(await screen.findByRole("dialog", { name: "Set up Google sign-in" })).toBeInTheDocument()
  })

  it("takes a custom address, with how people sign in to it", async () => {
    acceptNewConnector({ auth: { type: "key", header: "X-Key", prefix: "" } })
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^Custom address/ }))
    const dialog = within(screen.getByRole("dialog"))
    await user.type(dialog.getByLabelText("Name"), "Inventory")
    await user.type(dialog.getByLabelText("MCP server URL"), "not an address")
    expect(dialog.getByRole("button", { name: "Add connection" })).toBeDisabled()
    await user.clear(dialog.getByLabelText("MCP server URL"))
    await user.type(dialog.getByLabelText("MCP server URL"), "https://inventory.example.com/mcp")
    await user.click(dialog.getByRole("radio", { name: /^API key/ }))
    await user.clear(dialog.getByLabelText("Header"))
    await user.type(dialog.getByLabelText("Header"), "X-Key")
    await user.clear(dialog.getByLabelText("Text before the key"))
    await user.click(dialog.getByRole("button", { name: "Add connection" }))

    await screen.findByRole("dialog", { name: "Inventory is added" })
    expect(server.sent("POST", ADMIN)).toEqual([expect.objectContaining({
      presetId: null,
      name: "Inventory",
      url: "https://inventory.example.com/mcp",
      auth: { type: "key", header: "X-Key", prefix: "" },
    })])
  })

  it("shows why it was refused and keeps the form", async () => {
    server.on("POST", ADMIN, () => json({ error: "There is a connection by that name." }, 409))
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^ClickUp/ }))
    await user.click(screen.getByRole("button", { name: "Add connection" }))

    expect(await screen.findByText("There is a connection by that name.")).toBeInTheDocument()
    expect(screen.getByLabelText("Name")).toHaveValue("ClickUp")
  })
})

describe("the list of connections", () => {
  it("says what agents can do with each, and nothing of people", async () => {
    server.admin.connectors = [
      connector("clickup", "ClickUp", { tools: { mode: "only", tools: ["clickup/a", "clickup/b"] }, people: [{ userId: "owner", state: "connected" }] }),
      connector("docs", "Docs", { tools: { mode: "read" } }),
    ]
    await openManage()

    const clickup = await row("ClickUp")
    expect(clickup.getByText("2 tools")).toBeInTheDocument()
    expect(clickup.queryByText("Personal")).not.toBeInTheDocument()
    expect(clickup.queryByText("Everyone")).not.toBeInTheDocument()
    expect(clickup.queryByRole("button", { name: /connected/ })).not.toBeInTheDocument()
    expect((await row("Docs")).getByText("Read only")).toBeInTheDocument()
    expect(screen.getByText("What agents can use, once you connect it.")).toBeInTheDocument()
    expect(screen.queryByText(/Send your team this link/)).not.toBeInTheDocument()
    expect(screen.getByText("Sign-ins are encrypted on this computer.")).toBeInTheDocument()
  })

  it("turns one off", async () => {
    server.admin.connectors = [connector("clickup", "ClickUp")]
    server.on("PATCH", `${ADMIN}/clickup`, (body) => {
      server.admin = { ...server.admin, connectors: [connector("clickup", "ClickUp", body as Partial<AdminConnector>)] }
      return json(server.admin.connectors[0])
    })
    const user = await openManage()

    await user.click(await screen.findByRole("switch", { name: "ClickUp is on" }))

    await waitFor(() => expect(screen.getByRole("switch", { name: "ClickUp is on" })).not.toBeChecked())
    expect(server.sent("PATCH", `${ADMIN}/clickup`)).toEqual([{ enabled: false }])
  })

  it("edits one, down to the tools agents may use", async () => {
    server.admin.connectors = [connector("clickup", "ClickUp")]
    server.on("GET", "/api/connections/clickup/tools", () => json({
      tools: [
        { service: "clickup", name: "search", title: "Search tasks", description: null, readOnly: true },
        { service: "clickup", name: "delete", title: "Delete a task", description: null, readOnly: false },
      ],
    }))
    server.on("PATCH", `${ADMIN}/clickup`, () => json(connector("clickup", "Tasks")))
    const user = await openManage()

    await user.click(await screen.findByRole("button", { name: "Options for ClickUp" }))
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Edit ClickUp" }))
    expect(dialog.queryByText("Who can use it")).not.toBeInTheDocument()
    await user.clear(dialog.getByLabelText("Name"))
    await user.type(dialog.getByLabelText("Name"), "Tasks")
    await user.click(dialog.getByRole("radio", { name: /^Choose tools/ }))
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled()
    await user.click(await dialog.findByRole("checkbox", { name: /Search tasks/ }))
    expect(dialog.getByText("Makes changes")).toBeInTheDocument()
    await user.click(dialog.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(server.sent("PATCH", `${ADMIN}/clickup`)).toEqual([{
      name: "Tasks",
      description: "About ClickUp",
      audience: { everyone: true },
      tools: { mode: "only", tools: ["clickup/search"] },
    }])
  })

  it("says the tools are not known before anyone connected", async () => {
    server.admin.connectors = [connector("clickup", "ClickUp")]
    server.on("GET", "/api/connections/clickup/tools", () => json({ tools: [] }))
    const user = await openManage()

    await user.click(await screen.findByRole("button", { name: "Options for ClickUp" }))
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }))
    await user.click(await screen.findByRole("radio", { name: /^Choose tools/ }))

    expect(await screen.findByText(/The tools are not known yet/)).toBeInTheDocument()
  })

  it("removes one after naming what that ends", async () => {
    server.admin.connectors = [connector("clickup", "ClickUp"), connector("slack", "Slack")]
    server.on("DELETE", `${ADMIN}/clickup`, () => {
      server.admin = { ...server.admin, connectors: [connector("slack", "Slack")] }
      return new Response(null, { status: 204 })
    })
    const user = await openManage()

    await user.click(await screen.findByRole("button", { name: "Options for ClickUp" }))
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }))
    const dialog = within(await screen.findByRole("alertdialog", { name: "Remove ClickUp?" }))
    expect(dialog.getByText(/Ends your sign-in/)).toBeInTheDocument()
    await user.click(dialog.getByRole("button", { name: "Remove" }))

    await waitFor(() => expect(screen.queryByRole("listitem", { name: "ClickUp" })).not.toBeInTheDocument())
  })

  it("leads from what is missing to the setup", async () => {
    server.admin.connectors = [connector("slack", "Slack", { setupProblem: "Slack sign-in is not set up yet." })]
    const user = await openManage()

    const slack = await row("Slack")
    expect(slack.getByText("Slack sign-in is not set up yet.")).toBeInTheDocument()
    await user.click(slack.getByRole("button", { name: "Set up" }))

    expect(await screen.findByRole("dialog", { name: "Set up Slack sign-in" })).toBeInTheDocument()
  })
})

describe("sign-in apps", () => {
  it("guides through Google's, with everything to copy, and saves it", async () => {
    server.on("PUT", "/api/connections/apps/google", () => {
      server.admin = { ...server.admin, apps: [GOOGLE_APP] }
      return json({ ok: true })
    })
    const user = await openManage()
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()

    await user.click(await screen.findByRole("button", { name: "Set up Google" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Set up Google sign-in" }))
    // A personal Google account can use only an app for everyone.
    expect(dialog.getByText("External")).toBeInTheDocument()
    expect(dialog.queryByText("Internal")).not.toBeInTheDocument()
    await user.click(dialog.getByRole("button", { name: "Copy redirect URL" }))
    expect(write).toHaveBeenLastCalledWith(CALLBACK_URL)
    expect(await dialog.findByRole("button", { name: "redirect URL copied" })).toBeInTheDocument()
    await user.click(dialog.getByRole("button", { name: "Copy command" }))
    expect(write).toHaveBeenLastCalledWith(expect.stringMatching(/^gcloud services enable gmailmcp\.googleapis\.com .*calendar-json\.googleapis\.com$/))
    expect(dialog.getByRole("link", { name: "Turn them on in the console" }))
      .toHaveAttribute("href", expect.stringContaining("gmailmcp.googleapis.com"))
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled()
    await user.type(dialog.getByLabelText("Client ID"), "client-1")
    await user.type(dialog.getByLabelText("Client secret"), "shh")
    await user.click(dialog.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(server.sent("PUT", "/api/connections/apps/google")).toEqual([
      { provider: "google", label: "Google", clientId: "client-1", clientSecret: "shh" },
    ])
    expect(await screen.findByText("Set up", { selector: "span" })).toBeInTheDocument()
  })

  it("keeps the saved secret when none is typed", async () => {
    server.admin.apps = [GOOGLE_APP]
    server.on("PUT", "/api/connections/apps/google", () => json({ ok: true }))
    const user = await openManage()

    await user.click(await screen.findByRole("button", { name: "Edit Google" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Google sign-in" }))
    await user.type(dialog.getByLabelText("Client ID"), "-b")
    await user.click(dialog.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(server.sent("PUT", "/api/connections/apps/google")).toEqual([
      { provider: "google", label: "Google", clientId: "client-1-b" },
    ]))
  })

  it("adds a second Google app for another company", async () => {
    server.admin.apps = [GOOGLE_APP]
    server.on("PUT", "/api/connections/apps/google-2", () => json({ ok: true }))
    const user = await openManage()

    await user.click(await screen.findByRole("button", { name: /Another Google account/ }))
    const dialog = within(await screen.findByRole("dialog", { name: "Set up Google sign-in" }))
    expect(dialog.getByText("External")).toBeInTheDocument()
    await user.type(dialog.getByLabelText("Name"), "Acme")
    await user.type(dialog.getByLabelText("Client ID"), "client-2")
    await user.type(dialog.getByLabelText("Client secret"), "shh")
    await user.click(dialog.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(server.sent("PUT", "/api/connections/apps/google-2")).toEqual([
      { provider: "google", label: "Acme", clientId: "client-2", clientSecret: "shh" },
    ]))
  })

  it("removes one that nothing uses, and says what still does", async () => {
    server.admin.apps = [GOOGLE_APP]
    server.on("DELETE", "/api/connections/apps/google", () => json({ error: "Google signs in with it." }, 409))
    const user = await openManage()

    await user.click(await screen.findByRole("button", { name: "Remove Google" }))
    const dialog = within(await screen.findByRole("alertdialog", { name: "Remove Google sign-in?" }))
    await user.click(dialog.getByRole("button", { name: "Remove" }))
    expect(await dialog.findByText("Google signs in with it.")).toBeInTheDocument()

    server.on("DELETE", "/api/connections/apps/google", () => {
      server.admin = { ...server.admin, apps: [] }
      return json({ ok: true })
    })
    await user.click(dialog.getByRole("button", { name: "Remove" }))

    expect(await screen.findByRole("button", { name: "Set up Google" })).toBeInTheDocument()
  })

  it("opens Slack's form filled in for this server", async () => {
    const user = await openManage()

    await user.click(await screen.findByRole("button", { name: "Set up Slack" }))
    const link = await screen.findByRole("link", { name: "Create the Slack app" })
    const url = new URL(link.getAttribute("href")!)

    expect(url.origin + url.pathname).toBe("https://api.slack.com/apps")
    expect(url.searchParams.get("new_app")).toBe("1")
    const manifest = JSON.parse(url.searchParams.get("manifest_json")!)
    expect(manifest.oauth_config.redirect_urls).toEqual([CALLBACK_URL])
    expect(manifest.oauth_config.scopes.user).toEqual(["search:read.public", "chat:write"])
    expect(manifest.settings).toEqual({ org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false, is_mcp_enabled: true })
  })

  it("says the server needs its public address first", async () => {
    server.admin.callbackUrl = null
    const user = await openManage()

    expect(screen.getByText("COGPIT_PUBLIC_URL")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Set up Slack" }))
    const slack = within(await screen.findByRole("dialog"))
    expect(slack.getByText("COGPIT_PUBLIC_URL")).toBeInTheDocument()
    expect(slack.queryByRole("link", { name: "Create the Slack app" })).not.toBeInTheDocument()
    await user.click(slack.getByRole("button", { name: "Cancel" }))
    await user.click(await screen.findByRole("button", { name: "Set up Google" }))
    const google = within(await screen.findByRole("dialog", { name: "Set up Google sign-in" }))
    expect(google.getByText("COGPIT_PUBLIC_URL")).toBeInTheDocument()
    expect(google.queryByRole("button", { name: "Copy redirect URL" })).not.toBeInTheDocument()
  })
})

describe("Cogpit's sign-in service", () => {
  const SERVICE = "https://auth.cogpit.dev"
  const PATH = "/api/connections/sign-in-service"

  beforeEach(() => {
    server.admin = { ...server.admin, signInService: { url: SERVICE, defaultUrl: SERVICE, providers: ["google", "slack"] } }
  })

  /** The address field, shown once for every provider, and its form. */
  async function serviceField() {
    const field = await screen.findByLabelText("Sign-in service")
    return { field, form: within(field.closest("form")!) }
  }

  it("signs people in to Google and Slack with no app of yours, which you can point elsewhere, or override with your own app", async () => {
    const user = await openManage()

    const google = await row("Google sign-in")
    const slack = await row("Slack sign-in")
    for (const each of [google, slack]) expect(each.getByText("Signs in through the sign-in service")).toBeInTheDocument()
    expect(screen.getAllByLabelText("Sign-in service")).toHaveLength(1)
    expect((await serviceField()).field).toHaveValue(SERVICE)
    expect(screen.queryByRole("button", { name: /^Set up (Google|Slack)$/ })).not.toBeInTheDocument()

    await user.click(slack.getByRole("button", { name: "Use your own Slack app" }))
    expect(await screen.findByRole("dialog", { name: "Set up Slack sign-in" })).toBeInTheDocument()
  })

  it("leaves Slack to an app of yours on an older server, whose service signs in with Google alone", async () => {
    server.admin = { ...server.admin, signInService: { url: SERVICE, defaultUrl: SERVICE } }
    const user = await openManage()

    expect((await row("Google sign-in")).getByText("Signs in through the sign-in service")).toBeInTheDocument()
    expect(screen.getByText(/Slack asks for a one-time setup/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Set up Slack" }))
    expect(await screen.findByRole("dialog", { name: "Set up Slack sign-in" })).toBeInTheDocument()
  })

  it("saves the address of your own deployment, and says what is wrong with one", async () => {
    server.on("PUT", PATH, (body) => {
      const { url } = body as { url: string }
      if (url.endsWith("/path")) return json({ error: "Enter the service's address alone, such as https://auth.example.com" }, 400)
      server.admin = { ...server.admin, signInService: { url, defaultUrl: SERVICE, providers: ["google", "slack"] } }
      return json(server.admin.signInService)
    })
    const user = await openManage()
    const { field, form } = await serviceField()
    expect(form.getByRole("button", { name: "Save" })).toBeDisabled()

    await user.clear(field)
    await user.type(field, "https://auth.example.com/path")
    await user.click(form.getByRole("button", { name: "Save" }))
    expect(await form.findByText("Enter the service's address alone, such as https://auth.example.com")).toBeInTheDocument()

    await user.clear(field)
    await user.type(field, "https://auth.example.com")
    await user.click(form.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Sign-ins go through the new address"))
    expect(server.sent("PUT", PATH).at(-1)).toEqual({ url: "https://auth.example.com" })
    await waitFor(() => expect(screen.getByLabelText("Sign-in service")).toHaveValue("https://auth.example.com"))
  })

  it("says so while COGPIT_SIGNIN_SERVICE_URL names no service", async () => {
    server.admin = { ...server.admin, signInService: { url: null, defaultUrl: null, providers: ["google", "slack"] } }
    await openManage()

    for (const name of ["Google sign-in", "Slack sign-in"]) {
      expect((await row(name)).getByText("Not set up: the sign-in service's address is wrong")).toBeInTheDocument()
    }
    const { field, form } = await serviceField()
    expect(form.getByText(/COGPIT_SIGNIN_SERVICE_URL is not a sign-in service's address/)).toBeInTheDocument()
    expect(field).toHaveValue("")
  })

  it("steps aside once you have a Google app of your own", async () => {
    server.admin.apps = [GOOGLE_APP]
    await openManage()

    const google = await row("Google sign-in")
    expect(google.getByText("Your own app, used instead of the sign-in service")).toBeInTheDocument()
    expect(google.queryByLabelText("Sign-in service")).not.toBeInTheDocument()
  })

  it("adds Google with nothing left to set up", async () => {
    server.admin.connectors = [connector("clickup", "ClickUp")]
    acceptNewConnector()
    const user = await openManage()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^Google Workspace/ }))
    expect(screen.queryByText(/Google needs a one-time setup/)).not.toBeInTheDocument()
  })
})

describe("accounts signed in on this computer", () => {
  const PATH = "/api/connections/host-access"

  const toggle = (title: string) => screen.getByRole("switch", { name: `${title} Agents may use these` })

  it("are turned off and on one by one", async () => {
    server.on("PUT", PATH, (body) => {
      server.admin = { ...server.admin, hostAccess: body as HostAccess }
      return json(body)
    })
    const user = await openManage()

    expect(toggle("Accounts connected in ChatGPT and Claude")).toBeChecked()
    await user.click(toggle("Accounts connected in ChatGPT and Claude"))
    expect(toggle("Accounts connected in ChatGPT and Claude")).not.toBeChecked()
    await user.click(toggle("Tools set up on this computer"))
    await user.click(toggle("Accounts connected in ChatGPT and Claude"))

    await waitFor(() => expect(server.sent("PUT", PATH)).toEqual([
      { accounts: "nobody", servers: "everyone" },
      { accounts: "nobody", servers: "nobody" },
      { accounts: "everyone", servers: "nobody" },
    ]))
    expect(toggle("Accounts connected in ChatGPT and Claude")).toBeChecked()
    expect(toggle("Tools set up on this computer")).not.toBeChecked()
  })

  it("go back when the server refuses", async () => {
    server.on("PUT", PATH, () => json({ error: "Only admins may change this." }, 403))
    const user = await openManage()

    await user.click(toggle("Accounts connected in ChatGPT and Claude"))

    expect(await screen.findByText("Only admins may change this.")).toBeInTheDocument()
    expect(toggle("Accounts connected in ChatGPT and Claude")).toBeChecked()
  })
})
