import { WorktreeStartupStatus } from "@/components/WorktreeStartupStatus"
import { lazy, Suspense, useState, type ReactNode } from "react"
import { TerminalSquare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ChatArea } from "@/components/ChatArea"
import { DeviceSwitcher } from "@/components/DeviceSwitcher"
import { AgentCheckHost } from "@/components/AgentCheck/AgentCheckHost"
import { FolderBrowserHost } from "@/components/FolderBrowserHost"
import { MobileNav } from "@/components/MobileNav"
import type { MobileTab } from "@/hooks/useSessionState"
import { SessionInfoBar } from "@/components/SessionInfoBar"
import { UpdatesMenu } from "@/components/UpdatesMenu"
import { useAppContext } from "@/contexts/AppContext"
import { useOpenSession, useSessionControls } from "@/contexts/SessionContext"
import { useEditionUi } from "@/edition/hooks"
import { useMainView } from "@/hooks/useMainViews"
import { useSwipeNavigation } from "@/hooks/useSwipeNavigation"
import { useCan } from "@/hooks/useCapability"
import { hapticLight } from "@/lib/haptics"
import { cn } from "@/lib/utils"
import type { MobileAppShellProps } from "./mobileTypes"
import { adjacentMobileTab, MOBILE_TAB_ORDER } from "./mobileView"
import { MobileWorkspace } from "./MobileWorkspace"
import { NewSessionHeadline } from "./NewSessionHero"
import {
  ExtensionMainView,
  PrimarySessionBrowser,
  MissionControlView,
} from "./SharedAppViews"

const MobileFileChanges = lazy(() => import("@/components/MobileFileChanges").then((module) => ({ default: module.MobileFileChanges })))

/** Mobile-only application composition: tab navigation, content, and overlays. */
export function MobileAppShell({
  navigation,
  sessionView,
  project,
  chrome,
}: MobileAppShellProps) {
  const { state, config } = useAppContext()
  const hasSession = useOpenSession((open) => open !== null)
  const [searchOpen, setSearchOpen] = useState(false)
  const { AccountControl } = useEditionUi()
  const extensionView = useMainView(state.mainView === "extension" ? state.extensionViewId : null)
  // Workspace panels, and main views that ask for it, scroll sideways themselves.
  const swipeLocked = state.mobileTab === "workspace" || extensionView?.locksSwipe === true

  const swipeRef = useSwipeNavigation<HTMLElement>({
    onSwipeLeft: () => {
      if (swipeLocked) return
      const nextTab = adjacentMobileTab(MOBILE_TAB_ORDER, state.mobileTab, 1)
      if (nextTab) {
        hapticLight()
        navigation.actions.handleMobileTabChange(nextTab)
      }
    },
    onSwipeRight: () => {
      if (swipeLocked) return
      const nextTab = adjacentMobileTab(MOBILE_TAB_ORDER, state.mobileTab, -1)
      if (nextTab) {
        hapticLight()
        navigation.actions.handleMobileTabChange(nextTab)
      }
    },
  })

  const headerAccessory = (
    <div className="ml-auto flex items-center gap-1 empty:hidden">
      <UpdatesMenu side="bottom" className="size-10" />
      {AccountControl && (
        <AccountControl
          mobile
          onLogout={chrome.onLogout}
          onOpenMainView={navigation.panels.openMainView}
        />
      )}
    </div>
  )

  const changeTab = (tab: MobileTab): void => {
    setSearchOpen(false)
    if (extensionView) navigation.panels.closeMainView()
    navigation.actions.handleMobileTabChange(tab)
  }

  return (
    <div className="flex h-dvh flex-col bg-canvas text-foreground">
      {chrome.backgroundServers}
      {!(state.mobileTab === "chat" && hasSession) && (
        <div className="motion-slide-down-in flex h-12 shrink-0 items-center border-b bg-background px-2">
          <DeviceSwitcher compact />
          {headerAccessory}
        </div>
      )}
      <main ref={swipeRef} className="app-view-transition relative flex flex-1 min-h-0 overflow-hidden">
        {state.mobileTab === "sessions" && (
          <PrimarySessionBrowser navigation={navigation} mobile />
        )}

        <div
          aria-hidden={state.mobileTab !== "chat"}
          inert={state.mobileTab !== "chat"}
          className={cn("absolute inset-0 flex min-h-0 min-w-0 flex-col", state.mobileTab !== "chat" && "invisible pointer-events-none")}
        >
          <MobileChat
            navigation={navigation}
            sessionView={sessionView}
            project={project}
            chrome={chrome}
            headerAccessory={headerAccessory}
            searchOpen={searchOpen}
            onSearchOpenChange={setSearchOpen}
          />
        </div>

        <div
          aria-hidden={state.mobileTab !== "workspace"}
          inert={state.mobileTab !== "workspace"}
          className={cn("absolute inset-0 flex min-h-0 min-w-0 flex-col", state.mobileTab !== "workspace" && "hidden")}
        >
          <MobileWorkspace navigation={navigation} sessionView={sessionView} project={project} chrome={chrome} active={state.mobileTab === "workspace"} />
        </div>

        {extensionView && (
          <div className="absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col bg-canvas">
            <ExtensionMainView view={extensionView} onClose={navigation.panels.closeMainView} />
          </div>
        )}
      </main>

      {chrome.workflowsPanel}

      <MobileNav
        activeTab={state.mobileTab}
        onTabChange={changeTab}
      />

      {chrome.undoDialog}
      {chrome.branchModal}
      <FolderBrowserHost
        onNewSession={navigation.onStartNewSession}
        onNewFolder={navigation.onStartNewFolder}
        defaultAgentKind={config.defaultAgentKind}
      />
      <AgentCheckHost />
      {hasSession && project.hasFileChanges && (
        <OpenSessionFileChanges open={chrome.fileChangesOpen} onClose={() => chrome.onFileChangesOpenChange(false)} />
      )}
    </div>
  )
}

/** Reads the session itself, so only the sheet follows the stream. */
function OpenSessionFileChanges({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { state } = useAppContext()
  const session = useOpenSession((current) => current)
  if (!session) return null
  return (
    <Suspense fallback={null}>
      <MobileFileChanges open={open} onClose={onClose} session={session} sessionChangeKey={state.sessionChangeKey} />
    </Suspense>
  )
}

interface MobileChatProps extends MobileAppShellProps {
  headerAccessory: ReactNode
  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
}

function MobileChat({
  navigation, sessionView, project, chrome, headerAccessory, searchOpen, onSearchOpenChange,
}: MobileChatProps) {
  const can = useCan()
  const { state, config } = useAppContext()
  const { isSubAgentView } = useSessionControls()
  const hasSession = useOpenSession((open) => open !== null)

  return (
    <>
      {hasSession ? (
        <div className="flex flex-1 min-h-0 flex-col">
          {sessionView.teamMembersBar}
          <SessionInfoBar
            headerAccessory={headerAccessory}
            creatingSession={navigation.creatingSession}
            onNewSession={navigation.onStartNewSession}
            onDuplicateSession={navigation.handlers.handleDuplicateSession}
            onBackToMain={isSubAgentView ? sessionView.onBackToMain : undefined}
            onShowFileChanges={() => chrome.onFileChangesOpenChange(true)}
            hasFileChanges={project.hasFileChanges}
            onShowWorkflows={sessionView.onShowWorkflows}
            workflowCount={sessionView.workflowCount}
            onSearch={() => onSearchOpenChange(true)}
            expandAll={state.expandAll}
            onToggleExpandAll={sessionView.onToggleExpandAll}
          />
          <ChatArea
            searchInputRef={sessionView.searchInputRef}
            hasMore={sessionView.hasMoreTurns}
            isLoadingOlder={sessionView.isLoadingOlderTurns}
            onLoadMore={sessionView.onLoadMoreTurns}
            mobileSearchOpen={searchOpen}
            onMobileSearchClose={() => onSearchOpenChange(false)}
          />
        </div>
      ) : state.pendingDirName ? (
        <div className="flex flex-1 min-h-0 flex-col">
          {sessionView.pendingTurns.length > 0 ? (
            <div className="flex-1 overflow-y-auto px-1 py-3">
              {sessionView.pendingTurns}
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4">
              <NewSessionHeadline
                projectPath={sessionView.pendingPath ?? null}
                switcher={{
                  onNewSession: navigation.onStartNewSession,
                  onNewFolder: navigation.onStartNewFolder,
                  defaultAgentKind: config.defaultAgentKind,
                }}
              />
              {can("terminal") && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={project.onOpenTerminal}
                >
                  <TerminalSquare data-icon="inline-start" />
                  Terminal
                </Button>
              )}
            </div>
          )}
        </div>
      ) : (
        <MissionControlView navigation={navigation} />
      )}
      <div className="shrink-0">
        {chrome.processPanel}
        {(hasSession || state.pendingDirName) && (
          <>
            {sessionView.todoProgress}
            {!hasSession && <WorktreeStartupStatus projectCwd={sessionView.pendingPath} />}
            {hasSession ? sessionView.activeComposer : sessionView.pendingComposer}
          </>
        )}
      </div>
    </>
  )
}
