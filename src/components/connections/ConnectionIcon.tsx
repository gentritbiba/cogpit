import {
  Bug,
  ChartColumn,
  ChartNoAxesCombined,
  Mail,
  MessageSquare,
  NotebookText,
  PenTool,
  Plug,
  Search,
  SquareCheckBig,
  SquareKanban,
  TextSearch,
  Waypoints,
  type LucideIcon,
} from "lucide-react"
import { cn } from "@/lib/utils"

const ICONS: Readonly<Record<string, LucideIcon>> = {
  google: Mail,
  "google-analytics": ChartColumn,
  "google-search-console": Search,
  slack: MessageSquare,
  clickup: SquareCheckBig,
  notion: NotebookText,
  linear: Waypoints,
  atlassian: SquareKanban,
  figma: PenTool,
  "figma-files": PenTool,
  sentry: Bug,
  dataslayer: ChartNoAxesCombined,
  keywordtool: TextSearch,
}

interface ConnectionIconProps {
  presetId: string | null
  size?: "sm" | "default"
  /** Drawn back, for something that is off. */
  muted?: boolean
}

export function ConnectionIcon({ presetId, size = "default", muted = false }: ConnectionIconProps) {
  const Icon = (presetId !== null && ICONS[presetId]) || Plug
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center bg-muted text-foreground/80",
        size === "sm" ? "size-7 rounded-md [&_svg]:size-3.5" : "size-9 rounded-lg [&_svg]:size-4.5",
        muted && "text-muted-foreground/60",
      )}
    >
      <Icon />
    </span>
  )
}
