import { isRecord } from "../../../shared/objects"
import { openOwnerOnlyStore } from "../../lib/ownerOnlyStore"
import { createSnapshotWriter } from "../../lib/snapshotWriter"
import { sameOwner } from "./owners"
import type { CredentialOwner, UpstreamTool, VaultConnector } from "./types"

/**
 * The tools each service last listed (`tools.json`), so an agent can be handed
 * them before its person has signed in. Nothing secret, and only a cache: a
 * file that cannot be read starts it empty. Where a list depends on who asks,
 * what one person's login got is theirs alone and stays out of the file.
 */

const FILE_NAME = "tools.json"

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/

/** A listed tool without `_meta`, or null when no agent could call it. */
export function upstreamTool(listed: unknown): UpstreamTool | null {
  if (!isRecord(listed)) return null
  const { name, title, description, inputSchema, outputSchema, annotations } = listed
  if (typeof name !== "string" || !TOOL_NAME.test(name) || !isRecord(inputSchema)) return null
  return {
    name,
    ...(typeof title === "string" && { title }),
    ...(typeof description === "string" && { description }),
    inputSchema,
    ...(isRecord(outputSchema) && { outputSchema }),
    ...(isRecord(annotations) && { annotations }),
  }
}

interface ToolList {
  connectorId: string
  url: string
  /** Asked with a login, so it may not be what another would get. */
  login: boolean
  tools: UpstreamTool[]
}

interface OwnToolList extends Omit<ToolList, "login"> {
  owner: CredentialOwner
}

type ListedConnector = Pick<VaultConnector, "id" | "sameTools">

export interface ToolLists {
  open(): Promise<void>
  close(): Promise<void>
  /** What the service at this address last listed, as far as `owner` may know; null when it never did. */
  get(connector: ListedConnector, url: string, owner: CredentialOwner | null): UpstreamTool[] | null
  /** `owner` is whose login asked, null without one. */
  set(connector: ListedConnector, url: string, owner: CredentialOwner | null, tools: UpstreamTool[]): void
  forget(connectorId: string): void
  /** Drop what only the owners of these logins knew. */
  forgetOwn(matches: (login: { connectorId: string; owner: CredentialOwner }) => boolean): void
}

function listKey({ connectorId, url }: Pick<ToolList, "connectorId" | "url">): string {
  return JSON.stringify([connectorId, url])
}

function toolList(entry: unknown): ToolList | null {
  if (!isRecord(entry) || typeof entry.connectorId !== "string" || typeof entry.url !== "string" || !Array.isArray(entry.tools)) return null
  if (typeof entry.login !== "boolean") return null
  const { connectorId, url, login } = entry
  return { connectorId, url, login, tools: entry.tools.flatMap((listed) => upstreamTool(listed) ?? []) }
}

export function createToolLists(dir: string): ToolLists {
  const lists = new Map<string, ToolList>()
  let ownLists: OwnToolList[] = []
  const writer = createSnapshotWriter("connections tool lists", () => JSON.stringify([...lists.values()]), { durable: false })

  return {
    async open() {
      const { raw, ...file } = await openOwnerOnlyStore(dir, FILE_NAME)
      writer.attach(file)
      lists.clear()
      try {
        const entries: unknown = raw === null ? [] : JSON.parse(raw)
        if (!Array.isArray(entries)) throw new Error("it is not a list")
        for (const list of entries.map(toolList)) if (list) lists.set(listKey(list), list)
      } catch (error) {
        console.warn(`[connections] ${file.path} cannot be read; the services are asked for their tools again:`, error)
      }
    },
    async close() {
      await writer.flush()
      writer.attach(null)
    },
    get({ id, sameTools }, url, owner) {
      const own = owner && !sameTools && ownLists.find((list) => list.connectorId === id && list.url === url && sameOwner(list.owner, owner))
      if (own) return own.tools
      const list = lists.get(listKey({ connectorId: id, url }))
      return list && (sameTools || !list.login) ? list.tools : null
    },
    set({ id, sameTools }, url, owner, tools) {
      if (owner && !sameTools) {
        ownLists = ownLists.filter((list) => list.connectorId !== id || list.url !== url || !sameOwner(list.owner, owner))
        ownLists.push({ connectorId: id, url, owner, tools })
        return
      }
      const list: ToolList = { connectorId: id, url, login: owner !== null, tools }
      if (JSON.stringify(lists.get(listKey(list))) === JSON.stringify(list)) return
      lists.set(listKey(list), list)
      void writer.changed()
    },
    forgetOwn(matches) {
      ownLists = ownLists.filter((list) => !matches(list))
    },
    forget(connectorId) {
      ownLists = ownLists.filter((list) => list.connectorId !== connectorId)
      const gone = [...lists].filter(([, list]) => list.connectorId === connectorId)
      if (gone.length === 0) return
      for (const [key] of gone) lists.delete(key)
      void writer.changed()
    },
  }
}
