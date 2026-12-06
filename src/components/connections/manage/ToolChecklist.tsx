import { useId, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { FieldDescription } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { ConnectorTool, ConnectorToolsResponse } from "../../../../shared/contracts/connections"
import { PanelError, PanelLoading } from "@/components/shared/PanelStatus"
import { useJsonResource } from "@/hooks/useJsonResource"
import { connectorToolsPath } from "../api"

const FILTER_FROM = 10

function toolId(tool: ConnectorTool): string {
  return `${tool.service}/${tool.name}`
}

interface ToolChecklistProps {
  connectorId: string
  services: readonly { slug: string; label: string }[]
  selected: readonly string[]
  onChange: (tools: string[]) => void
}

export function ToolChecklist({ connectorId, services, selected, onChange }: ToolChecklistProps) {
  const id = useId()
  const { data, error, refresh } = useJsonResource<ConnectorToolsResponse>(connectorToolsPath(connectorId))
  const [filter, setFilter] = useState("")

  if (error && !data) return <PanelError title="Tools could not load" message={error} onRetry={refresh} />
  if (!data) return <PanelLoading label="Loading tools…" />
  if (data.tools.length === 0) {
    return (
      <FieldDescription>
        The tools are not known yet. Once someone has connected, they are listed here.
      </FieldDescription>
    )
  }

  const query = filter.trim().toLowerCase()
  const shown = data.tools.filter((tool) =>
    !query || `${tool.name} ${tool.title ?? ""} ${tool.description ?? ""}`.toLowerCase().includes(query))
  const chosen = new Set(selected)
  const labelOf = new Map(services.map(({ slug, label }) => [slug, label]))

  function toggle(tool: string, on: boolean) {
    onChange(on ? [...selected, tool] : selected.filter((other) => other !== tool))
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        {data.tools.length >= FILTER_FROM && (
          <Input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Find a tool"
            aria-label="Find a tool"
          />
        )}
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
          {data.tools.filter((tool) => chosen.has(toolId(tool))).length} of {data.tools.length}
        </span>
        <Button type="button" variant="ghost" size="xs" onClick={() => onChange(data.tools.map(toolId))}>All</Button>
        <Button type="button" variant="ghost" size="xs" onClick={() => onChange([])}>None</Button>
      </div>
      <ul aria-label="Tools" className="max-h-64 divide-y overflow-y-auto rounded-lg border">
        {shown.map((tool) => {
          const key = toolId(tool)
          return (
            <li key={key}>
              <label htmlFor={`${id}-${key}`} className="flex cursor-pointer items-start gap-2.5 px-3 py-2 hover:bg-accent/50">
                <Checkbox
                  id={`${id}-${key}`}
                  className="mt-0.5"
                  checked={chosen.has(key)}
                  onCheckedChange={(checked) => toggle(key, checked === true)}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm">{tool.title ?? tool.name}</span>
                  {tool.description && (
                    <span className="line-clamp-1 text-xs text-muted-foreground" title={tool.description}>
                      {tool.description}
                    </span>
                  )}
                </span>
                {services.length > 1 && (
                  <span className="shrink-0 text-xs text-muted-foreground">{labelOf.get(tool.service) ?? tool.service}</span>
                )}
                {!tool.readOnly && <Badge variant="outline" className="shrink-0">Makes changes</Badge>}
              </label>
            </li>
          )
        })}
        {shown.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">No tool matches.</li>}
      </ul>
    </div>
  )
}
