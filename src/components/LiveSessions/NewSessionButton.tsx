import { useState } from "react"
import { ChevronDown, Loader2, Plus } from "lucide-react"

import { ProjectSwitcherList, useProjectList } from "@/components/ProjectSwitcherList"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { StartInStartFolder } from "@/components/session-browser/types"
import type { AgentKind } from "@/lib/agents"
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
  onNewSession: (dirName: string, cwd?: string) => void
  onNewFolder: (cwd: string) => void
  onNewInStartFolder?: StartInStartFolder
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
  onNewSession,
  onNewFolder,
  onNewInStartFolder,
  defaultAgentKind,
  creatingSession,
  pickerOpen,
  onPickerOpenChange,
}: NewSessionButtonProps) {
  const projects = useProjectList(pickerOpen)
  const [finding, setFinding] = useState(false)
  const busy = creatingSession || finding

  async function start(): Promise<void> {
    if (project) {
      onNewSession(project.dirName, project.cwd)
      return
    }
    setFinding(true)
    const outcome = await (onNewInStartFolder?.() ?? Promise.resolve("none")).finally(() => setFinding(false))
    if (outcome === "none") onPickerOpenChange(true)
  }
  const choose = (begin: () => void) => {
    onPickerOpenChange(false)
    begin()
  }

  return (
    <div className="ml-1 flex shrink-0 items-center rounded-md border bg-background shadow-xs">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 gap-1 rounded-r-none px-2 text-xs"
        aria-label="New session"
        disabled={busy}
        onClick={() => void start()}
        title={`${project ? `New session in ${project.label}` : "Start a new session"} (${shortcutLabel("newSession")})`}
      >
        {busy ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <Plus data-icon="inline-start" />}
        New
      </Button>
      <Popover open={pickerOpen} onOpenChange={onPickerOpenChange}>
        <PopoverTrigger
          render={<Button type="button" variant="ghost" size="icon-sm" className="h-7 w-6 shrink-0 rounded-l-none border-l text-muted-foreground" />}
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
