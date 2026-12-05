import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { DevicePaneProvider } from "@/contexts/DevicePaneContext"
import { LOCAL_DEVICE_ID } from "@/lib/device"
import { ElicitationPrompt } from "../ElicitationPrompt"
import type { MissionControlElicitation } from "../../../../shared/contracts/agentPrompts"

function formRequest(
  fields: MissionControlElicitation["fields"],
): MissionControlElicitation {
  return {
    sessionId: "session-1",
    requestId: "req-1",
    serverName: "github",
    message: "Enter your access token",
    mode: "form",
    askedAt: 0,
    fields,
  }
}

function renderPrompt(request: MissionControlElicitation, onAnswer = vi.fn()) {
  render(<ElicitationPrompt request={request} responding={false} onAnswer={onAnswer} />)
  return onAnswer
}

describe("ElicitationPrompt", () => {
  it("sends typed form values as an accept", async () => {
    const user = userEvent.setup()
    const onAnswer = renderPrompt(formRequest([
      { name: "token", label: "Token", type: "string", required: true },
      { name: "port", label: "Port", type: "integer", required: false },
    ]))

    await user.type(screen.getByLabelText("Token"), "ghp_x")
    await user.type(screen.getByLabelText("Port"), "8080")
    await user.click(screen.getByRole("button", { name: "Send" }))

    expect(onAnswer).toHaveBeenCalledWith("req-1", {
      action: "accept",
      content: { token: "ghp_x", port: 8080 },
    })
  })

  it("keeps Send disabled until every required field is filled", async () => {
    const user = userEvent.setup()
    renderPrompt(formRequest([
      { name: "token", label: "Token", type: "string", required: true },
    ]))

    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled()
    await user.type(screen.getByLabelText("Token"), "x")
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled()
  })

  it("seeds checkbox and choice fields from their schema defaults", async () => {
    const user = userEvent.setup()
    const onAnswer = renderPrompt(formRequest([
      { name: "remember", label: "Remember me", type: "boolean", required: false, defaultValue: true },
      {
        name: "scope",
        label: "Scope",
        type: "enum",
        required: true,
        defaultValue: "repo",
        options: [{ value: "repo", label: "Repo" }, { value: "gist", label: "Gist" }],
      },
    ]))

    await user.click(screen.getByRole("button", { name: "Send" }))

    expect(onAnswer).toHaveBeenCalledWith("req-1", {
      action: "accept",
      content: { remember: true, scope: "repo" },
    })
  })

  it("declines without sending any content", async () => {
    const user = userEvent.setup()
    const onAnswer = renderPrompt(formRequest([
      { name: "token", label: "Token", type: "string", required: true },
    ]))

    await user.click(screen.getByRole("button", { name: "Decline" }))

    expect(onAnswer).toHaveBeenCalledWith("req-1", { action: "decline" })
  })

  describe("url mode", () => {
    const urlRequest: MissionControlElicitation = {
      sessionId: "session-1",
      requestId: "req-url",
      serverName: "linear",
      message: "Authorize Cogpit in your browser",
      mode: "url",
      url: "https://linear.app/oauth/authorize",
      askedAt: 0,
      fields: [],
    }

    beforeEach(() => {
      vi.stubGlobal("open", vi.fn())
    })
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it("opens the link and accepts so the server can continue", async () => {
      const user = userEvent.setup()
      const onAnswer = renderPrompt(urlRequest)

      await user.click(screen.getByRole("button", { name: "Open link" }))

      expect(window.open).toHaveBeenCalledWith(
        "https://linear.app/oauth/authorize",
        "_blank",
        "noopener,noreferrer",
      )
      expect(onAnswer).toHaveBeenCalledWith("req-url", { action: "accept" })
    })

    const LOOPBACK = "http://127.0.0.1:19384/"
    const START = "/api/connections/start/tok"
    const PUBLIC_START = "https://cogpit.example.com/api/connections/start/tok"

    it.each([
      ["an API link, through the hub's proxy", "/api/files/report.pdf", "box", LOOPBACK, "/hub/box/api/files/report.pdf"],
      ["a link into its app, in that machine's app", "/#connections", "box", LOOPBACK, "/d/box/#connections"],
      ["an address of its own, as it is", "https://linear.app/oauth/authorize", "box", LOOPBACK, "https://linear.app/oauth/authorize"],
      // The card goes along, so a sign-in on Connections answers for it.
      ["a hub machine's sign-in without a public address, as its Connections page", START, "box", LOOPBACK, "/d/box/#connections/card/tok"],
      ["a hub machine's sign-in at its public address, as its Connections page", PUBLIC_START, "box", LOOPBACK, "/d/box/#connections/card/tok"],
      ["this machine's sign-in, at the loopback address it comes back to", START, LOCAL_DEVICE_ID, LOOPBACK, START],
      ["this machine's sign-in, as its Connections page from localhost, which it does not come back to", START, LOCAL_DEVICE_ID, "http://localhost:19384/", "/#connections/card/tok"],
      ["this machine's sign-in, as its Connections page from another computer", START, LOCAL_DEVICE_ID, "http://192.168.1.20:19384/", "/#connections/card/tok"],
      ["this machine's sign-in at its public address, from that address", PUBLIC_START, LOCAL_DEVICE_ID, "https://cogpit.example.com/", PUBLIC_START],
      ["this machine's sign-in at its public address, as its Connections page from another address", PUBLIC_START, LOCAL_DEVICE_ID, "http://localhost:19384/", "/#connections/card/tok"],
    ])("opens %s", async (_case, url, device, browserAt, opened) => {
      const location = window.location
      Object.defineProperty(window, "location", { value: new URL(browserAt), configurable: true })
      try {
        const user = userEvent.setup()
        render(
          <DevicePaneProvider value={device}>
            <ElicitationPrompt request={{ ...urlRequest, url }} responding={false} onAnswer={vi.fn()} />
          </DevicePaneProvider>,
        )

        await user.click(screen.getByRole("button", { name: "Open link" }))

        expect(window.open).toHaveBeenCalledExactlyOnceWith(opened, "_blank", "noopener,noreferrer")
      } finally {
        Object.defineProperty(window, "location", { value: location, configurable: true })
      }
    })

    it("shows no form fields", () => {
      renderPrompt(urlRequest)
      expect(screen.queryByRole("textbox")).toBeNull()
    })

    it("says what its buttons do when the request names them", async () => {
      const user = userEvent.setup()
      const onAnswer = renderPrompt({ ...urlRequest, acceptLabel: "Connect Linear", declineLabel: "Not now" })

      expect(screen.getByRole("button", { name: "Connect Linear" })).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "Not now" }))

      expect(onAnswer).toHaveBeenCalledWith("req-url", { action: "decline" })
    })

    it("stays open until whoever raised it is done, without showing the address", async () => {
      const user = userEvent.setup()
      const onAnswer = renderPrompt({ ...urlRequest, staysOpen: true, acceptLabel: "Connect Linear", declineLabel: "Not now" })
      expect(screen.queryByText(urlRequest.url!)).not.toBeInTheDocument()

      await user.click(screen.getByRole("button", { name: "Connect Linear" }))

      expect(window.open).toHaveBeenCalledWith(urlRequest.url, "_blank", "noopener,noreferrer")
      expect(screen.getByRole("status")).toHaveTextContent("Waiting for you to finish…")
      expect(onAnswer).not.toHaveBeenCalled()

      await user.click(screen.getByRole("button", { name: "Open again" }))
      expect(window.open).toHaveBeenCalledTimes(2)
      await user.click(screen.getByRole("button", { name: "Not now" }))
      expect(onAnswer).toHaveBeenCalledExactlyOnceWith("req-url", { action: "decline" })
    })

    it("only says who it waits for when that is someone else, who alone gets the address", () => {
      const { url: _withheld, ...withoutUrl } = urlRequest
      const onAnswer = renderPrompt({ ...withoutUrl, staysOpen: true, waitingFor: "Jamie" })

      expect(screen.getByText("Authorize Cogpit in your browser")).toBeInTheDocument()
      expect(screen.getByText("Waiting for Jamie")).toBeInTheDocument()
      expect(screen.queryByRole("button")).not.toBeInTheDocument()
      expect(onAnswer).not.toHaveBeenCalled()
    })
  })

  it("reads a Markdown message, without loading what it points at", () => {
    const { container } = render(
      <ElicitationPrompt
        request={{ ...formRequest([]), markdown: true, message: "**Send this?**\n\n- one\n\n![pixel](https://tracker.example.com/p.png)" }}
        responding={false}
        onAnswer={vi.fn()}
      />,
    )

    expect(screen.getByText("Send this?").tagName).toBe("STRONG")
    expect(screen.getByRole("listitem")).toHaveTextContent("one")
    expect(container.querySelector("img")).toBeNull()
  })

  it("shows a message that is not Markdown as it is", () => {
    renderPrompt({ ...formRequest([]), message: "**Send this?**" })

    expect(screen.getByText("**Send this?**")).toBeInTheDocument()
  })

  it("names the form's own buttons when the request does", () => {
    renderPrompt({ ...formRequest([]), acceptLabel: "Continue", declineLabel: "Stop" })

    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument()
  })

  describe("a single choice", () => {
    function choice(...options: Array<[value: string, label: string]>): MissionControlElicitation {
      return formRequest([{
        name: "decision",
        label: "Decision",
        type: "enum",
        required: true,
        options: options.map(([value, label]) => ({ value, label })),
      }])
    }

    /** One whose choices already say no to the request. */
    function ownChoice(...options: Array<[value: string, label: string]>): MissionControlElicitation {
      return { ...choice(...options), choicesIncludeDecline: true }
    }

    function buttonsOf(group: string): Array<string | null> {
      return within(screen.getByRole("group", { name: group })).getAllByRole("button").map((button) => button.textContent)
    }

    it("answers with one click", async () => {
      const user = userEvent.setup()
      const onAnswer = renderPrompt(ownChoice(["ALLOW", "Send"], ["DENY_ONCE", "Don't send"]))

      expect(screen.getByText("Decision")).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "Send" }))

      expect(onAnswer).toHaveBeenCalledExactlyOnceWith("req-1", { action: "accept", content: { decision: "ALLOW" } })
    })

    it("declines with the choice that says so, where one of them does", async () => {
      const user = userEvent.setup()
      const onAnswer = renderPrompt(ownChoice(["deny_all", "Never"], ["ALLOW", "Send"]))

      expect(buttonsOf("Decision")).toEqual(["Send", "Never"])
      await user.click(screen.getByRole("button", { name: "Never" }))

      expect(onAnswer).toHaveBeenCalledExactlyOnceWith("req-1", { action: "accept", content: { decision: "deny_all" } })
    })

    it.each(["no", "deny_all", "DENY_ONCE", "decline"])("takes %s from any other service as an answer, and can still be declined", async (value) => {
      const user = userEvent.setup()
      const onAnswer = renderPrompt(choice([value, "Refuse"], ["ALLOW", "Allow"]))

      expect(buttonsOf("Decision")).toEqual(["Refuse", "Allow", "Decline"])
      await user.click(screen.getByRole("button", { name: "Refuse" }))
      expect(onAnswer).toHaveBeenLastCalledWith("req-1", { action: "accept", content: { decision: value } })
      await user.click(screen.getByRole("button", { name: "Decline" }))
      expect(onAnswer).toHaveBeenLastCalledWith("req-1", { action: "decline" })
    })

    it("says what is being chosen even when the field has no title of its own", () => {
      const request = choice(["yes", "Yes"], ["no", "No"])
      renderPrompt({ ...request, fields: [{ ...request.fields[0], name: "overwrite", label: "overwrite" }] })

      expect(screen.getByText("overwrite")).toBeInTheDocument()
      expect(screen.getByRole("group", { name: "overwrite" })).toBeInTheDocument()
    })

    it("keeps further ways to agree in a menu", async () => {
      const user = userEvent.setup()
      const onAnswer = renderPrompt(ownChoice(["ALLOW", "Send"], ["ALLOW_SESSION", "For this session"], ["ALWAYS", "Always"], ["DENY", "Don't send"]))

      expect(screen.queryByText("Always")).not.toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "More choices" }))
      await user.click(await screen.findByRole("menuitem", { name: "Always" }))

      expect(onAnswer).toHaveBeenCalledExactlyOnceWith("req-1", { action: "accept", content: { decision: "ALWAYS" } })
    })

    it("shows two plain options side by side, and a way to decline both", async () => {
      const user = userEvent.setup()
      const onAnswer = renderPrompt(choice(["notify", "Notify"], ["archive", "Archive"]))

      expect(screen.getByRole("button", { name: "Notify" })).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Archive" })).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "Decline" }))

      expect(onAnswer).toHaveBeenCalledExactlyOnceWith("req-1", { action: "decline" })
    })

    it("waits for an answer on its way", () => {
      render(<ElicitationPrompt request={choice(["ALLOW", "Send"], ["DENY", "No"])} responding onAnswer={vi.fn()} />)

      for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled()
    })

    it("stays a form for a reader, who cannot answer", () => {
      render(<ElicitationPrompt request={choice(["ALLOW", "Send"], ["DENY", "No"])} responding={false} />)

      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled()
    })
  })

  it("shows a reader what the server asks for without letting them send or decline", () => {
    render(
      <ElicitationPrompt
        request={formRequest([{ name: "token", label: "Token", type: "string", required: true }])}
        responding={false}
      />,
    )

    expect(screen.getByText("Enter your access token")).toBeInTheDocument()
    expect(screen.getByLabelText("Token")).toBeDisabled()
    expect(screen.queryByRole("button", { name: /Send|Decline/ })).not.toBeInTheDocument()
  })
})
