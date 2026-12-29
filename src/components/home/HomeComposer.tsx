import { useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react"
import { ArrowUp, ChevronDown, FolderOpen } from "lucide-react"
import { ChatInputSettings } from "@/components/ChatInput/ChatInputSettings"
import { ImageDropOverlay, ImageNotice, ImageThumbnails } from "@/components/ChatInput/ImageAttachments"
import { useImageUpload } from "@/components/ChatInput/useImageUpload"
import { ProjectFavicon } from "@/components/ProjectFavicon"
import { ProjectSwitcherList, useProjectList, type ProjectSwitcherView } from "@/components/ProjectSwitcherList"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Textarea } from "@/components/ui/textarea"
import { useModelCapabilities } from "@/hooks/useModelCapabilities"
import { agentKindForDirName, projectDirNameFor, type AgentKind } from "@/lib/agents"
import { chooseAgent, noAgentSetUp, useAgentAvailability } from "@/lib/agents/availability"
import { NoAgentReady } from "@/components/AgentSetupHelp"
import { projectName } from "@/lib/format"
import type { PermissionMode } from "@/lib/permissions"
import { AccountPicker } from "../ChatInput/AccountPicker"
import { useAgentAccounts } from "@/hooks/useAgentAccounts"
import { instanceDirName, splitInstanceDirName } from "../../../shared/session/instances"

export interface HomeProject {
  dirName: string
  cwd?: string
  name: string
}

/** The model, effort and access the next session starts with: the app's own selection, shared with the new-session composer. */
export interface HomeModelControls {
  selectedModel: string
  onModelChange: (model: string) => void
  selectedEffort: string
  onEffortChange: (effort: string) => void
  /** The access a new session of that agent starts with unless the home chooses another. */
  permissionModeFor?: (agentKind: AgentKind) => PermissionMode
}

export interface HomeStart {
  defaultAgentKind: AgentKind
  model: HomeModelControls
  /**
   * Start a session in the project and send the message, with any pasted or
   * dropped images, as its first turn, with the access chosen on the home if
   * any. Resolves whether it was sent.
   */
  onStart: (dirName: string, cwd: string | undefined, message: string, images?: Array<{ data: string; mediaType: string }>, permissionMode?: PermissionMode, accountId?: string) => Promise<boolean>
}

/** What a getting-started guide above the composer can show and offer. */
export interface HomeGuideControls {
  project: HomeProject | null
  /** The folder browser's button, for the guide to show in place of the project row's. */
  folderButton: ReactNode
}

/**
 * Where work starts: one box to say what to do, with the folder, access and
 * model as quiet choices inside it. Enter sends the first message, and any
 * images pasted or dropped onto it, straight into a new session; the full
 * composer takes over from there. With `guide`, it renders above the box; with
 * `examples`, each fills it.
 */
export function HomeComposer({
  recent,
  startFolder,
  start,
  guide,
  examples,
}: {
  recent: readonly HomeProject[]
  /** Where someone with no project yet starts. */
  startFolder?: string | null
  start: HomeStart
  guide?: (controls: HomeGuideControls) => ReactNode
  examples?: readonly string[]
}) {
  const [picked, setPicked] = useState<HomeProject | null>(null)
  const [pickedKind, setPickedKind] = useState<AgentKind | null>(null)
  const [text, setText] = useState("")
  // Access chosen here, per agent: a draft for the next session, never the open one's.
  const [accessDraft, setAccessDraft] = useState<Partial<Record<AgentKind, PermissionMode>>>({})
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  const project = picked ?? recent[0] ?? (startFolder ? folderProject(start.defaultAgentKind, startFolder) : null)
  const message = text.trim()
  const availability = useAgentAvailability()
  const { instanceId: projectAccount } = splitInstanceDirName(project?.dirName)
  const [account, setAccount] = useState<{ kind: AgentKind; id: string } | null>(null)
  const projectKind = project ? agentKindForDirName(project.dirName) : start.defaultAgentKind
  // A folder under an account of its own keeps that account's agent.
  const agentKind = projectAccount === "default"
    ? chooseAgent(availability, [pickedKind ?? projectKind, projectKind, start.defaultAgentKind])
    : projectKind
  const { report } = useAgentAccounts(agentKind)
  const instanceId = account?.kind === agentKind ? account.id : projectAccount === "default" ? report?.defaultId ?? "default" : projectAccount
  const noAgent = instanceId === "default" && noAgentSetUp(availability)
  const { imageInput, options: modelOptions } = useModelCapabilities(agentKind, start.model.selectedModel, instanceId)
  const { images, uploading, isDragOver, imageError, hasUnsupportedAttachments, dismissImageError, removeImage, clearImages, handleDragOver, handleDragLeave, handleDrop, handlePaste } = useImageUpload(imageInput)
  const submitting = useRef(false)
  const [starting, setStarting] = useState(false)
  const canStart = !starting && Boolean(project && (message || images.length > 0)) && !noAgent && !uploading && !hasUnsupportedAttachments

  // A model chosen for another agent is not one this agent has.
  const selectedModel = modelOptions.some((option) => option.value === start.model.selectedModel) ? start.model.selectedModel : ""

  const choose = (dirName: string, cwd?: string) => {
    setAccount(null)
    setPicked({ dirName, cwd, name: cwd ? projectName(cwd) : dirName })
    fieldRef.current?.focus()
  }
  const chooseFolder = (cwd: string) => choose(projectDirNameFor(start.defaultAgentKind, cwd), cwd)
  // Sessions reorder as they work, so the project selected when the message was begun is the one it goes to.
  const holdProject = () => {
    if (!picked && project) setPicked(project)
  }
  // The text is the user's work: it stays until the session has it.
  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!project || !canStart || submitting.current) return
    const native = project.cwd && agentKind !== projectKind ? projectDirNameFor(agentKind, project.cwd) : splitInstanceDirName(project.dirName).nativeDirName
    const dirName = instanceDirName(instanceId, native)
    submitting.current = true
    setStarting(true)
    try {
      const sent = await start.onStart(dirName, project.cwd, message, images.length > 0 ? images.map(({ data, mediaType }) => ({ data, mediaType })) : undefined, accessDraft[agentKind], ...(account?.kind === agentKind || report ? [instanceId] : []))
      if (!sent) return
      setText("")
      clearImages()
    } finally {
      submitting.current = false
      setStarting(false)
    }
  }
  const permissionModeFor = start.model.permissionModeFor
  const fill = (example: string) => {
    holdProject()
    setText(example)
    fieldRef.current?.focus()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  const picker = (primary: boolean) => (
    <ProjectPicker
      defaultAgentKind={start.defaultAgentKind}
      project={primary ? null : project}
      onChoose={choose}
      onChooseFolder={chooseFolder}
      anyListed={recent.length > 0}
      primary={primary}
    />
  )

  return (
    <section aria-label="Start a session" className="flex min-w-0 flex-col gap-3">
      {guide?.({ project, folderButton: picker(true) })}
      {noAgent && <NoAgentReady />}
      <form
        onSubmit={submit}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={(event) => { holdProject(); handleDrop(event) }}
        className="relative min-w-0"
      >
        {isDragOver && <ImageDropOverlay />}
        <ImageThumbnails images={images} onRemove={(_, index) => removeImage(index)} />
        <ImageNotice message={imageError} onDismiss={hasUnsupportedAttachments ? undefined : dismissImageError} />
        <div className="flex flex-col rounded-2xl border bg-popover shadow-lg shadow-black/5 transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
          <Textarea
            ref={fieldRef} readOnly={starting}
            autoFocus
            aria-label="First message"
            value={text}
            onChange={(event) => {
              holdProject()
              setText(event.target.value)
            }}
            onPaste={(event) => { holdProject(); handlePaste(event) }}
            onKeyDown={onKeyDown}
            placeholder={project ? "Ask for anything, or describe a task…" : "Choose a folder, then describe the task…"}
            rows={2}
            className="max-h-72 min-h-20 w-full resize-none rounded-none border-0 bg-transparent px-4 pb-1 pt-3.5 text-[15px] shadow-none focus-visible:border-transparent focus-visible:ring-0"
          />
          <div className="flex min-w-0 items-center gap-1 px-2 pb-2">
            {picker(false)}
            <ChatInputSettings
              isNewSession
              agentKind={agentKind}
              onAgentKindChange={projectAccount === "default" ? setPickedKind : undefined}
              instanceId={instanceId}
              accountPicker={<AccountPicker kind={agentKind} report={report} value={instanceId} onChoose={(id) => setAccount({ kind: agentKind, id })} />}
              selectedModel={selectedModel}
              onModelChange={start.model.onModelChange}
              selectedEffort={start.model.selectedEffort}
              onEffortChange={start.model.onEffortChange}
              permissionMode={accessDraft[agentKind] ?? permissionModeFor?.(agentKind)}
              onPermissionModeChange={permissionModeFor && ((mode) => setAccessDraft((draft) => ({ ...draft, [agentKind]: mode })))}
            />
            <Button type="submit" size="icon-sm" className="ml-1 shrink-0 rounded-full" disabled={!canStart} aria-label="Start session" title="Send (Enter)">
              <ArrowUp data-icon="icon" />
            </Button>
          </div>
        </div>
      </form>
      {examples && examples.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Example tasks">
          <span className="text-xs text-muted-foreground">Try:</span>
          {examples.map((example) => (
            <Button key={example} type="button" variant="outline" size="xs" className="rounded-full font-normal text-muted-foreground" onClick={() => fill(example)}>
              {example}
            </Button>
          ))}
        </div>
      )}
    </section>
  )
}

function folderProject(agentKind: AgentKind, cwd: string): HomeProject {
  return { dirName: projectDirNameFor(agentKind, cwd), cwd, name: projectName(cwd) }
}

/**
 * The folder the next session starts in, and every other one: the projects
 * the server knows, with the folder browser behind them. With none yet, it
 * opens straight on the folder browser. It only selects: the message starts
 * the session.
 */
export function ProjectPicker({
  defaultAgentKind,
  project,
  onChoose,
  onChooseFolder,
  anyListed,
  primary,
}: {
  defaultAgentKind: AgentKind
  project: HomeProject | null
  onChoose: (dirName: string, cwd?: string) => void
  onChooseFolder: (cwd: string) => void
  anyListed: boolean
  primary: boolean
}) {
  const [open, setOpen] = useState(false)
  const projects = useProjectList(open)
  const initialView: ProjectSwitcherView = anyListed || project ? "projects" : "folders"
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={primary ? <Button size="xs" /> : <Button type="button" variant="ghost" size="xs" className="max-w-56 shrink-0" />}
        aria-label={project ? `Folder: ${project.name}. Change` : undefined}
        title={project?.cwd}
      >
        {project
          ? <ProjectFavicon projectPath={project.cwd ?? null} fallback={<FolderOpen data-icon="inline-start" aria-hidden="true" />} className="size-3.5" />
          : <FolderOpen data-icon="inline-start" />}
        <span className="truncate">{project ? project.name : "Choose a folder"}</span>
        {!primary && <ChevronDown data-icon="inline-end" className="opacity-60" />}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-96 max-w-[calc(100vw-2rem)] p-0">
        <ProjectSwitcherList
          projects={projects}
          currentPath={project?.cwd}
          defaultAgentKind={defaultAgentKind}
          initialView={initialView}
          selectsOnly
          onNewSession={(dirName, cwd) => { setOpen(false); onChoose(dirName, cwd) }}
          onNewFolder={(cwd) => { setOpen(false); onChooseFolder(cwd) }}
        />
      </PopoverContent>
    </Popover>
  )
}
