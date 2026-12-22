// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The project routes compose the agent stores; what each store answers about
 * its own layout is pinned in `agents/store-projects.test.ts`. Here every
 * store is a fake, so these tests cover the routes' own work: sorting, paging,
 * status and metadata joins, and how the registries are asked.
 */

const mocks = vi.hoisted(() => {
  const perKind = () => ({
    acp: vi.fn(),
    antigravity: vi.fn(),
    claude: vi.fn(),
    codex: vi.fn(),
    copilot: vi.fn(),
  }) as Record<string, ReturnType<typeof vi.fn>>
  return {
    listProjects: perKind(),
    listProjectSessionFiles: perKind(),
    listTopLevelSessions: perKind(),
    listSubagentFiles: perKind(),
    sessionAddress: perKind(),
    listSessionFiles: perKind(),
    runtimeRunning: vi.fn(),
    agentsRunning: vi.fn(),
    teamLeadFor: vi.fn(),
    getSessionPrSearchSnapshot: vi.fn(),
    peekSessionPullRequests: vi.fn(),
    archived: new Map<string, number>(),
    sessionParents: vi.fn(),
    kept: new Map<string, number>(),
    setSessionsArchived: vi.fn(),
  }
})

vi.mock("../../agents/transcriptFile", () => import("../transcriptFileThroughHelpers"))

vi.mock("../../helpers", () => ({
  dirs: {
    PROJECTS_DIR: "/tmp/test-projects",
    TEAMS_DIR: "/tmp/test-teams",
  },
  isWithinDir: vi.fn(),
  getSessionMeta: vi.fn(),
  getSessionStatus: vi.fn().mockResolvedValue({ status: "idle" }),
  searchSessionMessages: vi.fn(),
  readdir: vi.fn(),
  readFile: vi.fn(),
  stat: vi.fn(),
  open: vi.fn(),
  join: (...parts: string[]) => parts.join("/"),
}))

// The catalog reads rows straight from sessionMetadata; route them to the helpers fakes.
vi.mock("../../sessionMetadata", async (importOriginal) => {
  const helpers = await import("../../helpers")
  return {
    ...await importOriginal<typeof import("../../sessionMetadata")>(),
    getSessionMeta: helpers.getSessionMeta,
    getSessionStatus: helpers.getSessionStatus,
  }
})

vi.mock("../../lib/projectNames", () => ({
  projectDirToReadableName: vi.fn(),
  shortNameFromPath: vi.fn((path: string) => path.replace(/\/+$/, "").split("/").at(-1) || path),
}))

vi.mock("../../sessionPaths", () => ({
  findJsonlPath: vi.fn(),
  resolveSessionFilePath: vi.fn(
    (dirName: string, fileName: string) => `/tmp/test-projects/${dirName}/${fileName}`,
  ),
}))

vi.mock("../../agents", async () => {
  const { descriptorFor, descriptorForDirName } = await vi.importActual<
    typeof import("../../../shared/session/agent-descriptors")
  >("../../../shared/session/agent-descriptors")
  const { createStoreRegistry } = await vi.importActual<typeof import("../../agents")>("../../agents")
  const roots: Record<string, string> = {
    acp: "/tmp/acp-sessions",
    antigravity: "/tmp/antigravity-sessions",
    claude: "/tmp/test-projects",
    codex: "/tmp/codex-sessions",
    copilot: "/tmp/copilot-sessions",
  }
  const storeFor = (kind: string) => ({
    kind,
    descriptor: descriptorFor(kind as "claude"),
    sessionsRoot: () => roots[kind],
    ownsPath: (filePath: string) => filePath.startsWith(`${roots[kind]}/`),
    listSessionFiles: mocks.listSessionFiles[kind],
    listProjects: mocks.listProjects[kind],
    listProjectSessionFiles: mocks.listProjectSessionFiles[kind],
    listTopLevelSessions: mocks.listTopLevelSessions[kind],
    listSubagentFiles: mocks.listSubagentFiles[kind],
    sessionAddress: mocks.sessionAddress[kind],
  })
  const kinds = ["acp", "codex", "copilot", "antigravity", "claude"]
  const registry = createStoreRegistry(
    Object.fromEntries(kinds.map((kind) => [kind, storeFor(kind)])) as unknown as Parameters<typeof createStoreRegistry>[0],
  )
  return {
    storeFor,
    allStores: () => kinds.map(storeFor),
    allTopLevelSessions: registry.allTopLevelSessions,
    storeForDirName: (dirName: string) => storeFor(descriptorForDirName(dirName).kind),
    storeForPath: (filePath: string) => kinds
      .map(storeFor)
      .find((store) => store.ownsPath(filePath)) ?? null,
  }
})

vi.mock("../../agents/runtimes", () => ({
  runtimeFor: () => ({
    activity: (sessionId: string) => ({ live: false, running: mocks.runtimeRunning(sessionId) === true }),
  }),
}))

vi.mock("../../agents/agentsRunning", () => ({ sessionAgentsRunning: mocks.agentsRunning }))

vi.mock("../../agents/lineage", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../agents/lineage")>(),
  teamLeadFor: mocks.teamLeadFor,
}))

vi.mock("../../lib/sessionOrigins", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/sessionOrigins")>(),
  sessionParents: mocks.sessionParents,
}))

vi.mock("../../lib/sessionPrSearchIndex", () => ({
  getSessionPrSearchSnapshot: mocks.getSessionPrSearchSnapshot,
  peekSessionPullRequests: mocks.peekSessionPullRequests,
}))

vi.mock("../../lib/sessionArchive", async () => {
  const actual = await vi.importActual<typeof import("../../lib/sessionArchive")>("../../lib/sessionArchive")
  return {
    AUTO_ARCHIVE_AFTER_MS: actual.AUTO_ARCHIVE_AFTER_MS,
    subscribeArchiveChanges: actual.subscribeArchiveChanges,
    archiveReason: actual.archiveReason,
    readArchive: async () => ({ archived: mocks.archived, kept: mocks.kept }),
    setSessionsArchived: mocks.setSessionsArchived,
  }
})

import {
  getSessionMeta,
  getSessionStatus,
  readFile,
  searchSessionMessages,
} from "../../helpers"
import { __resetSearchMemoForTest } from "../../sessionList/searchMemo"
import { TranscriptTooLargeError } from "../../agents/transcriptFile"
import { projectDirToReadableName } from "../../lib/projectNames"
import { findJsonlPath, resolveSessionFilePath } from "../../sessionPaths"

const mockedFindJsonlPath = vi.mocked(findJsonlPath)
const mockedProjectDirToReadableName = vi.mocked(projectDirToReadableName)
const mockedGetSessionMeta = vi.mocked(getSessionMeta)
const mockedGetSessionStatus = vi.mocked(getSessionStatus)
const mockedReadFile = vi.mocked(readFile)
const mockedResolveSessionFilePath = vi.mocked(resolveSessionFilePath)

import type { Middleware } from "../../helpers"
import {
  collectRoutes,
  createMockReqRes,
  getRouteHandler,
  makeSessionMeta,
} from "../http-fixtures"
import { registerProjectRoutes } from "../../routes/projects"
import { __resetEditionForTest, PERSONAL_EDITION, type VisibleSession } from "../../edition"
import { installFakeEdition } from "../edition/fakeEdition"
import { descriptorFor } from "../../../shared/session/agent-descriptors"

const COPILOT_SESSION_ID = "68596e24-db5d-46a4-86fe-9d82425f36d7"

/** A transcript as the Claude store lists it: the path names the project. */
function claudeFile(dirName: string, fileName: string, mtimeMs: number, size = 100) {
  return { dirName, fileName, filePath: `/tmp/test-projects/${dirName}/${fileName}`, mtimeMs, size }
}

const codexDirName = (cwd: string) => descriptorFor("codex").dirName.encode(cwd)
const copilotDirName = (cwd: string) => descriptorFor("copilot").dirName.encode(cwd)

describe("project routes", () => {
  let handlers: Map<string, Middleware>

  beforeEach(() => {
    vi.resetAllMocks()
    __resetSearchMemoForTest()
    mockedGetSessionStatus.mockResolvedValue({ status: "idle" as const })
    mocks.peekSessionPullRequests.mockResolvedValue(null)
    for (const kind of ["acp", "antigravity", "claude", "codex", "copilot"]) {
      mocks.listProjects[kind].mockResolvedValue([])
      mocks.listProjectSessionFiles[kind].mockResolvedValue([])
      mocks.listTopLevelSessions[kind].mockResolvedValue([])
      mocks.listSubagentFiles[kind].mockResolvedValue([])
      mocks.listSessionFiles[kind].mockResolvedValue([])
      mocks.sessionAddress[kind].mockResolvedValue(null)
    }
    mocks.runtimeRunning.mockReturnValue(false)
    mocks.agentsRunning.mockResolvedValue(false)
    mocks.teamLeadFor.mockResolvedValue("none")
    mocks.archived.clear()
    mocks.kept.clear()
    mocks.sessionParents.mockResolvedValue(new Map())
    mocks.setSessionsArchived.mockResolvedValue([])
    mocks.getSessionPrSearchSnapshot.mockResolvedValue({
      byFile: new Map(),
      pending: 0,
      total: 0,
    })
    mockedResolveSessionFilePath.mockImplementation(async (dirName: string, fileName: string) => `/tmp/test-projects/${dirName}/${fileName}`)
    mockedFindJsonlPath.mockResolvedValue(null)
    handlers = collectRoutes(registerProjectRoutes)
  })

  // ── GET /api/projects ─────────────────────────────────────────────────

  describe("GET /api/projects", () => {
    it("calls next for non-GET methods", async () => {
      const handler = getRouteHandler(handlers, "/api/projects")
      const { req, res, next } = createMockReqRes("POST", "/")
      await handler(req, res, next)
      expect(next).toHaveBeenCalled()
    })

    it("calls next for non-root URL paths", async () => {
      const handler = getRouteHandler(handlers, "/api/projects")
      const { req, res, next } = createMockReqRes("GET", "/something")
      await handler(req, res, next)
      expect(next).toHaveBeenCalled()
    })

    it("returns every store's projects sorted by last modified", async () => {
      const handler = getRouteHandler(handlers, "/api/projects")
      const { req, res, next } = createMockReqRes("GET", "/")

      mocks.listProjects.claude.mockResolvedValue([
        { dirName: "proj-a", path: "/proj/a", sessionCount: 1, lastModified: new Date(1000).toISOString() },
        { dirName: "proj-b", path: "/proj/b", sessionCount: 2, lastModified: new Date(2000).toISOString() },
      ])
      mocks.listProjects.codex.mockResolvedValue([
        { dirName: codexDirName("/code/codex-only"), path: "/code/codex-only", sessionCount: 1, lastModified: new Date(3000).toISOString() },
      ])
      mockedProjectDirToReadableName.mockImplementation((dirName: string) => ({
        path: `/${dirName}`,
        shortName: dirName.replace("proj-", ""),
      }))

      await handler(req, res, next)

      expect(JSON.parse(res._getData())).toEqual([
        expect.objectContaining({ dirName: codexDirName("/code/codex-only"), shortName: "codex-only (Codex)", sessionCount: 1 }),
        expect.objectContaining({ dirName: "proj-b", shortName: "b", sessionCount: 2 }),
        expect.objectContaining({ dirName: "proj-a", shortName: "a", sessionCount: 1 }),
      ])
    })

    it("answers a caller holding the same projects with 304", async () => {
      const handler = getRouteHandler(handlers, "/api/projects")
      mocks.listProjects.claude.mockResolvedValue([
        { dirName: "proj-a", path: "/proj/a", sessionCount: 1, lastModified: new Date(1000).toISOString() },
      ])
      mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
      const first = createMockReqRes("GET", "/")
      await handler(first.req, first.res, first.next)
      const etag = first.res._getHeaders().ETag!

      const again = createMockReqRes("GET", "/", { headers: { "if-none-match": etag } })
      await handler(again.req, again.res, again.next)
      expect(again.res._getStatus()).toBe(304)
      expect(again.res._getData()).toBe("")
    })

    it("labels Copilot projects with their suffix", async () => {
      const handler = getRouteHandler(handlers, "/api/projects")
      const { req, res, next } = createMockReqRes("GET", "/")
      mocks.listProjects.copilot.mockResolvedValue([
        { dirName: copilotDirName("/code/copilot"), path: "/code/copilot", sessionCount: 1, lastModified: null },
      ])

      await handler(req, res, next)

      expect(JSON.parse(res._getData())).toEqual([
        expect.objectContaining({
          dirName: copilotDirName("/code/copilot"),
          path: "/code/copilot",
          shortName: "copilot (Copilot)",
          sessionCount: 1,
        }),
      ])
    })

    it("returns 500 when a store cannot list its projects", async () => {
      const handler = getRouteHandler(handlers, "/api/projects")
      const { req, res, next } = createMockReqRes("GET", "/")
      mocks.listProjects.claude.mockRejectedValueOnce(
        Object.assign(new Error("EPERM"), { code: "EPERM" }),
      )

      await handler(req, res, next)

      expect(res._getStatus()).toBe(500)
    })

    it("handles empty URL as root path", async () => {
      const handler = getRouteHandler(handlers, "/api/projects")
      const { req, res, next } = createMockReqRes("GET", "")

      await handler(req, res, next)

      expect(JSON.parse(res._getData())).toEqual([])
    })

    describe("for a caller who sees only some sessions", () => {
      /** An edition that shows the caller `visible` alone, or every session. */
      function showOnly(visible: readonly string[] | "everything") {
        const everything = visible === "everything"
        const check = async (sessionId: string): Promise<VisibleSession | "hidden"> =>
          everything || visible.includes(sessionId) ? { annotate: async (item) => item } : "hidden"
        installFakeEdition({
          access: {
            ...PERSONAL_EDITION.access,
            visibilityFor: () => Object.assign(check, { everything, nothing: !everything && visible.length === 0 }),
          },
        })
      }

      async function listed(): Promise<Array<{ dirName: string; sessionCount: number; lastModified: string | null }>> {
        const handler = getRouteHandler(handlers, "/api/projects")
        const { req, res, next } = createMockReqRes("GET", "/")
        await handler(req, res, next)
        return JSON.parse(res._getData())
      }

      beforeEach(() => {
        mocks.listProjects.claude.mockResolvedValue([
          { dirName: "proj-a", path: "/proj/a", sessionCount: 2, lastModified: new Date(5000).toISOString() },
          { dirName: "proj-b", path: "/proj/b", sessionCount: 1, lastModified: new Date(4000).toISOString() },
          { dirName: "proj-empty", path: "/proj/empty", sessionCount: 0, lastModified: null },
        ])
        mocks.listTopLevelSessions.claude.mockResolvedValue([
          claudeFile("proj-a", "mine.jsonl", 1000, 10),
          claudeFile("proj-a", "theirs.jsonl", 5000, 10),
          claudeFile("proj-b", "hers.jsonl", 4000, 10),
        ])
        mockedProjectDirToReadableName.mockImplementation((dirName: string) => ({ path: `/${dirName}`, shortName: dirName }))
      })

      afterEach(() => __resetEditionForTest())

      it("lists only the projects holding a session they may see, counted and dated by those alone", async () => {
        showOnly(["mine"])

        expect(await listed()).toEqual([
          expect.objectContaining({ dirName: "proj-a", sessionCount: 1, lastModified: new Date(1000).toISOString() }),
        ])
      })

      it("lists no project to a caller who may see no session", async () => {
        showOnly([])

        expect(await listed()).toEqual([])
      })

      it("keeps every project, empty ones too, for a caller who sees every session", async () => {
        showOnly("everything")

        expect((await listed()).map((project) => [project.dirName, project.sessionCount])).toEqual([
          ["proj-a", 2],
          ["proj-b", 1],
          ["proj-empty", 0],
        ])
      })
    })
  })

  // ── GET /api/sessions/:dirName ────────────────────────────────────────

  describe("GET /api/sessions/:dirName (list sessions)", () => {
    it("calls next for non-GET methods", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("POST", "proj-a")
      await handler(req, res, next)
      expect(next).toHaveBeenCalled()
    })

    it("returns 403 when the store refuses the dirName", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "..%2F..%2Fetc")
      mocks.listProjectSessionFiles.claude.mockResolvedValueOnce(null)

      await handler(req, res, next)

      expect(res._getStatus()).toBe(403)
      expect(mocks.listProjectSessionFiles.claude).toHaveBeenCalledWith("../../etc")
    })

    it("lists sessions with pagination, newest first", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a?page=1&limit=10")
      mocks.listProjectSessionFiles.claude.mockResolvedValueOnce([
        claudeFile("proj-a", "s2.jsonl", 1000, 200),
        claudeFile("proj-a", "s1.jsonl", 2000, 100),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({
        sessionId: "s1", version: "", gitBranch: "", model: "", slug: "",
        cwd: "", firstUserMessage: "", lastUserMessage: "", timestamp: "",
        turnCount: 5, lineCount: 10,
      }))
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({
        sessionId: "s2", version: "", gitBranch: "", model: "", slug: "",
        cwd: "", firstUserMessage: "", lastUserMessage: "", timestamp: "",
        turnCount: 3, lineCount: 6,
      }))

      await handler(req, res, next)

      const response = JSON.parse(res._getData())
      expect(response.sessions).toHaveLength(2)
      expect(response.total).toBe(2)
      expect(response.page).toBe(1)
      expect(response.sessions[0].sessionId).toBe("s1")
    })

    it("reports each session's agent status and last activity", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-status")
      mocks.listProjectSessionFiles.claude.mockResolvedValueOnce([
        claudeFile("proj-status", "live.jsonl", 5000, 120),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({
        sessionId: "live", aiTitle: "Densify the rows", model: "claude-opus-4-1",
        gitBranch: "main", cwd: "/code/cogpit", firstUserMessage: "start",
        lastUserMessage: "keep going", timestamp: "2026-08-21T10:00:00.000Z",
        lastTimestamp: "2026-08-21T11:00:00.000Z", turnCount: 7, lineCount: 40,
      }))
      mockedGetSessionStatus.mockResolvedValueOnce({ status: "tool_use" as const, toolName: "Bash" })

      await handler(req, res, next)

      expect(JSON.parse(res._getData()).sessions[0]).toEqual(expect.objectContaining({
        sessionId: "live",
        aiTitle: "Densify the rows",
        lastUserMessage: "keep going",
        lastActivityAt: "2026-08-21T11:00:00.000Z",
        agentStatus: "tool_use",
        agentToolName: "Bash",
        turnCount: 7,
      }))
    })

    it("returns 500 when the store cannot list the project", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a")
      mocks.listProjectSessionFiles.claude.mockRejectedValueOnce(new Error("EPERM"))

      await handler(req, res, next)

      expect(res._getStatus()).toBe(500)
    })

    it("falls back gracefully when getSessionMeta fails", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a")
      mocks.listProjectSessionFiles.claude.mockResolvedValueOnce([
        claudeFile("proj-a", "bad.jsonl", 1000, 50),
      ])
      mockedGetSessionMeta.mockRejectedValueOnce(new Error("parse error"))

      await handler(req, res, next)

      const response = JSON.parse(res._getData())
      expect(response.sessions).toHaveLength(1)
      expect(response.sessions[0].sessionId).toBe("bad")
      expect(response.sessions[0].fileName).toBe("bad.jsonl")
    })

    it("names each row after the transcript listed, not the id its content opens with", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a")
      mocks.listProjectSessionFiles.claude.mockResolvedValueOnce([
        claudeFile("proj-a", "resumed-copy.jsonl", 1000, 50),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({ sessionId: "copied-from" }))

      await handler(req, res, next)

      expect(JSON.parse(res._getData()).sessions[0].sessionId).toBe("resumed-copy")
    })

    it("keeps a listing's own session id when it carries one", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const dirName = copilotDirName("/code/copilot")
      const { req, res, next } = createMockReqRes("GET", dirName)
      mocks.listProjectSessionFiles.copilot.mockResolvedValueOnce([{
        dirName,
        fileName: `${COPILOT_SESSION_ID}/events.jsonl`,
        filePath: `/tmp/copilot-sessions/${COPILOT_SESSION_ID}/events.jsonl`,
        mtimeMs: 4000,
        size: 700,
        sessionId: COPILOT_SESSION_ID,
      }])
      mockedGetSessionMeta.mockRejectedValueOnce(new Error("incomplete write"))

      await handler(req, res, next)

      expect(mocks.listProjectSessionFiles.copilot).toHaveBeenCalledWith(dirName)
      expect(JSON.parse(res._getData()).sessions).toEqual([
        expect.objectContaining({
          fileName: `${COPILOT_SESSION_ID}/events.jsonl`,
          sessionId: COPILOT_SESSION_ID,
        }),
      ])
    })
  })

  // ── GET /api/sessions/:dirName/:sessionId/subagents ──────────────────

  describe("GET /api/sessions/:dirName/:sessionId/subagents", () => {
    it("returns the store's listing", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a/session-1/subagents")
      mocks.listSubagentFiles.claude.mockResolvedValueOnce([
        { agentId: "abc", size: 10, modifiedAt: 5 },
      ])

      await handler(req, res, next)

      expect(mocks.listSubagentFiles.claude).toHaveBeenCalledWith("proj-a", "session-1")
      expect(JSON.parse(res._getData())).toEqual([{ agentId: "abc", size: 10, modifiedAt: 5 }])
    })

    it("returns 403 when the store refuses the address", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "..%2F..%2Fetc/session-1/subagents")
      mocks.listSubagentFiles.claude.mockResolvedValueOnce(null)

      await handler(req, res, next)

      expect(res._getStatus()).toBe(403)
    })
  })

  // ── GET /api/sessions/:dirName/:fileName (serve file) ────────────────

  describe("GET /api/sessions/:dirName/:fileName (serve file)", () => {
    it("rejects non-.jsonl files", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a/file.txt")

      await handler(req, res, next)

      expect(res._getStatus()).toBe(400)
    })

    it("returns 403 for paths outside PROJECTS_DIR", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "../../etc/session.jsonl")
      mockedResolveSessionFilePath.mockResolvedValueOnce(null)

      await handler(req, res, next)

      expect(res._getStatus()).toBe(403)
    })

    it("serves .jsonl file content", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a/session.jsonl")
      mockedReadFile.mockResolvedValueOnce('{"line":1}\n{"line":2}\n' as unknown as Buffer)

      await handler(req, res, next)

      expect(res._getData()).toBe('{"line":1}\n{"line":2}\n')
      expect(res._getHeaders()["Content-Type"]).toBe("text/plain")
    })

    it("refuses a transcript too large to send whole instead of calling it missing", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a/session.jsonl")
      mockedReadFile.mockRejectedValueOnce(new TranscriptTooLargeError(2 ** 29))

      await handler(req, res, next)

      expect(res._getStatus()).toBe(413)
      expect(JSON.parse(res._getData())).toEqual({ error: "The transcript is larger than 512 MB, too large to read whole" })
    })

    it("serves a nested path exactly as the owning store resolves it", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes(
        "GET",
        "codex__project/parent-1/subagents/agent-sub-1.jsonl"
      )
      mockedResolveSessionFilePath.mockResolvedValueOnce("/tmp/codex-sessions/2026/07/15/rollout-sub-1.jsonl")
      mockedReadFile.mockResolvedValueOnce('{"type":"session_meta"}\n' as unknown as Buffer)

      await handler(req, res, next)

      expect(mockedResolveSessionFilePath).toHaveBeenCalledWith(
        "codex__project",
        "parent-1/subagents/agent-sub-1.jsonl",
      )
      expect(mockedReadFile).toHaveBeenCalledWith(
        "/tmp/codex-sessions/2026/07/15/rollout-sub-1.jsonl",
        "utf-8"
      )
      expect(res._getStatus()).toBe(200)
    })

    it("serves a Copilot UUID events path from its provider root", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const filePath = `/tmp/copilot-sessions/${COPILOT_SESSION_ID}/events.jsonl`
      const { req, res, next } = createMockReqRes(
        "GET",
        `copilot__project/${COPILOT_SESSION_ID}/events.jsonl`,
      )
      mockedResolveSessionFilePath.mockResolvedValueOnce(filePath)
      mockedReadFile.mockResolvedValueOnce('{"type":"session.start"}\n' as unknown as Buffer)

      await handler(req, res, next)

      expect(mockedResolveSessionFilePath).toHaveBeenCalledWith(
        "copilot__project",
        `${COPILOT_SESSION_ID}/events.jsonl`,
      )
      expect(mockedReadFile).toHaveBeenCalledWith(filePath, "utf-8")
      expect(res._getStatus()).toBe(200)
    })

    it("returns 404 when file not found", async () => {
      const handler = getRouteHandler(handlers, "/api/sessions/")
      const { req, res, next } = createMockReqRes("GET", "proj-a/missing.jsonl")
      mockedReadFile.mockRejectedValueOnce(new Error("ENOENT"))

      await handler(req, res, next)

      expect(res._getStatus()).toBe(404)
    })
  })

  // ── GET /api/active-sessions ──────────────────────────────────────────

  describe("GET /api/active-sessions", () => {
    it("calls next for non-GET methods", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("POST", "/")
      await handler(req, res, next)
      expect(next).toHaveBeenCalled()
    })

    it("answers a caller holding the same list with 304, and again with the list once a row changed", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const NOW = Date.now()
      mocks.listTopLevelSessions.claude.mockResolvedValue([claudeFile("proj-a", "s1.jsonl", NOW, 500)])
      mockedGetSessionMeta.mockResolvedValue(makeSessionMeta({ sessionId: "s1", firstUserMessage: "hello" }))
      mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })

      const first = createMockReqRes("GET", "/")
      await handler(first.req, first.res, first.next)
      const etag = first.res._getHeaders().ETag!
      expect(etag).toMatch(/^W\//)
      expect(first.res._getHeaders()["X-Cogpit-List-Version"]).toMatch(/^\d+$/)

      const again = createMockReqRes("GET", "/", { headers: { "if-none-match": etag } })
      await handler(again.req, again.res, again.next)
      expect(again.res._getStatus()).toBe(304)
      expect(again.res._getData()).toBe("")
      expect(again.res._getHeaders()["X-Cogpit-Archived-Count"]).toBe("0")

      mocks.listTopLevelSessions.claude.mockResolvedValue([claudeFile("proj-a", "s1.jsonl", NOW, 600)])
      const changed = createMockReqRes("GET", "/", { headers: { "if-none-match": etag } })
      await handler(changed.req, changed.res, changed.next)
      expect(changed.res._getStatus()).toBe(200)
      expect(JSON.parse(changed.res._getData())[0].size).toBe(600)
    })

    it("lists only the start of a long prompt, and still finds a session by the rest of it", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      mocks.listTopLevelSessions.claude.mockResolvedValue([claudeFile("proj-a", "s1.jsonl", Date.now(), 500)])
      mockedGetSessionMeta.mockResolvedValue(makeSessionMeta({ sessionId: "s1", firstUserMessage: `\n# Brief\n${"x".repeat(400)} needle`, lastUserMessage: "short" }))
      mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
      for (const url of ["/", "/?search=needle"]) {
        const { req, res, next } = createMockReqRes("GET", url)
        await handler(req, res, next)
        const [row] = JSON.parse(res._getData())
        expect(row.firstUserMessage).toHaveLength(300)
        expect(row.firstUserMessage).toMatch(/^# Brief\nx+…$/)
        expect(row.lastUserMessage).toBe("short")
      }
    })

    it("stops reading transcripts for a search once its caller has gone", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const NOW = Date.now()
      mocks.listTopLevelSessions.claude.mockResolvedValue(
        Array.from({ length: 30 }, (_, i) => claudeFile("proj-a", `s${i}.jsonl`, NOW - i, 500)),
      )
      mockedGetSessionMeta.mockResolvedValue(makeSessionMeta({ firstUserMessage: "nothing here" }))
      mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
      const reads: Array<() => void> = []
      vi.mocked(searchSessionMessages).mockImplementation(() => new Promise((resolve) => {
        reads.push(() => resolve(null))
      }))

      const { req, res, next } = createMockReqRes("GET", "?search=needle")
      const answered = handler(req, res, next)
      await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0))
      const started = reads.length
      res.emit("close")
      for (const read of reads.splice(0)) read()
      await answered

      expect(started).toBeLessThan(30)
      expect(reads).toHaveLength(0)
      expect(res.end).not.toHaveBeenCalled()
    })

    it("returns active sessions sorted by mtime", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "?limit=10")

      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("proj-a", "s1.jsonl", Date.now(), 500),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({
        sessionId: "s1", version: "", gitBranch: "main", model: "claude",
        slug: "", cwd: "/code", firstUserMessage: "hello", lastUserMessage: "bye",
        timestamp: "", turnCount: 3, lineCount: 10,
      }))
      mockedProjectDirToReadableName.mockReturnValueOnce({ path: "/proj/a", shortName: "a" })

      await handler(req, res, next)

      const response = JSON.parse(res._getData())
      expect(response).toHaveLength(1)
      expect(response[0].sessionId).toBe("s1")
      expect(response[0].isActive).toBe(false)
      expect(response[0].projectShortName).toBe("a")
    })

    it("finds a session that worked on a PR by project and exact number", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "?search=honest-cms%20%23157")

      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("-work-honest-cms", "worked-on-pr.jsonl", Date.now(), 500),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({
        sessionId: "worked-on-pr", version: "", gitBranch: "fix/pr-157", model: "claude",
        slug: "fix-pr", cwd: "/work/honest-cms", firstUserMessage: "Fix the PR",
        lastUserMessage: "Checks are green", timestamp: "", turnCount: 3, lineCount: 10,
      }))
      mockedProjectDirToReadableName.mockReturnValueOnce({
        path: "/work/honest-cms",
        shortName: "honest-cms",
      })
      const filePath = "/tmp/test-projects/-work-honest-cms/worked-on-pr.jsonl"
      mocks.getSessionPrSearchSnapshot.mockResolvedValueOnce({
        byFile: new Map([[filePath, {
          pullRequests: [],
          references: [{ number: 157, repo: "HonestCMS/cms" }],
        }]]),
        pending: 0,
        total: 1,
      })

      await handler(req, res, next)

      expect(JSON.parse(res._getData())).toEqual([
        expect.objectContaining({
          sessionId: "worked-on-pr",
          projectShortName: "honest-cms",
          matchedPullRequestNumber: 157,
        }),
      ])
      expect(mocks.getSessionPrSearchSnapshot).toHaveBeenCalledWith([
        expect.objectContaining({ filePath, size: 500 }),
      ])
      expect(res._getHeaders()["X-Cogpit-PR-Index-Pending"]).toBe("0")
    })

    it("sorts active sessions by displayed activity time when it differs from file mtime", async () => {
      const HOUR = 60 * 60_000
      const RECENT = Date.now() - HOUR
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "?limit=10")

      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("proj-a", "mtime-newer.jsonl", RECENT, 200),
        claudeFile("proj-a", "activity-newer.jsonl", RECENT - HOUR, 200),
      ])

      mockedGetSessionMeta
        .mockResolvedValueOnce(makeSessionMeta({
          sessionId: "mtime-newer",
          version: "",
          gitBranch: "main",
          model: "claude",
          slug: "",
          cwd: "/code",
          firstUserMessage: "older visible activity",
          lastUserMessage: "older visible activity",
          timestamp: "",
          lastTimestamp: new Date(RECENT - 24 * HOUR).toISOString(),
          turnCount: 3,
          lineCount: 10,
        }))
        .mockResolvedValueOnce(makeSessionMeta({
          sessionId: "activity-newer",
          version: "",
          gitBranch: "main",
          model: "claude",
          slug: "",
          cwd: "/code",
          firstUserMessage: "newer visible activity",
          lastUserMessage: "newer visible activity",
          timestamp: "",
          lastTimestamp: new Date(RECENT - HOUR / 2).toISOString(),
          turnCount: 4,
          lineCount: 12,
        }))

      mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })

      await handler(req, res, next)

      const response = JSON.parse(res._getData())
      expect(response).toHaveLength(2)
      expect(response[0].sessionId).toBe("activity-newer")
      expect(response[1].sessionId).toBe("mtime-newer")
    })

    it("lists nothing when no store finds transcripts", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "/")

      await handler(req, res, next)

      expect(JSON.parse(res._getData())).toEqual([])
    })

    it("marks a session active from its runtime's own turn state", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "/")
      mocks.listTopLevelSessions.codex.mockResolvedValue([{
        dirName: codexDirName("/code/codex-only"),
        fileName: "rollout-codex-active.jsonl",
        filePath: "/tmp/codex-sessions/rollout-codex-active.jsonl",
        mtimeMs: Date.now(),
        size: 400,
        projectPath: "/code/codex-only",
        sessionId: "codex-active",
      }])
      mockedGetSessionMeta.mockResolvedValue(makeSessionMeta({
        sessionId: "codex-active", version: "", gitBranch: "main", model: "gpt-5.6-terra",
        slug: "", cwd: "/code/codex-only", firstUserMessage: "hello", lastUserMessage: "bye",
        timestamp: "", turnCount: 2, lineCount: 4,
      }))
      mocks.runtimeRunning.mockImplementation((sessionId: string) => sessionId === "codex-active")

      await handler(req, res, next)

      expect(res._getStatus()).toBe(200)
      expect(JSON.parse(res._getData())).toEqual([
        expect.objectContaining({
          sessionId: "codex-active",
          projectShortName: "codex-only (Codex)",
          isActive: true,
        }),
      ])
    })

    it("does not consult the runtime for an agent whose transcript is authoritative", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "/")
      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("proj-a", "s1.jsonl", Date.now(), 500),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({ sessionId: "s1", cwd: "/code" }))
      mockedProjectDirToReadableName.mockReturnValueOnce({ path: "/proj/a", shortName: "a" })
      mocks.runtimeRunning.mockReturnValue(true)

      await handler(req, res, next)

      expect(JSON.parse(res._getData())[0].isActive).toBe(false)
      expect(mocks.runtimeRunning).not.toHaveBeenCalled()
    })

    it("marks a session waiting on agents active only while they still run", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("proj-a", "waiting.jsonl", Date.now(), 500),
        claudeFile("proj-a", "settled.jsonl", Date.now() - 1000, 500),
      ])
      mockedGetSessionMeta.mockImplementation(async (filePath: string) =>
        makeSessionMeta({ sessionId: filePath.includes("waiting") ? "waiting" : "settled", cwd: "/code" }))
      mockedGetSessionStatus.mockResolvedValue({ status: "awaiting_agents" as const, pendingAgents: 1 })
      mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
      mocks.agentsRunning.mockImplementation(async (_dirName: string, sessionId: string) => sessionId === "waiting")

      const { req, res, next } = createMockReqRes("GET", "/")
      await handler(req, res, next)

      const rows = JSON.parse(res._getData()) as Array<{ sessionId: string; isActive: boolean }>
      expect(rows.map(({ sessionId, isActive }) => ({ sessionId, isActive }))).toEqual([
        { sessionId: "waiting", isActive: true },
        { sessionId: "settled", isActive: false },
      ])
      expect(mocks.agentsRunning).toHaveBeenCalledWith("proj-a", "waiting")
    })

    it("does not look for running agents when the session is not waiting on any", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("proj-a", "idle-agents.jsonl", Date.now(), 500),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({ sessionId: "idle-agents", cwd: "/code" }))
      mockedProjectDirToReadableName.mockReturnValueOnce({ path: "/proj/a", shortName: "a" })
      mocks.agentsRunning.mockResolvedValue(true)

      const { req, res, next } = createMockReqRes("GET", "/")
      await handler(req, res, next)

      expect(JSON.parse(res._getData())[0].isActive).toBe(false)
      expect(mocks.agentsRunning).not.toHaveBeenCalled()
    })

    it("names each row after the transcript listed, not the id its content opens with", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "/")
      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("proj-a", "resumed-copy.jsonl", Date.now(), 500),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({
        sessionId: "copied-from", version: "", gitBranch: "main", model: "claude",
        slug: "", cwd: "/code", firstUserMessage: "hello", lastUserMessage: "bye",
        timestamp: "", turnCount: 3, lineCount: 10,
      }))
      mockedProjectDirToReadableName.mockReturnValueOnce({ path: "/proj/a", shortName: "a" })

      await handler(req, res, next)

      expect(JSON.parse(res._getData())[0].sessionId).toBe("resumed-copy")
    })

    it("returns Copilot rows with nested file identity and a UUID sessionId", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "/")
      mocks.listTopLevelSessions.copilot.mockResolvedValue([{
        dirName: copilotDirName("/code/copilot"),
        fileName: `${COPILOT_SESSION_ID}/events.jsonl`,
        filePath: `/tmp/copilot-sessions/${COPILOT_SESSION_ID}/events.jsonl`,
        mtimeMs: Date.now(),
        size: 700,
        projectPath: "/code/copilot",
        sessionId: COPILOT_SESSION_ID,
      }])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({
        sessionId: "events",
        version: "1.0.81",
        gitBranch: "main",
        model: "gpt-5",
        slug: "",
        cwd: "/code/copilot",
        firstUserMessage: "hello",
        lastUserMessage: "done",
        timestamp: "",
        turnCount: 1,
        lineCount: 5,
      }))

      await handler(req, res, next)

      expect(JSON.parse(res._getData())).toEqual([
        expect.objectContaining({
          dirName: copilotDirName("/code/copilot"),
          fileName: `${COPILOT_SESSION_ID}/events.jsonl`,
          sessionId: COPILOT_SESSION_ID,
          projectShortName: "copilot (Copilot)",
        }),
      ])
    })

    it("returns 500 when a store cannot list its sessions", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "/")

      mocks.listTopLevelSessions.claude.mockRejectedValueOnce(
        Object.assign(new Error("EPERM"), { code: "EPERM" }),
      )

      await handler(req, res, next)

      expect(res._getStatus()).toBe(500)
      const response = JSON.parse(res._getData())
      expect(response.code).toBe("INTERNAL_ERROR")
    })

    it("marks old sessions as not active", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "/")

      const oldTime = Date.now() - 10 * 60 * 1000 // 10 minutes ago
      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("proj-a", "old.jsonl", oldTime, 100),
      ])
      mockedGetSessionMeta.mockResolvedValueOnce(makeSessionMeta({
        sessionId: "old", version: "", gitBranch: "", model: "",
        slug: "", cwd: "", firstUserMessage: "", lastUserMessage: "",
        timestamp: "", turnCount: 1, lineCount: 2,
      }))
      mockedProjectDirToReadableName.mockReturnValueOnce({ path: "/proj/a", shortName: "a" })

      await handler(req, res, next)

      const response = JSON.parse(res._getData())
      expect(response[0].isActive).toBe(false)
    })

    it("groups only the teammates their team's config accepts, sharing one config read per request", async () => {
      const handler = getRouteHandler(handlers, "/api/active-sessions")
      const { req, res, next } = createMockReqRes("GET", "/")

      const now = Date.now()
      mocks.listTopLevelSessions.claude.mockResolvedValue([
        claudeFile("proj-team", "teammate-reviewer.jsonl", now, 100),
        claudeFile("proj-team", "teammate-earlier.jsonl", now - 1000, 100),
      ])
      mockedGetSessionMeta.mockImplementation(async (filePath: string) => {
        const sessionId = filePath.split("/").at(-1)!.replace(".jsonl", "")
        return makeSessionMeta({
          sessionId,
          teamName: "release-review",
          agentName: sessionId.replace("teammate-", ""),
          timestamp: `started-${sessionId}`,
        })
      })
      mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/team", shortName: "team" })
      // The earlier teammate belonged to a previous team under the same name.
      mocks.teamLeadFor.mockImplementation(async (member: { sessionId: string }) =>
        member.sessionId === "teammate-reviewer" ? { sessionId: "team-lead-session", createdAt: now - 60_000 } : "none")

      await handler(req, res, next)

      const [reviewer, earlier] = JSON.parse(res._getData())
      expect(reviewer).toMatchObject({
        sessionId: "teammate-reviewer",
        teamName: "release-review",
        agentName: "reviewer",
        teamLeadSessionId: "team-lead-session",
      })
      expect(earlier).toMatchObject({ sessionId: "teammate-earlier", teamName: "release-review" })
      expect(earlier.teamLeadSessionId).toBeUndefined()
      // The two teammates are placed concurrently, so only the set of calls is fixed.
      const calls = mocks.teamLeadFor.mock.calls
      expect(calls.map(([member]) => member)).toHaveLength(2)
      expect(calls.map(([member]) => member)).toEqual(expect.arrayContaining([
        { sessionId: "teammate-reviewer", teamName: "release-review", timestamp: "started-teammate-reviewer" },
        { sessionId: "teammate-earlier", teamName: "release-review", timestamp: "started-teammate-earlier" },
      ]))
      const caches = new Set(calls.map(([, cache]) => cache))
      expect(caches.size).toBe(1)
      expect([...caches][0]).toBeInstanceOf(Map)
    })

    describe("crews", () => {
      const NOW = Date.now()
      const MINUTE = 60_000

      /** A coordinator that started two lanes, one of which started a reviewer, plus an unrelated session. */
      function listCrew() {
        mocks.listTopLevelSessions.claude.mockResolvedValue([
          claudeFile("crew-reviewer", "reviewer.jsonl", NOW - 1 * MINUTE),
          claudeFile("crew-lane-b", "lane-b.jsonl", NOW - 2 * MINUTE),
          claudeFile("crew-other", "other.jsonl", NOW - 3 * MINUTE),
          claudeFile("crew-lane-a", "lane-a.jsonl", NOW - 4 * MINUTE),
          claudeFile("crew-root", "coordinator.jsonl", NOW - 60 * MINUTE),
        ])
        mockedGetSessionMeta.mockImplementation(async (filePath: string) => {
          const id = filePath.split("/").at(-1)!.replace(".jsonl", "")
          const minutesAgo = { reviewer: 1, "lane-b": 2, other: 3, "lane-a": 4, coordinator: 60 }[id] ?? 0
          return makeSessionMeta({
            sessionId: id,
            cwd: `/work/${id}`,
            firstUserMessage: `${id} prompt`,
            customTitle: id === "coordinator" ? "Wave 3 coordinator" : "",
            lastTimestamp: new Date(NOW - minutesAgo * MINUTE).toISOString(),
          })
        })
        mockedProjectDirToReadableName.mockImplementation((dirName: string) => ({ path: `/work/${dirName}`, shortName: dirName }))
        mocks.sessionParents.mockResolvedValue(new Map([
          ["lane-a", { parentSessionId: "coordinator", createdAt: 10, name: "w3-lane-a" }],
          ["lane-b", { parentSessionId: "coordinator", createdAt: 20 }],
          ["reviewer", { parentSessionId: "lane-a", createdAt: 30 }],
        ]))
      }

      async function list(query: string) {
        const handler = getRouteHandler(handlers, "/api/active-sessions")
        const { req, res, next } = createMockReqRes("GET", query)
        await handler(req, res, next)
        return JSON.parse(res._getData()) as Array<Record<string, unknown> & { sessionId: string }>
      }

      it("lists a crew as its root, ordered by the crew's latest activity, with every member after the listed sessions", async () => {
        listCrew()
        const rows = await list("?limit=2")

        expect(rows.map((row) => row.sessionId)).toEqual(["coordinator", "other", "lane-a", "lane-b", "reviewer"])
        expect(rows[0]).toMatchObject({
          customTitle: "Wave 3 coordinator",
          crewSummary: { size: 3, activityAt: new Date(NOW - MINUTE).toISOString() },
        })
        expect(rows[0]).not.toHaveProperty("crew")
        expect(rows[2]!.crew).toEqual({ rootId: "coordinator", parentId: "coordinator", hostId: "coordinator", startedAt: 10, name: "w3-lane-a" })
        expect(rows[4]!.crew).toEqual({ rootId: "coordinator", parentId: "lane-a", hostId: "coordinator", startedAt: 30 })
      })

      it("brings a root's members along when the list is one project's", async () => {
        listCrew()
        const rows = await list("?project=crew-root")
        expect(rows.map((row) => row.sessionId)).toEqual(["coordinator", "lane-a", "lane-b", "reviewer"])
      })

      it("lists a member on its own, naming its crew, when its root is archived", async () => {
        listCrew()
        mocks.archived.set("coordinator", NOW + 5_000)
        const rows = await list("/")

        // lane-a now carries the reviewer, so it is listed by the reviewer's activity.
        expect(rows.map((row) => row.sessionId)).toEqual(["lane-a", "lane-b", "other", "reviewer"])
        expect(rows.find((row) => row.sessionId === "lane-b")!.crew).toEqual({
          rootId: "coordinator", parentId: "coordinator", startedAt: 20,
          rootTitle: "Wave 3 coordinator", parentTitle: "Wave 3 coordinator",
        })
        expect(rows.find((row) => row.sessionId === "lane-a")).toMatchObject({ crewSummary: { size: 1 } })
      })

      it("does not let an archived member move its crew up the list", async () => {
        listCrew()
        // reviewer is the newest session; archived, it no longer lifts the coordinator above "other".
        mocks.archived.set("reviewer", NOW + 5_000)
        mocks.archived.set("lane-b", NOW + 5_000)
        mocks.archived.set("lane-a", NOW + 5_000)
        const rows = await list("?limit=2")
        expect(rows.map((row) => row.sessionId)).toEqual(["other", "coordinator"])
      })

      it("identifies the listed host when the root and an intervening parent are absent", async () => {
        listCrew()
        mocks.archived.set("coordinator", NOW + 5_000)
        mocks.sessionParents.mockResolvedValue(new Map([
          ["lane-a", { parentSessionId: "coordinator", createdAt: 10 }],
          ["lane-b", { parentSessionId: "coordinator", createdAt: 20 }],
          ["missing-auditor", { parentSessionId: "lane-a", createdAt: 25 }],
          ["reviewer", { parentSessionId: "missing-auditor", createdAt: 30 }],
        ]))

        const rows = await list("/")

        expect(rows.map((row) => row.sessionId)).toEqual(["lane-a", "lane-b", "other", "reviewer"])
        expect(rows.find((row) => row.sessionId === "reviewer")!.crew).toEqual({
          rootId: "coordinator", parentId: "missing-auditor", hostId: "lane-a", startedAt: 30,
        })
      })

      it("lists every match of a search on its own, each naming its crew", async () => {
        listCrew()
        const rows = await list("?search=prompt")

        expect(rows.map((row) => row.sessionId)).toEqual(["reviewer", "lane-b", "other", "lane-a", "coordinator"])
        expect(rows[0]!.crew).toEqual({
          rootId: "coordinator", parentId: "lane-a", startedAt: 30,
          rootTitle: "Wave 3 coordinator", parentTitle: "w3-lane-a",
        })
        expect(rows.every((row) => !("crewSummary" in row))).toBe(true)
      })
    })

    describe("archived sessions", () => {
      const NOW = Date.now()

      function listTwoSessions() {
        mocks.listTopLevelSessions.claude.mockResolvedValue([
          claudeFile("proj-a", "kept.jsonl", NOW, 500),
          claudeFile("proj-a", "archived.jsonl", NOW - 60_000, 500),
        ])
        mockedGetSessionMeta.mockImplementation(async (filePath: string) => makeSessionMeta({
          sessionId: filePath.endsWith("kept.jsonl") ? "kept" : "archived",
          version: "", gitBranch: "main", model: "claude", slug: "", cwd: "/code",
          firstUserMessage: "hello", lastUserMessage: "bye", timestamp: "", turnCount: 1, lineCount: 2,
        }))
        mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
      }

      it("leaves archived sessions out by default and reports how many there are", async () => {
        listTwoSessions()
        mocks.archived.set("archived", NOW + 5_000)
        const handler = getRouteHandler(handlers, "/api/active-sessions")
        const { req, res, next } = createMockReqRes("GET", "/")

        await handler(req, res, next)

        const response = JSON.parse(res._getData())
        expect(response.map((s: { sessionId: string }) => s.sessionId)).toEqual(["kept"])
        expect(res._getHeaders()["X-Cogpit-Archived-Count"]).toBe("1")
        expect(mocks.setSessionsArchived).not.toHaveBeenCalled()
      })

      it("lists archived sessions flagged when asked to include them", async () => {
        listTwoSessions()
        mocks.archived.set("archived", NOW + 5_000)
        const handler = getRouteHandler(handlers, "/api/active-sessions")
        const { req, res, next } = createMockReqRes("GET", "?archived=include")

        await handler(req, res, next)

        const response = JSON.parse(res._getData())
        expect(response).toEqual([
          expect.objectContaining({ sessionId: "kept" }),
          expect.objectContaining({ sessionId: "archived", archived: true, archivedReason: "manual" }),
        ])
        expect(response[0]).not.toHaveProperty("archived")
      })

      it("searches through archived sessions", async () => {
        listTwoSessions()
        mocks.archived.set("archived", NOW + 5_000)
        const handler = getRouteHandler(handlers, "/api/active-sessions")
        const { req, res, next } = createMockReqRes("GET", "?search=hello")

        await handler(req, res, next)

        const response = JSON.parse(res._getData())
        expect(response.map((s: { sessionId: string }) => s.sessionId)).toEqual(["kept", "archived"])
      })

      it("archives a session idle for two weeks unless the user kept it", async () => {
        const THREE_WEEKS = 21 * 24 * 60 * 60_000
        mocks.listTopLevelSessions.claude.mockResolvedValue([
          claudeFile("proj-a", "kept.jsonl", NOW, 500),
          claudeFile("proj-a", "archived.jsonl", NOW - THREE_WEEKS, 500),
          claudeFile("proj-a", "restored.jsonl", NOW - THREE_WEEKS, 500),
        ])
        mockedGetSessionMeta.mockImplementation(async (filePath: string) => makeSessionMeta({
          sessionId: filePath.split("/").at(-1)!.replace(".jsonl", ""),
          version: "", gitBranch: "main", model: "claude", slug: "", cwd: "/code",
          firstUserMessage: "hello", lastUserMessage: "bye", timestamp: "", turnCount: 1, lineCount: 2,
        }))
        mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
        mocks.kept.set("restored", 0)
        const handler = getRouteHandler(handlers, "/api/active-sessions")
        const { req, res, next } = createMockReqRes("GET", "?archived=include")

        await handler(req, res, next)

        const response = JSON.parse(res._getData())
        expect(response.map((s: { sessionId: string; archivedReason?: string }) => [s.sessionId, s.archivedReason])).toEqual([
          ["kept", undefined],
          ["restored", undefined],
          ["archived", "inactive"],
        ])
        expect(res._getHeaders()["X-Cogpit-Archived-Count"]).toBe("1")
        expect(mocks.setSessionsArchived).not.toHaveBeenCalled()
      })

      it("archives a session the CLI marked archived unless the user restored it in Cogpit since", async () => {
        mocks.listTopLevelSessions.claude.mockResolvedValue([
          claudeFile("proj-a", "kept.jsonl", NOW, 500),
          { ...claudeFile("proj-a", "archived.jsonl", NOW - 60_000, 500), archiveMark: { archived: true, atMs: NOW - 30_000 } },
          { ...claudeFile("proj-a", "restored.jsonl", NOW - 60_000, 500), archiveMark: { archived: true, atMs: NOW - 30_000 } },
        ])
        mockedGetSessionMeta.mockImplementation(async (filePath: string) => makeSessionMeta({
          sessionId: filePath.split("/").at(-1)!.replace(".jsonl", ""),
          version: "", gitBranch: "main", model: "claude", slug: "", cwd: "/code",
          firstUserMessage: "hello", lastUserMessage: "bye", timestamp: "", turnCount: 1, lineCount: 2,
        }))
        mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
        mocks.kept.set("restored", NOW - 10_000)
        const handler = getRouteHandler(handlers, "/api/active-sessions")
        const { req, res, next } = createMockReqRes("GET", "?archived=include")

        await handler(req, res, next)

        const response = JSON.parse(res._getData())
        expect(response.map((s: { sessionId: string; archivedReason?: string }) => [s.sessionId, s.archivedReason])).toEqual([
          ["kept", undefined],
          ["restored", undefined],
          ["archived", "manual"],
        ])
        expect(res._getHeaders()["X-Cogpit-Archived-Count"]).toBe("1")
      })

      it("keeps archived rows from taking a listed session's place under the cap", async () => {
        mocks.listTopLevelSessions.claude.mockResolvedValue([
          claudeFile("proj-a", "newest-archived.jsonl", NOW, 500),
          claudeFile("proj-a", "first.jsonl", NOW - 1_000, 500),
          claudeFile("proj-a", "second.jsonl", NOW - 2_000, 500),
        ])
        mockedGetSessionMeta.mockImplementation(async (filePath: string) => makeSessionMeta({
          sessionId: filePath.split("/").at(-1)!.replace(".jsonl", ""),
          version: "", gitBranch: "main", model: "claude", slug: "", cwd: "/code",
          firstUserMessage: "hello", lastUserMessage: "bye", timestamp: "", turnCount: 1, lineCount: 2,
        }))
        mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
        mocks.archived.set("newest-archived", NOW + 5_000)
        const handler = getRouteHandler(handlers, "/api/active-sessions")
        const { req, res, next } = createMockReqRes("GET", "?archived=include&perProject=2&limit=2")

        await handler(req, res, next)

        const response = JSON.parse(res._getData())
        expect(response.map((s: { sessionId: string }) => s.sessionId)).toEqual([
          "first", "second", "newest-archived",
        ])
      })

      describe("per-project cap", () => {
        function listProjects(counts: Record<string, number>) {
          mocks.listTopLevelSessions.claude.mockResolvedValue(
            Object.entries(counts).flatMap(([dirName, count], projectIndex) =>
              Array.from({ length: count }, (_, i) =>
                // Project "proj-a" is the busiest and newest; the others are older.
                claudeFile(dirName, `${dirName}-${i}.jsonl`, NOW - projectIndex * 1_000_000 - i * 1_000, 500))),
          )
          mockedGetSessionMeta.mockImplementation(async (filePath: string) => makeSessionMeta({
            sessionId: filePath.split("/").at(-1)!.replace(".jsonl", ""),
            version: "", gitBranch: "main", model: "claude", slug: "", cwd: "/code",
            firstUserMessage: "hello", lastUserMessage: "bye", timestamp: "", turnCount: 1, lineCount: 2,
          }))
          mockedProjectDirToReadableName.mockReturnValue({ path: "/proj/a", shortName: "a" })
        }
        const idsOf = (res: { _getData(): string }) =>
          JSON.parse(res._getData()).map((s: { sessionId: string }) => s.sessionId) as string[]

        it("pages past the first project window without repeating the first row", async () => {
          listProjects({ "proj-a": 5, "proj-b": 1 })
          const handler = getRouteHandler(handlers, "/api/active-sessions")
          const { req, res, next } = createMockReqRes("GET", "?project=proj-a&limit=2&offset=2")
          await handler(req, res, next)
          expect(idsOf(res)).toEqual(["proj-a-2", "proj-a-3"])
          expect(res._getHeaders()["X-Cogpit-Next-Offset"]).toBe("4")
        })

        it("continues across projects after the first history page", async () => {
          listProjects({ "proj-a": 3, "proj-b": 1 })
          const handler = getRouteHandler(handlers, "/api/active-sessions")
          const { req, res, next } = createMockReqRes("GET", "?limit=2&offset=2")
          await handler(req, res, next)
          expect(idsOf(res)).toEqual(["proj-a-2", "proj-b-0"])
          expect(res._getHeaders()["X-Cogpit-Next-Offset"]).toBeUndefined()
        })

        it("fills the list with a lone busy project's sessions up to the limit", async () => {
          listProjects({ "proj-a": 30 })
          const handler = getRouteHandler(handlers, "/api/active-sessions")
          const { req, res, next } = createMockReqRes("GET", "/")

          await handler(req, res, next)

          expect(idsOf(res)).toHaveLength(30)
        })

        it("still reserves room for every project before topping up from the busy one", async () => {
          listProjects({ "proj-a": 60, "proj-b": 2 })
          const handler = getRouteHandler(handlers, "/api/active-sessions")
          const { req, res, next } = createMockReqRes("GET", "/")

          await handler(req, res, next)

          const ids = idsOf(res)
          expect(ids).toHaveLength(50)
          expect(ids).toContain("proj-b-0")
          expect(ids).toContain("proj-b-1")
        })

        it("keeps an explicit perProject a hard cap", async () => {
          listProjects({ "proj-a": 30 })
          const handler = getRouteHandler(handlers, "/api/active-sessions")
          const { req, res, next } = createMockReqRes("GET", "?perProject=10")

          await handler(req, res, next)

          expect(idsOf(res)).toHaveLength(10)
        })
      })

      it("brings back a session written well after it was archived", async () => {
        listTwoSessions()
        // Archived ten minutes before its last write: the session was resumed.
        mocks.archived.set("archived", NOW - 60_000 - 10 * 60_000)
        const handler = getRouteHandler(handlers, "/api/active-sessions")
        const { req, res, next } = createMockReqRes("GET", "/")

        await handler(req, res, next)

        const response = JSON.parse(res._getData())
        expect(response.map((s: { sessionId: string }) => s.sessionId)).toEqual(["kept", "archived"])
        expect(response[1]).not.toHaveProperty("archived")
        expect(res._getHeaders()["X-Cogpit-Archived-Count"]).toBe("0")
        expect(mocks.setSessionsArchived).toHaveBeenCalledWith(["archived"], false)
      })
    })
  })

  // ── GET /api/find-session/:sessionId ──────────────────────────────────

  describe("GET /api/find-session/:sessionId", () => {
    it("calls next for non-GET methods", async () => {
      const handler = getRouteHandler(handlers, "/api/find-session/")
      const { req, res, next } = createMockReqRes("POST", "abc-123")
      await handler(req, res, next)
      expect(next).toHaveBeenCalled()
    })

    it("answers with the owning store's address for the found transcript", async () => {
      const handler = getRouteHandler(handlers, "/api/find-session/")
      const { req, res, next } = createMockReqRes("GET", "abc-123")
      mockedFindJsonlPath.mockResolvedValueOnce("/tmp/test-projects/proj-b/abc-123.jsonl")
      mocks.sessionAddress.claude.mockResolvedValueOnce({ dirName: "proj-b", fileName: "abc-123.jsonl" })

      await handler(req, res, next)

      expect(mocks.sessionAddress.claude).toHaveBeenCalledWith("/tmp/test-projects/proj-b/abc-123.jsonl")
      expect(JSON.parse(res._getData())).toEqual({ dirName: "proj-b", fileName: "abc-123.jsonl" })
    })

    it("asks the store whose root holds the transcript", async () => {
      const handler = getRouteHandler(handlers, "/api/find-session/")
      const { req, res, next } = createMockReqRes("GET", COPILOT_SESSION_ID)
      const filePath = `/tmp/copilot-sessions/${COPILOT_SESSION_ID}/events.jsonl`
      mockedFindJsonlPath.mockResolvedValueOnce(filePath)
      mocks.sessionAddress.copilot.mockResolvedValueOnce({
        dirName: copilotDirName("/code/copilot"),
        fileName: `${COPILOT_SESSION_ID}/events.jsonl`,
      })

      await handler(req, res, next)

      expect(mocks.sessionAddress.copilot).toHaveBeenCalledWith(filePath)
      expect(mocks.sessionAddress.claude).not.toHaveBeenCalled()
      expect(JSON.parse(res._getData())).toEqual({
        dirName: copilotDirName("/code/copilot"),
        fileName: `${COPILOT_SESSION_ID}/events.jsonl`,
      })
    })

    it("returns 404 when session not found", async () => {
      const handler = getRouteHandler(handlers, "/api/find-session/")
      const { req, res, next } = createMockReqRes("GET", "nonexistent")
      mockedFindJsonlPath.mockResolvedValueOnce(null)

      await handler(req, res, next)

      expect(res._getStatus()).toBe(404)
    })

    it("returns 500 on lookup errors", async () => {
      const handler = getRouteHandler(handlers, "/api/find-session/")
      const { req, res, next } = createMockReqRes("GET", "abc-123")
      mockedFindJsonlPath.mockRejectedValueOnce(new Error("ENOENT"))

      await handler(req, res, next)

      expect(res._getStatus()).toBe(500)
    })

    it("calls next when URL has multiple path segments", async () => {
      const handler = getRouteHandler(handlers, "/api/find-session/")
      const { req, res, next } = createMockReqRes("GET", "abc/extra")
      await handler(req, res, next)
      expect(next).toHaveBeenCalled()
    })
  })
})
