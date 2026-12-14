import { useEffect, useState, type ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Ellipsis } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { BUILT_IN_WORKSPACE_PANEL_IDS as ids } from "@/plugins/builtInPanelIds"
import { cn } from "@/lib/utils"
import type {
  RegisteredWorkspacePanel,
  WorkspacePanelContext,
} from "@/plugin-api"

interface WorkspaceActivityBarProps {
  panels: readonly RegisteredWorkspacePanel[]
  context: WorkspacePanelContext
  activePanelId: string | null
  onTogglePanel: (panelId: string) => void
  actions?: readonly WorkspaceActivityAction[]
  sidebarControl?: ReactNode
  sessionHeader?: ReactNode
  /** App-wide controls at the end of the header. */
  footer?: ReactNode
}

export interface WorkspaceActivityAction {
  id: string
  title: string
  icon: LucideIcon
  active: boolean
  onSelect: () => void
}

export function availableWorkspacePanels(
  panels: readonly RegisteredWorkspacePanel[],
  context: WorkspacePanelContext,
): RegisteredWorkspacePanel[] {
  return panels.filter((panel) => panel.when?.(context) ?? true)
}

export function WorkspaceActivityBar({
  panels, context, activePanelId, onTogglePanel, actions = [], footer, sidebarControl, sessionHeader,
}: WorkspaceActivityBarProps) {
  const available = availableWorkspacePanels(panels, context)
  const home = actions.find((action) => action.id === "mission-control")
  const destinations = actions.filter((action) => action !== home)
  const tools = available.filter((panel) => panel.id !== ids.browser && panel.id !== ids.crew)
  const browser = available.find((panel) => panel.id === ids.browser)
  const BrowserIndicator = browser?.indicator
  const crew = available.find((panel) => panel.id === ids.crew)
  const CrewIndicator = crew?.indicator
  if (!available.length && !actions.length && !footer && !sessionHeader && !sidebarControl) return null
  return (
    <aside aria-label="Workspace panels" className="electron-drag window-inset-start window-inset-end flex h-10 shrink-0 items-center gap-0.5 border-b bg-canvas px-2">
      {sidebarControl}
      {home && <Button aria-label="Home" title="Home" className="electron-no-drag shrink-0 text-muted-foreground hover:text-foreground" size="sm" variant="ghost" aria-pressed={home.active} onClick={home.onSelect}>
        <home.icon data-icon="inline-start" /><span className="hidden lg:inline">Home</span>
      </Button>}
      {sidebarControl && <span aria-hidden className="mx-1.5 h-4 w-px shrink-0 bg-border" />}
      {sessionHeader ?? <div className="flex-1" />}
      <div className="electron-no-drag flex items-center gap-0.5">
        {crew && context.crew && (
          <Button
            className="relative"
            size="icon-sm"
            variant={activePanelId === crew.id ? "secondary" : "ghost"}
            aria-label={crew.title}
            title={crew.title}
            aria-pressed={activePanelId === crew.id}
            onClick={() => onTogglePanel(crew.id)}
          >
            <crew.icon aria-hidden="true" />
            {CrewIndicator && <CrewIndicator {...crew.indicatorProps} context={context} active={activePanelId === crew.id} />}
          </Button>
        )}
        {browser && (
          <Button
            size="sm"
            variant={activePanelId === browser.id ? "secondary" : "ghost"}
            aria-label={browser.title}
            title={browser.title}
            aria-pressed={activePanelId === browser.id}
            className="relative max-xl:size-8 max-xl:px-0"
            onClick={() => onTogglePanel(browser.id)}
          >
            <browser.icon data-icon="inline-start" /><span className="hidden xl:inline">{browser.title}</span>
            {BrowserIndicator && <BrowserIndicator {...browser.indicatorProps} context={context} active={activePanelId === browser.id} />}
          </Button>
        )}
        {(tools.length > 0 || destinations.length > 0) && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="Tools" title="Tools" />}>
              <Ellipsis />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuGroup>
                <DropdownMenuLabel>Tools</DropdownMenuLabel>
                {tools.map((panel) => (
                  <DropdownMenuItem key={panel.id} onClick={() => onTogglePanel(panel.id)}>
                    <panel.icon />{panel.title}
                    {activePanelId === panel.id && <span className="ml-auto text-xs">Close</span>}
                  </DropdownMenuItem>
                ))}
                {destinations.map((action) => (
                  <DropdownMenuItem key={action.id} onClick={action.onSelect}>
                    <action.icon />{action.title}
                    {action.active && <span className="ml-auto text-xs">Close</span>}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {footer && <div className="electron-no-drag flex items-center gap-0.5 border-l pl-1 text-muted-foreground">{footer}</div>}
    </aside>
  )
}

interface WorkspacePanelHostProps {
  panels: readonly RegisteredWorkspacePanel[]
  context: WorkspacePanelContext
  activePanelId: string
  onClosePanel: () => void
  active?: boolean
}

export function WorkspacePanelHost({
  panels,
  context,
  activePanelId,
  onClosePanel,
  active: hostActive = true,
}: WorkspacePanelHostProps) {
  const [visited, setVisited] = useState(() => new Set([activePanelId]))

  useEffect(() => {
    setVisited((current) => {
      if (current.has(activePanelId)) return current
      const next = new Set(current)
      next.add(activePanelId)
      return next
    })
  }, [activePanelId])

  return (
    <div className="relative h-full min-h-0 overflow-hidden bg-canvas">
      {panels.map((panel) => {
        const selected = panel.id === activePanelId
        const active = selected && hostActive
        if (!selected && (!panel.keepAlive || !visited.has(panel.id))) return null
        const Panel = panel.component
        return (
          <div
            key={panel.id}
            className={cn("absolute inset-0 min-h-0", !active && "hidden")}
            aria-hidden={!active}
          >
            <Panel
              {...panel.componentProps}
              context={context}
              active={active}
              closePanel={onClosePanel}
            />
          </div>
        )
      })}
    </div>
  )
}
