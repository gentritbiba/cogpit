import { lazy, Suspense, useState, type MutableRefObject, type ReactNode } from "react"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ProjectPicker } from "@/components/home/HomeComposer"
import { dirNameToPath, projectName } from "@/lib/format"
import { SessionBrowser } from "@/components/session-browser"
import { Spinner } from "@/components/ui/Spinner"
import { useAppContext } from "@/contexts/AppContext"
import { useSessionControls } from "@/contexts/SessionContext"
import type { HomeModelControls, HomeStart } from "@/components/home/HomeComposer"
import type { EditionMainView } from "@/edition/contract"
import type { PendingSessionInfo, StartInStartFolder } from "@/components/session-browser/types"
import type { useAppHandlers } from "@/hooks/useAppHandlers"
import type { useSessionActions } from "@/hooks/useSessionActions"

const MissionHome = lazy(() => import("@/components/home/MissionHome").then((module) => ({ default: module.MissionHome })))

export function LazyViewFallback({ label }: { label: string }) {
  return (
    <div
      className="motion-enter flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
      role="status"
    >
      <Spinner className="size-4" />
      {label}
    </div>
  )
}

type ShellActions = Pick<
  ReturnType<typeof useSessionActions>,
  "handleDashboardSelect"
>

type ShellHandlers = Pick<
  ReturnType<typeof useAppHandlers>,
  "handleDuplicateSessionByPath" | "handleDeleteSession"
>

interface ShellNavigation {
  actions: ShellActions
  handlers: ShellHandlers
  creatingSession: boolean
  pendingSession: PendingSessionInfo | null
  onStartNewSession: (dirName: string, cwd?: string) => void
  /** Start a session and send its first message in one step. */
  onStartNewSessionWith: HomeStart["onStart"]
  /** The model and effort a session started from the home uses. */
  newSessionModel: HomeModelControls
  onStartNewFolder: (cwd: string) => void
  onStartInStartFolder: StartInStartFolder
  onSelectProject: (dirName: string | null) => void
  liveSessionsRefreshRef: MutableRefObject<(() => void) | null>
  onPrefetchSession: (dirName: string, fileName: string) => void
}

interface PrimarySessionBrowserProps {
  navigation: ShellNavigation
  mobile?: boolean
  historyProject?: string | null
  externalSearch?: string
  headerActions?: ReactNode
}

/** Canonical primary session navigation shared by desktop and mobile shells. */
export function PrimarySessionBrowser({
  navigation,
  mobile = false,
  historyProject,
  externalSearch,
  headerActions,
}: PrimarySessionBrowserProps) {
  const { sessionSource, actions } = useSessionControls()
  const { config } = useAppContext()
  const activeSessionKey = sessionSource
    ? `${sessionSource.dirName}/${sessionSource.fileName}`
    : null

  return (
    <SessionBrowser
      activeSessionKey={activeSessionKey}
      onSelectSession={navigation.actions.handleDashboardSelect}
      onOpenQuoteSource={actions.handleOpenQuoteSource}
      onNewSession={navigation.onStartNewSession}
      onNewFolder={navigation.onStartNewFolder}
      onNewInStartFolder={navigation.onStartInStartFolder}
      defaultAgentKind={config.defaultAgentKind}
      creatingSession={navigation.creatingSession}
      pendingSession={navigation.pendingSession}
      onDuplicateSession={navigation.handlers.handleDuplicateSessionByPath}
      onDeleteSession={navigation.handlers.handleDeleteSession}
      liveSessionsRefreshRef={navigation.liveSessionsRefreshRef}
      onPrefetchSession={navigation.onPrefetchSession}
      isMobile={mobile}
      historyProject={historyProject} externalSearch={externalSearch}
      headerActions={headerActions}
    />
  )
}

export function MissionControlView({ navigation, pendingComposer }: { navigation: ShellNavigation; pendingComposer?: ReactNode }) {
  const { state, config } = useAppContext()
  const [browsing, setBrowsing] = useState(false)
  const dir = state.pendingDirName
  const cwd = state.pendingCwd ?? (dir ? dirNameToPath(dir) : undefined)
  const scoped = pendingComposer && dir ? (
    <section aria-label="Start a session" className="flex flex-col gap-2">
      <div>
        <ProjectPicker defaultAgentKind={config.defaultAgentKind} project={{ dirName: dir, cwd, name: cwd ? projectName(cwd) : dir }}
          onChoose={navigation.onStartNewSession} onChooseFolder={navigation.onStartNewFolder} anyListed primary={false} />
      </div>
      {pendingComposer}
    </section>
  ) : null
  return (
    <Suspense fallback={<LazyViewFallback label="Loading Home…" />}>
      <div className="motion-session-enter flex min-h-0 flex-1 flex-col">
        {browsing || state.dashboardProject ? (
          <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col px-4 pt-10">
            <div className="mb-2">
              <Button variant="ghost" size="sm" onClick={() => { navigation.onSelectProject(null); setBrowsing(false) }}>
                <ArrowLeft data-icon="inline-start" /> Back to Home
              </Button>
            </div>
            <div className="min-h-0 flex-1">
              <PrimarySessionBrowser navigation={navigation} historyProject={state.dashboardProject ?? null} />
            </div>
          </div>
        ) : (
          <MissionHome
            onOpenSession={navigation.actions.handleDashboardSelect}
            searchResults={(query) => <PrimarySessionBrowser navigation={navigation} historyProject={null} externalSearch={query} />}
            onBrowseProjects={() => setBrowsing(true)}
            scopedComposer={scoped}
            start={{ defaultAgentKind: config.defaultAgentKind, model: navigation.newSessionModel, onStart: navigation.onStartNewSessionWith }}
            freshInstall={config.freshInstall}
          />
        )}
      </div>
    </Suspense>
  )
}

/** A main view core or an edition registers, shared by desktop and mobile shells. Callers check it is available. */
export function ExtensionMainView({ view, onClose }: { view: EditionMainView; onClose: () => void }) {
  const { Component } = view
  return (
    <Suspense fallback={<LazyViewFallback label={`Loading ${view.label}…`} />}>
      <div className="motion-session-enter flex min-h-0 flex-1 flex-col">
        <Component onClose={onClose} />
      </div>
    </Suspense>
  )
}
