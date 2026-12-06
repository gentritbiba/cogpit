import { getShareWithHash } from "../share/registry"
import { connectionsDirectory } from "./directory"

/** Who besides `userId` can see a session, not counting those who can see every one. */
export interface SessionAudience {
  names: string[]
  /** Open to anyone with its link. */
  link: boolean
  /** Everyone counted, as `recordConsent` keeps them. */
  seenBy: string[]
}

export async function audienceBeside(sessionId: string, userId: string): Promise<SessionAudience | null> {
  const directory = connectionsDirectory()
  const others = othersIn(await directory.viewers(sessionId), userId)
  const link = getShareWithHash(sessionId) !== undefined
  if (others.length === 0 && !link) return null
  return { names: others.map((id) => directory.nameOf(id)), link, seenBy: [...others, ...(link ? ["link"] : [])] }
}

function othersIn(viewers: readonly string[], userId: string): string[] {
  const directory = connectionsDirectory()
  return [...new Set(viewers)].filter((id) => id !== userId && directory.person(id) !== null)
}

/** The same people as far as what is already known tells, at once and without reading a transcript. */
export function seenBeside(sessionId: string, userId: string): string[] {
  return [...othersIn(connectionsDirectory().knownViewers(sessionId), userId), ...(getShareWithHash(sessionId) === undefined ? [] : ["link"])]
}

function listed(names: readonly string[]): string {
  if (names.length <= 2) return names.join(" and ")
  return `${names.length} people`
}

/** The people who can see a session, as the start of a sentence. */
export function audienceSentence({ names, link }: SessionAudience): string {
  if (names.length === 0) return "Anyone with its link can see this session."
  const who = `${listed(names)}${link ? " and anyone with its link" : ""}`
  return `${who} can see this session.`
}
