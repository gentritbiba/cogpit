import * as React from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AttentionStrip } from "../AttentionStrip"
import type { ActiveSessionInfo, RunningProcess } from "../types"

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render: trigger, children }: { render: React.ReactElement; children: React.ReactNode }) =>
    React.cloneElement(trigger as React.ReactElement<{ children?: React.ReactNode }>, {}, children),
  TooltipContent: () => null,
}))

function makeSession(overrides: Partial<ActiveSessionInfo> = {}): ActiveSessionInfo {
  return {
    dirName: "agent-window",
    projectShortName: "agent-window",
    fileName: "session.jsonl",
    sessionId: "session-1",
    firstUserMessage: "Clean up the sidebar",
    lastModified: "2026-08-19T08:00:00.000Z",
    size: 1024,
    isActive: true,
    agentStatus: "thinking",
    ...overrides,
  }
}

afterEach(cleanup)

describe("AttentionStrip", () => {
  it("opens a session that needs Copilot plan review", () => {
    const session = makeSession()
    const onSelectSession = vi.fn()
    render(
      <AttentionStrip
        items={[{ session, reason: "plan" }]}
        activeSessionKey={null}
        procBySession={new Map()}
        killingPids={new Set()}
        sessionNames={{}}
        projectNames={{}}
        onSelectSession={onSelectSession}
      />,
    )

    const chip = screen.getByText("Review plan")
    fireEvent.click(chip.closest("button")!)
    expect(onSelectSession).toHaveBeenCalledWith("agent-window", "session.jsonl")
  })

  it("removes lifecycle controls for an externally owned Copilot session", () => {
    const session = makeSession({
      dirName: "copilot__L3RtcC9wcm9qZWN0",
      agentStatus: "deferred",
    })
    const process: RunningProcess = {
      pid: 4242,
      memMB: 100,
      cpu: 1,
      sessionId: session.sessionId,
      agentKind: "copilot",
      managed: false,
      tty: "ttys001",
      startTime: "10:00",
    }

    render(
      <AttentionStrip
        items={[{ session, reason: "deferred" }]}
        activeSessionKey={null}
        procBySession={new Map([[session.sessionId, process]])}
        killingPids={new Set()}
        sessionNames={{}}
        projectNames={{}}
        onSelectSession={vi.fn()}
        onKill={vi.fn()}
        onResumeSession={vi.fn()}
      />,
    )

    expect(screen.getByText("Read-only")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /resume to evaluate/i })).toBeNull()
    expect(screen.queryByRole("button", { name: /kill process/i })).toBeNull()
  })

  it.each([
    ["view", false],
    ["interact", true],
  ] as const)("gives a %s session its lifecycle controls only when it can interact", (level, shown) => {
    const session = makeSession({
      agentStatus: "deferred",
      access: { level, mine: false },
    })
    const process: RunningProcess = {
      pid: 4242, memMB: 100, cpu: 1, sessionId: session.sessionId, tty: "ttys001", startTime: "10:00",
    }

    render(
      <AttentionStrip
        items={[{ session, reason: "deferred" }]}
        activeSessionKey={null}
        procBySession={new Map([[session.sessionId, process]])}
        killingPids={new Set()}
        sessionNames={{}}
        projectNames={{}}
        onSelectSession={vi.fn()}
        onKill={vi.fn()}
        onResumeSession={vi.fn()}
      />,
    )

    expect(screen.queryByRole("button", { name: /resume to evaluate/i }) !== null).toBe(shown)
    expect(screen.queryByRole("button", { name: /kill process/i }) !== null).toBe(shown)
  })
})

describe("AttentionStrip crews", () => {
  const root = makeSession({ sessionId: "root", firstUserMessage: "Wave 3 coordinator", agentStatus: "completed", isActive: false })

  it("lists a crew as its root, saying how many members wait and since when", () => {
    const longestWaitSince = new Date(Date.now() - 42 * 60_000).toISOString()
    render(
      <AttentionStrip
        items={[{ session: root, reason: "crew", crew: { size: 15, needsYou: 2, working: 2, done: 11, longestWaitSince } }]}
        activeSessionKey={null}
        procBySession={new Map()}
        killingPids={new Set()}
        sessionNames={{}}
        projectNames={{}}
        onSelectSession={vi.fn()}
      />,
    )

    expect(screen.getByText("Wave 3 coordinator")).toBeInTheDocument()
    expect(screen.getByText("2 waiting")).toBeInTheDocument()
    expect(screen.getByText("42m")).toBeInTheDocument()
  })
})
