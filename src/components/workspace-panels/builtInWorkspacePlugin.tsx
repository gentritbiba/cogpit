import { lazy, Suspense, useEffect, useState } from "react"
import { CalendarClock, FileCode2, FolderTree, GitBranch, Globe, Library, ListChecks, Network, PanelRight, ScreenShare } from "lucide-react"
import { FileChangesPanel } from "@/components/FileChangesPanel"
import { StatsPanel } from "@/components/StatsPanel"
import { needsYouCount } from "@/components/board/boardView"
import { Spinner } from "@/components/ui/Spinner"
import { useSessionBoards } from "@/hooks/useSessionBoards"
import {
  definePlugin,
  type WorkspacePanelIndicatorProps,
  type WorkspacePanelProps,
} from "@/plugin-api"
import { BUILT_IN_PLUGIN_ID } from "@/plugins/builtInPanelIds"
import { useOpenSession } from "@/contexts/SessionContext"
import { latestBrowserActivity } from "../../../shared/session/browserActivity"
import type { SessionView } from "../../../shared/session/sessionDigest"
import { useBuiltInPanelServices } from "./BuiltInPanelServices"

/** How long the rail keeps marking the icon after the agent's last browser call. */
const BROWSING_MS = 10_000

const ProjectFilesPanel = lazy(() =>
  import("@/components/ProjectFilesPanel").then((module) => ({ default: module.ProjectFilesPanel })),
)
const WorktreePanel = lazy(() =>
  import("@/components/WorktreePanel").then((module) => ({ default: module.WorktreePanel })),
)
const CrewPanel = lazy(() =>
  import("@/components/crew/CrewPanel").then((module) => ({ default: module.CrewPanel })),
)
const StatusPanel = lazy(() =>
  import("@/components/board/StatusPanel").then((module) => ({ default: module.StatusPanel })),
)
const BrowserPanel = lazy(() =>
  import("@/components/BrowserPanel").then((module) => ({ default: module.BrowserPanel })),
)
const ScreenPanel = lazy(() =>
  import("@/components/ScreenPanel").then((module) => ({ default: module.ScreenPanel })),
)
const LibraryPanel = lazy(() =>
  import("@/components/library/LibraryPanel").then((module) => ({ default: module.LibraryPanel })),
)
const AutomationsPanel = lazy(() =>
  import("@/components/AutomationsPanel").then((module) => ({ default: module.AutomationsPanel })),
)

function PanelFallback() {
  return (
    <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
      <Spinner />
      Loading panel…
    </div>
  )
}

function ProjectFilesWorkspacePanel({ context, closePanel }: WorkspacePanelProps) {
  const services = useBuiltInPanelServices()
  const root = services.projectFilesRoot ?? context.projectPath
  if (!root) return null
  return (
    <Suspense fallback={<PanelFallback />}>
      <ProjectFilesPanel
        key={root}
        cwd={root}
        onClose={closePanel}
        onAddToPrompt={services.addProjectContext}
        openRequest={services.projectFilesRequest}
      />
    </Suspense>
  )
}

function FileChangesWorkspacePanel({ context }: WorkspacePanelProps) {
  const session = useOpenSession((open) => open)
  if (!session) return null
  return (
    <FileChangesPanel
      session={session}
      sessionChangeKey={context.sessionChangeKey}
    />
  )
}

function SessionInfoWorkspacePanel() {
  const services = useBuiltInPanelServices()
  return (
    <StatsPanel
      onJumpToTurn={services.jumpToTurn}
      onToggleServer={services.toggleServer}
      onServersChanged={services.serversChanged}
      searchInputRef={services.searchInputRef}
      onLoadSession={services.loadSession}
      backgroundAgents={services.backgroundAgents}
    />
  )
}

function BrowserWorkspacePanel(props: WorkspacePanelProps) {
  const services = useBuiltInPanelServices()
  return (
    <Suspense fallback={<PanelFallback />}>
      <BrowserPanel {...props} onAnnotate={props.context.composePrompt ? (item, image) => services.addComposerContext(item, [image]) : undefined} />
    </Suspense>
  )
}

function ScreenWorkspacePanel(props: WorkspacePanelProps) {
  return <Suspense fallback={<PanelFallback />}><ScreenPanel {...props} /></Suspense>
}

function browserActivityAt(open: SessionView | null): number {
  return Date.parse(latestBrowserActivity(open)?.timestamp ?? "")
}

/**
 * A dot on the rail while the agent is driving a browser, so the panel is
 * worth opening. One timeout, armed for the moment the last call goes stale —
 * a new call re-arms it, and a session that never browses schedules nothing.
 */
function BrowserActivityIndicator() {
  const [, expire] = useState(0)
  const at = useOpenSession(browserActivityAt)

  useEffect(() => {
    const remaining = at + BROWSING_MS - Date.now()
    if (Number.isNaN(remaining) || remaining <= 0) return
    const timer = setTimeout(() => expire((tick) => tick + 1), remaining)
    return () => clearTimeout(timer)
  }, [at])

  if (Number.isNaN(at) || Date.now() - at >= BROWSING_MS) return null
  return (
    <span
      role="status"
      aria-label="The agent is using the browser"
      className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-emerald-500"
    />
  )
}

function StatusWorkspacePanel(props: WorkspacePanelProps) {
  return <Suspense fallback={<PanelFallback />}><StatusPanel {...props} /></Suspense>
}

/** A dot on the rail while a status in the open session's crew says something waits on the user. */
function StatusIndicator({ context }: WorkspacePanelIndicatorProps) {
  const boards = useSessionBoards()
  const rootId = context.crew?.rootId ?? context.sessionId
  const waiting = [...boards.values()].some((board) => board.rootId === rootId && needsYouCount(board) > 0)
  if (!waiting) return null
  return (
    <span
      role="status"
      aria-label="A status says something waits on you"
      className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-warning"
    />
  )
}

function CrewWorkspacePanel(props: WorkspacePanelProps) {
  return (
    <Suspense fallback={<PanelFallback />}>
      <CrewPanel {...props} />
    </Suspense>
  )
}

/**
 * The crew on the rail: how many members wait on the user, or a dot while
 * any of them works. Nothing when the crew is idle.
 */
function CrewIndicator({ context }: WorkspacePanelIndicatorProps) {
  const crew = context.crew
  if (!crew) return null
  if (crew.needsYou > 0) {
    return (
      <span
        role="status"
        aria-label={`${crew.needsYou} ${crew.needsYou === 1 ? "session needs" : "sessions need"} you`}
        className="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-warning px-1 text-[9px] font-semibold text-warning-foreground"
      >
        {crew.needsYou}
      </span>
    )
  }
  if (crew.working === 0) return null
  return (
    <span
      role="status"
      aria-label={`${crew.working} ${crew.working === 1 ? "session" : "sessions"} working`}
      className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-success ring-2 ring-success/30"
    />
  )
}

function WorktreesWorkspacePanel({ closePanel }: WorkspacePanelProps) {
  const services = useBuiltInPanelServices()
  return (
    <Suspense fallback={<PanelFallback />}>
      <WorktreePanel
        worktrees={services.worktrees.worktrees}
        loading={services.worktrees.loading}
        dirName={services.worktreeDirName}
        onRefetch={services.worktrees.refetch}
        onOpenSession={services.openWorktreeSession}
        onClose={closePanel}
      />
    </Suspense>
  )
}

function LibraryWorkspacePanel(props: WorkspacePanelProps) {
  return <Suspense fallback={<PanelFallback />}><LibraryPanel {...props} /></Suspense>
}

function AutomationsWorkspacePanel(props: WorkspacePanelProps) {
  return <Suspense fallback={<PanelFallback />}><AutomationsPanel {...props} /></Suspense>
}

export const builtInWorkspacePlugin = definePlugin({
  id: BUILT_IN_PLUGIN_ID,
  workspacePanels: [
    {
      id: "crew",
      title: "Crew",
      icon: Network,
      component: CrewWorkspacePanel,
      indicator: CrewIndicator,
      order: 1,
      defaultSize: "30%",
      minSize: "340px",
      maxSize: "60%",
      when: (context) => Boolean(context.crew),
    },
    {
      id: "status",
      title: "Status",
      icon: ListChecks,
      component: StatusWorkspacePanel,
      indicator: StatusIndicator,
      order: 2,
      defaultSize: "30%",
      minSize: "320px",
      maxSize: "60%",
    },
    {
      id: "worktrees",
      title: "Worktrees",
      icon: GitBranch,
      component: WorktreesWorkspacePanel,
      order: 5,
      defaultSize: "36%",
      minSize: "320px",
      when: (context) => context.supportsWorktrees === true,
    },
    {
      id: "project-files",
      title: "Project files",
      icon: FolderTree,
      component: ProjectFilesWorkspacePanel,
      order: 10,
      defaultSize: "55%",
      minSize: "340px",
      maxSize: "75%",
      keepAlive: true,
      when: (context) => context.canAccessHostFiles && context.projectPath !== null,
    },
    {
      id: "browser",
      title: "Browser",
      icon: Globe,
      component: BrowserWorkspacePanel,
      indicator: BrowserActivityIndicator,
      order: 15,
      defaultSize: "46%",
      minSize: "360px",
      maxSize: "75%",
      keepAlive: true,
      when: (context) => context.canUseBrowser,
    },
    {
      id: "screen",
      title: "Screen",
      icon: ScreenShare,
      component: ScreenWorkspacePanel,
      order: 16,
      defaultSize: "50%",
      minSize: "360px",
      maxSize: "80%",
      keepAlive: true,
      // The screen is its administrator's; the panel itself says so to anyone else who opens it.
      when: (context) => context.canAccessHostFiles,
    },
    {
      id: "library",
      title: "Library",
      icon: Library,
      component: LibraryWorkspacePanel,
      order: 17,
      defaultSize: "46%",
      minSize: "340px",
      maxSize: "75%",
      keepAlive: true,
    },
    {
      id: "file-changes",
      title: "File changes",
      icon: FileCode2,
      component: FileChangesWorkspacePanel,
      order: 20,
      defaultSize: "36%",
      minSize: "320px",
      when: (context) => context.canAccessHostFiles && context.hasFileChanges && context.sessionId !== null,
    },
    {
      id: "automations",
      title: "Scheduled tasks",
      icon: CalendarClock,
      component: AutomationsWorkspacePanel,
      order: 25,
      defaultSize: "38%",
      minSize: "340px",
      when: (context) => context.canAccessHostFiles,
    },
    {
      id: "session-info",
      title: "Session details",
      icon: PanelRight,
      component: SessionInfoWorkspacePanel,
      order: 30,
      defaultSize: "36%",
      minSize: "320px",
      when: (context) => context.sessionId !== null,
    },
  ],
})
