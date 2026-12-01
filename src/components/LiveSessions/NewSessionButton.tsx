import { useEffect, useRef, useState } from "react"
import { ChevronDown, Loader2, Plus } from "lucide-react"

import { ProjectSwitcherList, useProjectList } from "@/components/ProjectSwitcherList"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { AgentKind } from "@/lib/agents"
import { fetchStartFolder } from "@/lib/folders"
import { shortcutLabel } from "@/lib/keybindings"

/** The project New session starts in at once. */
export interface NewSessionProject {
  dirName: string
  cwd?: string
  label: string
}

interface NewSessionButtonProps {
  /** Null while no project is known: the server's starting folder is used, or the picker asks. */
  project: NewSessionProject | null
  /** What is open now: opening anything else meanwhile drops a start still looking for its folder. */
  place?: string | null
  onNewSession: (dirName: string, cwd?: string) => void
  onNewFolder: (cwd: string) => void
  defaultAgentKind: AgentKind
  creatingSession?: boolean
  /** The project picker's open state, held by the list so its empty state can open it too. */
  pickerOpen: boolean
  onPickerOpenChange: (open: boolean) => void
}

/**
 * The sidebar's New session control: one click starts in the project at hand,
 * and the arrow beside it offers every other project, newest first, with the
 * folder browser at its foot.
 */
export function NewSessionButton({
  project,
  place = null,
  onNewSession,
  onNewFolder,
  defaultAgentKind,
  creatingSession,
  pickerOpen,
  onPickerOpenChange,
}: NewSessionButtonProps) {
  const projects = useProjectList(pickerOpen)
  const placeNow = useRef(place)
  useEffect(() => { placeNow.current = place }, [place])
  const [finding, setFinding] = useState(false)
  const busy = creatingSession || finding

  async function start(): Promise<void> {
    if (project) {
      onNewSession(project.dirName, project.cwd)
      return
    }
    setFinding(true)
    const folder = await fetchStartFolder().catch(() => null).finally(() => setFinding(false))
    if (placeNow.current !== place) return
    if (folder) onNewFolder(folder)
    else onPickerOpenChange(true)
  }
  const choose = (begin: () => void) => {
    onPickerOpenChange(false)
    begin()
  }

  return (
    <div className="flex items-center gap-px">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="min-w-0 flex-1 justify-start rounded-r-none"
        disabled={busy}
        onClick={() => void start()}
        title={`${project ? `New session in ${project.label}` : "Start a new session"} (${shortcutLabel("newSession")})`}
      >
        {busy ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <Plus data-icon="inline-start" />}
        New session
      </Button>
      <Popover open={pickerOpen} onOpenChange={onPickerOpenChange}>
        <PopoverTrigger
          render={<Button type="button" variant="secondary" size="icon-sm" className="shrink-0 rounded-l-none" />}
          disabled={busy}
          aria-label="New session in another folder"
          title="New session in another folder"
        >
          <ChevronDown data-icon="icon" />
        </PopoverTrigger>
        <PopoverContent align="end" className="w-96 max-w-[calc(100vw-2rem)] p-0">
          <ProjectSwitcherList
            projects={projects}
            defaultAgentKind={defaultAgentKind}
            onNewSession={(dirName, cwd) => choose(() => onNewSession(dirName, cwd))}
            onNewFolder={(cwd) => choose(() => onNewFolder(cwd))}
          />
        </PopoverContent>
      </Popover>
    </div>
  )
}
