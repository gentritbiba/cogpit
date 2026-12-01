import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

import { toast } from "sonner"
import { installStubListFilter } from "@/__tests__/listFilter"
import { PendingHumanInputProvider } from "@/contexts/PendingHumanInputContext"
import { __resetEditionUiForTest } from "@/edition/registry"
import { SessionElicitations } from "../SessionElicitations"
import type { MissionControlElicitation } from "../../../../shared/contracts/agentPrompts"

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()

function request(requestId: string, askedAt: number, overrides: Partial<MissionControlElicitation> = {}): MissionControlElicitation {
  return { sessionId: "s1", requestId, serverName: "clickup", message: `Request ${requestId}`, mode: "form", askedAt, fields: [], ...overrides }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function listing(listed: readonly MissionControlElicitation[]): Response {
  const bySession: Record<string, MissionControlElicitation[]> = {}
  for (const prompt of listed) (bySession[prompt.sessionId] ??= []).push(prompt)
  return json({ elicitationsBySession: bySession, dialogsBySession: {} })
}

/** What the server lists, with and without the session list's filter; one session's read ignores the filter. */
let prompts: { filtered: MissionControlElicitation[]; all: MissionControlElicitation[] }
let answer: () => Response

beforeEach(() => {
  prompts = { filtered: [], all: [] }
  answer = () => json({ ok: true })
  fetchMock.mockReset()
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input), "http://cogpit.test")
    if (url.pathname === "/api/elicitation-answer") return answer()
    if (url.pathname !== "/api/agent-prompts") return json({ bySession: {} })
    const sessionId = url.searchParams.get("sessionId")
    if (sessionId) return listing(prompts.all.filter((prompt) => prompt.sessionId === sessionId))
    return listing(url.searchParams.has("filter") ? prompts.filtered : prompts.all)
  })
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  __resetEditionUiForTest()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function renderPrompts(canAnswer = true) {
  return render(
    <PendingHumanInputProvider>
      <SessionElicitations sessionId="s1" canAnswer={canAnswer} />
    </PendingHumanInputProvider>,
  )
}

function answersSent(): unknown[] {
  return fetchMock.mock.calls
    .filter(([input]) => String(input) === "/api/elicitation-answer")
    .map(([, init]) => JSON.parse(String(init?.body)))
}

describe("what the open session waits on", () => {
  it("shows its own requests, longest waiting first", async () => {
    prompts.all = [request("late", 20), request("early", 10), request("other", 1, { sessionId: "s2" })]
    renderPrompts()

    const cards = await screen.findAllByRole("alert")
    expect(cards.map((card) => within(card).getByText(/^Request /).textContent)).toEqual(["Request early", "Request late"])
  })

  it("answers in place", async () => {
    prompts.all = [request("r1", 1)]
    answer = () => {
      prompts.all = []
      return json({ ok: true })
    }
    renderPrompts()

    await userEvent.click(await screen.findByRole("button", { name: "Send" }))

    await waitFor(() => expect(screen.queryByText("Request r1")).not.toBeInTheDocument())
    expect(answersSent()).toEqual([{ sessionId: "s1", requestId: "r1", action: "accept", content: {} }])
  })

  it("says why the server refused an answer, and keeps the request", async () => {
    prompts.all = [request("r1", 1)]
    answer = () => json({ error: "Only Jamie can answer this." }, 403)
    renderPrompts()

    await userEvent.click(await screen.findByRole("button", { name: "Send" }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only Jamie can answer this."))
    expect(screen.getByText("Request r1")).toBeInTheDocument()
  })

  it("shows a reader what it waits for without the controls", async () => {
    prompts.all = [request("r1", 1)]
    renderPrompts(false)

    expect(await screen.findByText("Request r1")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("shows one that waits for someone else without the controls", async () => {
    prompts.all = [request("r1", 1, { waitingFor: "Jamie" })]
    renderPrompts()

    expect(await screen.findByText("Waiting for Jamie")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("renders nothing where no one polls for prompts", () => {
    const { container } = render(<SessionElicitations sessionId="s1" canAnswer />)

    expect(container).toBeEmptyDOMElement()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("is never hidden by the session list's filter", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    installStubListFilter("mine")
    prompts.all = [request("r1", 1)]
    renderPrompts()

    expect(await screen.findByText("Request r1")).toBeInTheDocument()

    prompts.all = [request("r1", 1), request("r2", 2)]
    await act(() => vi.advanceTimersByTimeAsync(3_000))
    expect(screen.getByText("Request r2")).toBeInTheDocument()

    answer = () => {
      prompts.all = [request("r2", 2)]
      return json({ ok: true })
    }
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    await user.click(screen.getAllByRole("button", { name: "Send" })[0])
    await waitFor(() => expect(screen.queryByText("Request r1")).not.toBeInTheDocument())

    const own = fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.startsWith("/api/agent-prompts") && !url.includes("filter="))
    expect(new Set(own)).toEqual(new Set(["/api/agent-prompts?sessionId=s1"]))
  })

  describe("with a filter, when reads overtake each other", () => {
    /** The open session's reads, each answered when the test says so. */
    let reads: Array<(listed: readonly MissionControlElicitation[]) => void>

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      installStubListFilter("mine")
      reads = []
      const respond = fetchMock.getMockImplementation()!
      fetchMock.mockImplementation((input, init) => String(input).startsWith("/api/agent-prompts?sessionId=")
        ? new Promise((resolve) => reads.push((listed) => resolve(listing(listed))))
        : respond(input, init))
    })

    it("keeps what the newest said", async () => {
      renderPrompts()
      await waitFor(() => expect(reads).toHaveLength(1))
      await act(() => vi.advanceTimersByTimeAsync(3_000))
      expect(reads).toHaveLength(2)

      await act(async () => reads[1]([request("r2", 2)]))
      await act(async () => reads[0]([request("r1", 1)]))

      expect(screen.getByText("Request r2")).toBeInTheDocument()
      expect(screen.queryByText("Request r1")).not.toBeInTheDocument()
    })

    it("never brings an answered request back", async () => {
      renderPrompts()
      await waitFor(() => expect(reads).toHaveLength(1))
      await act(async () => reads[0]([request("r1", 1)]))
      await act(() => vi.advanceTimersByTimeAsync(3_000))
      expect(reads).toHaveLength(2)

      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      await user.click(screen.getByRole("button", { name: "Send" }))
      await waitFor(() => expect(screen.queryByText("Request r1")).not.toBeInTheDocument())
      await act(async () => reads[1]([request("r1", 1)]))

      expect(screen.queryByText("Request r1")).not.toBeInTheDocument()
    })
  })

  it("reads nothing more while the list is unfiltered", async () => {
    prompts.all = [request("r1", 1)]
    renderPrompts()
    await screen.findByText("Request r1")

    expect(fetchMock.mock.calls.filter(([input]) => String(input).startsWith("/api/agent-prompts"))).toHaveLength(1)
  })
})
