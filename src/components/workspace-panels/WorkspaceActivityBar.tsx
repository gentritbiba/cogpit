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

const primary = new Map<string, string>([
  [ids.fileChanges, "Changes"], [ids.browser, "Browser"], [ids.projectFiles, "Files"],
])

export function WorkspaceActivityBar({
  panels, context, activePanelId, onTogglePanel, actions = [], footer,
}: WorkspaceActivityBarProps) {
  const available = availableWorkspacePanels(panels, context)
  const home = actions.find((action) => action.id === "mission-control")
  const destinations = actions.filter((action) => action !== home)
  const tools = available.filter((panel) => !primary.has(panel.id) && panel.id !== ids.crew)
  const crew = available.find((panel) => panel.id === ids.crew)
  if (!available.length && !actions.length && !footer) return null
  return (
    <aside aria-label="Workspace panels" className="electron-drag window-inset-start flex h-11 shrink-0 items-center gap-1 border-b bg-canvas px-3">
      {home && <Button className="electron-no-drag" size="sm" variant="ghost" aria-pressed={home.active} onClick={home.onSelect}>
        <home.icon data-icon="inline-start" />Home
      </Button>}
      {crew && context.crew && (
        <Button className="electron-no-drag min-w-0" size="sm" variant="ghost" aria-pressed={activePanelId === crew.id} onClick={() => onTogglePanel(crew.id)}>
          <crew.icon data-icon="inline-start" />
          <span className="truncate">Crew · {context.crew.size} <span className="hidden lg:inline"> · {context.crew.working} running</span>
            {context.crew.needsYou > 0 && <span className="text-warning"> · {context.crew.needsYou} blocked</span>}
          </span>
        </Button>
      )}
      <div className="flex-1" />
      <div className="electron-no-drag flex items-center gap-0.5">
        {Array.from(primary, ([id, label]) => {
          const panel = available.find((entry) => entry.id === id)
          if (!panel) return null
          const Indicator = panel.indicator
          return <Button key={id} size="sm" variant={activePanelId === id ? "secondary" : "ghost"}
            aria-label={panel.title} title={panel.title} aria-pressed={activePanelId === id}
            className="relative" onClick={() => onTogglePanel(id)}>
            <panel.icon data-icon="inline-start" /><span className="hidden lg:inline">{label}</span>
            {Indicator && <Indicator {...panel.indicatorProps} context={context} active={activePanelId === id} />}
          </Button>
        })}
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
