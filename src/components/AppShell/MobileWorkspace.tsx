import { lazy, Suspense, useCallback, useState } from "react"
import { useOpenSessionCrew } from "@/hooks/useOpenSessionCrew"
import { LayoutGrid, Puzzle, SlidersHorizontal } from "lucide-react"
import { useAppContext } from "@/contexts/AppContext"
import { useOpenSession, useSessionControls } from "@/contexts/SessionContext"
import { BuiltInPanelServicesProvider } from "@/components/workspace-panels/BuiltInPanelServices"
import { MobileWorkspacePanels } from "@/components/workspace-panels/MobileWorkspacePanels"
import { StatusPanelProvider } from "@/components/board/StatusPanelContext"
import { ViewPanelProvider } from "@/components/views/ViewPanelContext"
import { BUILT_IN_WORKSPACE_PANEL_IDS } from "@/plugins/builtInPanelIds"
import type { WorkspacePanelContext } from "@/plugin-api"
import { useRuntimePlugins } from "@/plugins/useRuntimePlugins"
import { RuntimePluginContributions } from "@/plugins/RuntimePluginContributions"
import { useRuntimeWorkspacePanels } from "@/plugins/runtimeWorkspacePanels"
import { canonicalPluginPanelId, resolvePluginPanelPreference } from "@/plugins/panelAliases"
import { useCapability } from "@/hooks/useCapability"
import { useCoreMainViews } from "@/hooks/useMainViews"
import { projectContextItem } from "./desktopView"
import type { ComposerAttachment, ComposerContextItem } from "../../../shared/session/composerContext"
import { LazyViewFallback, MissionControlView } from "./SharedAppViews"
import type { MobileAppShellProps } from "./mobileTypes"

const PluginsDialog = lazy(() => import("@/plugins/PluginsDialog").then((module) => ({ default: module.PluginsDialog })))
const ConfigBrowser = lazy(() => import("@/components/ConfigBrowser").then((module) => ({ default: module.ConfigBrowser })))

export function MobileWorkspace({ navigation, sessionView, project, active }: MobileAppShellProps & { active: boolean }) {
  const { state } = useAppContext()
  const { sessionSource } = useSessionControls()
  const sessionId = useOpenSession((open) => open?.sessionId ?? null)
  const openCrew = useOpenSessionCrew(sessionId)
  const canAccessHostFiles = useCapability("hostFiles")
  const canUseBrowser = useCapability("browser")
  const canConfigure = useCapability("configWrite")
  const coreViews = useCoreMainViews()
  const [pluginsOpen, setPluginsOpen] = useState(() => new URLSearchParams(window.location.search).get("pluginSafeMode") === "1")
  const [pluginSettingsId, setPluginSettingsId] = useState<string>()
  const openPluginSettings = useCallback((pluginId: string) => { setPluginSettingsId(pluginId); setPluginsOpen(true) }, [])
  const runtimePlugins = useRuntimePlugins(canConfigure)
  const workspacePanels = useRuntimeWorkspacePanels({ ...runtimePlugins, projectPath: project.currentCwd ?? null, openSettings: openPluginSettings })
  const [utility, setUtility] = useState<"mission" | "config" | null>(null)
  const { panels } = navigation
  const selectedUtility = panels.activeWorkspacePanel === null ? utility : null
  const worktreeDirName = sessionSource?.dirName ?? state.pendingDirName ?? state.dashboardProject

  function closePanel() {
    setUtility(null)
    panels.closeWorkspacePanel()
  }

  function openUtility(value: "mission" | "config") {
    panels.closeWorkspacePanel()
    setUtility(value)
  }

  function addComposerContext(item: ComposerContextItem, attachments?: ComposerAttachment[]): string | null {
    const input = sessionView.chatInputRef.current
    if (!input) return "Open a session or start a new one to add context"
    const refusal = input.addContext(item, attachments)
    navigation.actions.handleMobileTabChange("chat")
    return refusal
  }

  function composePrompt(text: string) {
    const input = sessionView.chatInputRef.current
    const current = input?.getText().trimEnd() ?? ""
    input?.setText(current ? `${current}\n\n${text}\n` : `${text}\n`)
    navigation.actions.handleMobileTabChange("chat")
    requestAnimationFrame(() => input?.focus())
  }

  const context: WorkspacePanelContext = {
    sessionId,
    sessionAddress: sessionSource ? { dirName: sessionSource.dirName, fileName: sessionSource.fileName } : null,
    sessionChangeKey: state.sessionChangeKey,
    projectPath: project.currentCwd ?? null,
    hasFileChanges: project.hasFileChanges,
    canAccessHostFiles,
    canUseBrowser,
    supportsWorktrees: project.supportsWorktrees,
    openSession: navigation.handlers.handleLoadSessionScrollAware,
    composePrompt,
    addFileContext: (value) => {
      const item = projectContextItem(value)
      return item ? addComposerContext(item) : "The reference has no text to add"
    },
    crew: openCrew,
  }

  return (
    <RuntimePluginContributions runtime={runtimePlugins} workspacePath={project.currentCwd ?? null}>
    <BuiltInPanelServicesProvider value={{
      projectFilesRoot: project.projectFilesRoot ?? project.currentCwd ?? null,
      projectFilesRequest: project.projectFilesRequest,
      backgroundAgents: project.backgroundAgents,
      searchInputRef: sessionView.searchInputRef,
      addProjectContext: (value) => {
        const item = projectContextItem(value)
        if (!item) return composePrompt(`@${value.path}`)
        sessionView.chatInputRef.current?.addContext(item)
        navigation.actions.handleMobileTabChange("chat")
      },
      addComposerContext,
      jumpToTurn: navigation.handlers.handleMobileJumpToTurn,
      toggleServer: (...args) => {
        project.processPanel.handleToggleServer(...args)
        navigation.actions.handleMobileTabChange("chat")
      },
      serversChanged: project.processPanel.handleServersChanged,
      loadSession: navigation.handlers.handleLoadSessionScrollAware,
      worktrees: project.worktrees,
      worktreeDirName,
      openWorktreeSession: (session) => {
        navigation.actions.handleDashboardSelect(session.dirName, `${session.sessionId}.jsonl`)
      },
    }}>
      <ViewPanelProvider
        shown={active && canonicalPluginPanelId(panels.activeWorkspacePanel) === BUILT_IN_WORKSPACE_PANEL_IDS.library}
        onReveal={() => panels.openWorkspacePanel(BUILT_IN_WORKSPACE_PANEL_IDS.library)}
      >
      <StatusPanelProvider openSessionId={sessionId} onReveal={() => panels.openWorkspacePanel(BUILT_IN_WORKSPACE_PANEL_IDS.status)}>
      <MobileWorkspacePanels
        panels={workspacePanels}
        context={context}
        activePanelId={resolvePluginPanelPreference(panels.activeWorkspacePanel, workspacePanels)?.id ?? panels.activeWorkspacePanel}
        active={active}
        onSelectPanel={(id) => { setUtility(null); panels.openWorkspacePanel(id) }}
        onClosePanel={closePanel}
        actions={[
          ...(canConfigure ? [{ id: "plugins", title: "Plugins", icon: Puzzle, active: false, onSelect: () => setPluginsOpen(true) }] : []),
          { id: "mission", title: "Mission Control", icon: LayoutGrid, active: selectedUtility === "mission", onSelect: () => openUtility("mission") },
          ...coreViews.map((view) => ({ id: `main-view-${view.id}`, title: view.label, icon: view.icon, active: false, onSelect: () => panels.openMainView(view.id) })),
          ...(canConfigure ? [{ id: "config", title: "Agent files", icon: SlidersHorizontal, active: selectedUtility === "config", onSelect: () => openUtility("config") }] : []),
        ]}
        actionContent={selectedUtility === "mission" ? (
          <div className="flex h-full min-h-0 flex-col"><MissionControlView navigation={navigation} /></div>
        ) : selectedUtility === "config" && canConfigure ? (
          <Suspense fallback={<LazyViewFallback label="Loading configuration…" />}>
            <div className="flex h-full min-h-0"><ConfigBrowser projectPath={project.currentCwd ?? null} initialFilePath={state.configFilePath} /></div>
          </Suspense>
        ) : null}
      />
      </StatusPanelProvider>
      </ViewPanelProvider>
      {pluginsOpen && canConfigure && <Suspense fallback={null}>
        <PluginsDialog client={runtimePlugins.client} state={runtimePlugins} currentPath={project.currentCwd ?? null} initialPluginId={pluginSettingsId}
          onClose={() => { setPluginsOpen(false); setPluginSettingsId(undefined) }} />
      </Suspense>}
    </BuiltInPanelServicesProvider>
    </RuntimePluginContributions>
  )
}
