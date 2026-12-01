import { ChevronDown, Loader2, Plus } from "lucide-react"

import { ProjectSwitcherList, useProjectList } from "@/components/ProjectSwitcherList"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useStartFolder } from "@/hooks/useStartFolder"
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
  defaultAgentKind,
  creatingSession,
  pickerOpen,
  onPickerOpenChange,
}: NewSessionButtonProps) {
  const projects = useProjectList(pickerOpen)
  const startFolder = useStartFolder(project === null)

  function start(): void {
    if (project) onNewSession(project.dirName, project.cwd)
    else if (startFolder) onNewFolder(startFolder)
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
        disabled={creatingSession}
        onClick={start}
        title={`${project ? `New session in ${project.label}` : "Start a new session"} (${shortcutLabel("newSession")})`}
      >
        {creatingSession ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <Plus data-icon="inline-start" />}
        New session
      </Button>
      <Popover open={pickerOpen} onOpenChange={onPickerOpenChange}>
        <PopoverTrigger
          render={<Button type="button" variant="secondary" size="icon-sm" className="shrink-0 rounded-l-none" />}
          disabled={creatingSession}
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
