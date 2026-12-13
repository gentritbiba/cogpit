import { createContext, useContext, type ReactNode, type RefObject } from "react"
import type { BgAgent } from "@/hooks/useBackgroundAgents"
import type { useWorktrees } from "@/hooks/useWorktrees"
import type { BuiltInEditorRequest } from "@/lib/fileOpener"
import type { ProjectPromptContext } from "@/plugin-api"
import type { ComposerAttachment, ComposerContextItem } from "../../../shared/session/composerContext"
import type { WorktreeSessionRef } from "../../../shared/contracts/worktrees"

export interface BuiltInPanelServices {
  projectFilesRoot: string | null
  projectFilesRequest: BuiltInEditorRequest | null
  backgroundAgents: BgAgent[]
  searchInputRef: RefObject<HTMLInputElement | null>
  addProjectContext: (context: ProjectPromptContext) => void
  /** Add typed context, with the images it brings, to the composer; returns why it could not, or null. */
  addComposerContext: (item: ComposerContextItem, attachments?: ComposerAttachment[]) => string | null
  jumpToTurn: (turnIndex: number, toolCallId?: string) => void
  toggleServer: (id: string, outputPath: string, title: string) => void
  serversChanged: (servers: { id: string; outputPath: string; title: string }[]) => void
  loadSession: (dirName: string, fileName: string) => void
  worktrees: Pick<ReturnType<typeof useWorktrees>, "worktrees" | "loading" | "refetch">
  worktreeDirName: string | null
  openWorktreeSession: (session: WorktreeSessionRef) => void
}

const Context = createContext<BuiltInPanelServices | null>(null)

export function BuiltInPanelServicesProvider({
  value,
  children,
}: {
  value: BuiltInPanelServices
  children: ReactNode
}) {
  return <Context.Provider value={value}>{children}</Context.Provider>
}

export function useOptionalPanelServices() {
  return useContext(Context)
}

export function useBuiltInPanelServices(): BuiltInPanelServices {
  const value = useContext(Context)
  if (!value) throw new Error("Built-in workspace panel services are unavailable")
  return value
}
