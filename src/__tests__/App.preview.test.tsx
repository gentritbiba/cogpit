import type { ReactNode } from "react"
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DeviceRoot } from "@/components/DeviceRoot"
import { __resetServerHelloForTest } from "@/lib/auth"
import { __resetCapabilitiesForTest } from "@/lib/capabilities"
import { __resetIdentityForTest } from "@/lib/device"
import { clearSessionListCache } from "@/lib/sessionListCache"
import { ALL_CAPABILITIES, type MeResponse } from "../../shared/contracts/identity"
import { textAssistant, toJsonl, userMsg } from "./fixtures"

vi.mock("@/hooks/useParserWorker", async () => {
  const { parseSession } = await import("../../shared/session/parser")
  const { toSessionView } = await import("../../shared/session/sessionDigest")
  const parse = async (text: string) => toSessionView(parseSession(text))
  return {
    useParserWorker: () => ({ parse, parsePage: parse, append: async () => null }),
  }
})

vi.mock("@/components/AppShell/PreviewAppShell", () => ({
  PreviewAppShell: ({ activeComposer }: { activeComposer: ReactNode }) => <main>{activeComposer}</main>,
}))

vi.mock("@/components/ChatInput", () => ({ ChatInput: () => <textarea aria-label="Message" /> }))

const SESSION = "55555555-5555-4555-8555-555555555555"
const ME: MeResponse = { authenticated: true, edition: "personal", user: null, capabilities: ALL_CAPABILITIES }
const TRANSCRIPT = toJsonl([
  userMsg("Tidy the CSS", { sessionId: SESSION }),
  textAssistant("Tidied.", { sessionId: SESSION }),
] as unknown as Array<Record<string, unknown>>)

class SilentEventSource {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onopen: ((event: Event) => void) | null = null
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

async function route(input: RequestInfo | URL): Promise<Response> {
  switch (new URL(String(input), "http://cogpit.test").pathname) {
    case "/api/hello": return json({ edition: "personal", signIn: "password", setupRequired: false })
    case "/api/me": return json(ME)
    case "/api/config": return json({ claudeDir: "/home/amy/.claude", mode: "claude" })
    case `/api/find-session/${SESSION}`: return json({ dirName: "-work-app", fileName: `${SESSION}.jsonl` })
    case `/api/sessions/-work-app/${SESSION}.jsonl`:
      return json({ headerLines: TRANSCRIPT.split("\n"), tailLines: [], totalSize: TRANSCRIPT.length, byteOffset: 0, hasMore: false })
    case "/api/agent-prompts":
      return json({
        elicitationsBySession: {
          [SESSION]: [{ sessionId: SESSION, requestId: "r1", serverName: "github", message: "Which branch?", mode: "form", askedAt: 1, fields: [] }],
        },
        dialogsBySession: {},
      })
    case "/api/active-sessions":
    case "/api/running-processes":
    case "/api/projects": return json([])
    default: return json({ error: "Not found" }, 404)
  }
}

describe("a session preview", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", `/preview/${SESSION}`)
    localStorage.clear()
    clearSessionListCache()
    vi.stubGlobal("fetch", vi.fn(route))
    vi.stubGlobal("EventSource", SilentEventSource)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    __resetServerHelloForTest()
    __resetCapabilitiesForTest()
    __resetIdentityForTest()
    window.history.replaceState(null, "", "/")
  })

  it("shows what its session waits on above the composer, with the controls to answer", async () => {
    render(<DeviceRoot />)

    expect(await screen.findByText("Which branch?", {}, { timeout: 5_000 })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled()
    expect(screen.getByRole("textbox", { name: "Message" })).toBeInTheDocument()
  })
})
