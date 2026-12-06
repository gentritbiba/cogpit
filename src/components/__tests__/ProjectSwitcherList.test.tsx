import type { ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ names: {} as Record<string, string> }))
vi.mock("@/hooks/useProjectNames", () => ({ useProjectNames: () => ({ names: mocks.names }) }))
vi.mock("@/hooks/useFolderHostName", () => ({ useFolderHostName: () => null }))
vi.mock("@/components/ProjectFavicon", () => ({ ProjectFavicon: ({ fallback }: { fallback: ReactNode }) => <>{fallback}</> }))

import { ProjectSwitcherList } from "@/components/ProjectSwitcherList"
import { projectDirNameFor } from "@/lib/agents"

Element.prototype.scrollIntoView = vi.fn()

const project = (dirName: string, path: string, sessionCount: number, lastModified: string | null = null) =>
  ({ dirName, path, shortName: path.split("/").at(-1)!, sessionCount, lastModified })
const codexApp = projectDirNameFor("codex", "/code/app")
const projects = [
  project("-code-app", "/code/app", 3, "2026-11-01T00:00:00Z"),
  project(codexApp, "/code/app", 2, "2026-11-20T00:00:00Z"),
  project("-code-app--claude-worktrees-fix", "/code/app/.claude/worktrees/fix", 1),
  project("-code-lib", "/code/lib", 1),
]

function renderList() {
  const onNewSession = vi.fn()
  render(<ProjectSwitcherList projects={projects} onNewSession={onNewSession} onNewFolder={vi.fn()} defaultAgentKind="claude" />)
  return onNewSession
}
const rows = () => screen.getAllByRole("option").filter((option) => !option.textContent?.startsWith("Browse folders"))

beforeEach(() => {
  mocks.names = {}
})

describe("ProjectSwitcherList", () => {
  it("shows each folder once however many agents worked in it, and starts with the one that did last", () => {
    const onNewSession = renderList()

    expect(rows()).toHaveLength(2)
    expect(rows()[0]).toHaveTextContent(/5 sessions/)
    fireEvent.click(rows()[0])
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith(codexApp, "/code/app")
  })

  it("titles a folder by its own name, or the one given to it, with the path below", () => {
    mocks.names = { "-code-lib": "Shared library" }
    renderList()

    expect(screen.getByText("app")).toBeInTheDocument()
    expect(screen.getByText("Shared library")).toBeInTheDocument()
    expect(rows()[0]).toHaveTextContent("code/app")
    expect(rows()[1]).toHaveTextContent("code/lib")
  })
})
