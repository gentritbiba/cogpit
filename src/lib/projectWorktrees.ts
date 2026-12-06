import { agentKindForDirName, projectDirNameFor } from "@/lib/agents"
import { parseWorktreePath } from "@/lib/format"
import { instanceDirName, splitInstanceDirName } from "../../shared/session/instances"

type WithWorktrees<T> = T & { worktrees: T[] }

function normalizePath(path: string): string {
  return path.replace(/[\\/]+$/, "") || path
}

/**
 * Worktree projects folded under the checkout they were cut from, so a list
 * of projects shows each repository once. Order is kept, and a worktree whose
 * checkout is not listed stays top-level rather than disappearing.
 */
export function nestWorktreeProjects<T extends { path: string }>(projects: readonly T[]): Array<WithWorktrees<T>> {
  const entries = projects.map((project): WithWorktrees<T> => ({ ...project, worktrees: [] }))
  const parents = new Map<string, WithWorktrees<T>>()
  for (const entry of entries) {
    const key = normalizePath(entry.path)
    if (!parseWorktreePath(entry.path) && !parents.has(key)) parents.set(key, entry)
  }
  return entries.filter((entry, index) => {
    const worktree = parseWorktreePath(entry.path)
    const parent = worktree && parents.get(normalizePath(worktree.parentPath))
    if (!parent) return true
    parent.worktrees.push(projects[index])
    return false
  })
}

/** The project a session in `cwd` belongs to: its own folder, or the checkout its worktree was cut from. */
export function checkoutOf(dirName: string, cwd: string): { dirName: string; cwd: string } {
  const worktree = parseWorktreePath(cwd)
  if (!worktree) return { dirName, cwd }
  const checkout = projectDirNameFor(agentKindForDirName(dirName), worktree.parentPath)
  return { dirName: instanceDirName(splitInstanceDirName(dirName).instanceId, checkout), cwd: worktree.parentPath }
}

/**
 * One entry per folder, however many agents have worked in it: the newest
 * agent's, counting every agent's sessions. A folder under an account of its
 * own stays apart, because where it starts is the point of it.
 */
export function mergeProjectsByFolder<T extends { path: string; dirName: string; sessionCount: number; lastModified: string | null }>(projects: readonly T[]): T[] {
  const folders = new Map<string, T>()
  for (const project of projects) {
    const key = `${splitInstanceDirName(project.dirName).instanceId}:${normalizePath(project.path)}`
    const listed = folders.get(key)
    if (!listed) {
      folders.set(key, project)
      continue
    }
    const newest = (project.lastModified ?? "") > (listed.lastModified ?? "") ? project : listed
    folders.set(key, { ...newest, sessionCount: listed.sessionCount + project.sessionCount })
  }
  return [...folders.values()]
}
