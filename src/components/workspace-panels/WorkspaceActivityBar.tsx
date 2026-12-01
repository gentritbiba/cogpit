import { useEffect, useState, type ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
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
  /** Pinned to the rail's bottom: what belongs to the app rather than a panel. */
  footer?: ReactNode
  /** Names under the icons, for a rail with few buttons. */
  labelled?: boolean
}

export interface WorkspaceActivityAction {
  id: string
  title: string
  /** Shorter than the title, for under the icon. */
  label?: string
  icon: LucideIcon
  active: boolean
  onSelect: () => void
}

function ActivityBarButton({
  title,
  label,
  icon: Icon,
  active,
  onClick,
  children,
}: {
  title: string
  label?: string
  icon: LucideIcon
  active: boolean
  onClick: () => void
  children?: ReactNode
}) {
  if (label) {
    return (
      <button
        type="button"
        aria-label={title}
        aria-pressed={active}
        onClick={onClick}
        className={cn(
          "relative flex w-full flex-col items-center gap-1 rounded-lg py-2 text-[11px] leading-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
          active ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
        )}
      >
        <span className="relative">
          <Icon className="size-[18px]" aria-hidden />
          {children}
        </span>
        <span className="max-w-full truncate px-0.5">{label}</span>
      </button>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={title}
            aria-pressed={active}
            onClick={onClick}
            className={cn(
              "relative rounded-md",
              active
                ? "bg-sidebar-primary text-sidebar-primary-foreground hover:bg-sidebar-primary/90 hover:text-sidebar-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          />
        )}
      >
        <Icon data-icon="inline-start" />
        {children}
      </TooltipTrigger>
      <TooltipContent side="left">{title}</TooltipContent>
    </Tooltip>
  )
}

export function availableWorkspacePanels(
  panels: readonly RegisteredWorkspacePanel[],
  context: WorkspacePanelContext,
): RegisteredWorkspacePanel[] {
  return panels.filter((panel) => panel.when?.(context) ?? true)
}

export function WorkspaceActivityBar({
  panels,
  context,
  activePanelId,
  onTogglePanel,
  actions = [],
  footer,
  labelled = false,
}: WorkspaceActivityBarProps) {
  const available = availableWorkspacePanels(panels, context)
  if (available.length === 0 && actions.length === 0 && !footer) return null

  return (
    <aside
      aria-label="Workspace panels"
      className={cn(
        "electron-no-drag flex shrink-0 flex-col items-center gap-1 border-l bg-sidebar py-2 text-sidebar-foreground",
        labelled ? "w-[5.25rem] px-1.5" : "w-11",
      )}
    >
      {actions.map((action) => (
        <ActivityBarButton
          key={action.id}
          title={action.title}
          label={labelled ? action.label ?? action.title : undefined}
          icon={action.icon}
          active={action.active}
          onClick={action.onSelect}
        />
      ))}

      {!labelled && actions.length > 0 && available.length > 0 && (
        <div aria-hidden className="my-1 h-px w-6 bg-sidebar-border" />
      )}

      {available.map((panel) => {
        const active = panel.id === activePanelId
        const badge = panel.badge?.(context)
        const Indicator = panel.indicator
        return (
          <ActivityBarButton
            key={panel.id}
            title={panel.title}
            label={labelled ? panel.title : undefined}
            icon={panel.icon}
            active={active}
            onClick={() => onTogglePanel(panel.id)}
          >
            {Indicator ? (
              <Indicator {...panel.indicatorProps} context={context} active={active} />
            ) : badge !== null && badge !== undefined && (
              <Badge className="absolute -right-1 -top-1 min-w-4 px-1 text-[9px]" variant="secondary">
                {badge}
              </Badge>
            )}
          </ActivityBarButton>
        )
      })}

      {footer && (
        <div className="mt-auto flex flex-col items-center gap-1 text-muted-foreground">{footer}</div>
      )}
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
