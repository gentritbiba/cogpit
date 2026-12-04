import type { IncomingMessage, ServerResponse } from "node:http"
import { posix } from "node:path"
import type { NextFn } from "../http"

/**
 * The files connections keep, which a static file server must never hand out
 * should they sit under what it serves, such as a checkout an earlier dev
 * shell kept them in. Matched on the decoded path, in any case, under any
 * prefix such as Vite's `/@fs/`. API paths are the routes' own.
 */
const STORAGE = /(^|\/)connections\/(vault|connections\.json|connection-sessions\.json|connections-owner\.json|connections\.lock)(\/|$)/

/** The same files for a file server's own deny list, such as Vite's `server.fs.deny`, matched on the file it resolved. */
export const CONNECTIONS_STORAGE_GLOBS = [
  "**/connections/vault/**",
  "**/connections/connections.json",
  "**/connections/connection-sessions.json",
  "**/connections/connections-owner.json",
]

export function isConnectionsStoragePath(url: string): boolean {
  let path: string
  try {
    // As a file server resolves it: `//` and dot segments name the same file.
    path = posix.normalize(decodeURIComponent(url.split(/[?#]/)[0]!).replaceAll("\\", "/")).toLowerCase()
  } catch {
    return true
  }
  return !path.startsWith("/api/") && STORAGE.test(path)
}

/** Answers 404 for anything `isConnectionsStoragePath` names, before a static file server sees it. */
export function hideConnectionsStorage(req: IncomingMessage, res: ServerResponse, next: NextFn): void {
  if (!isConnectionsStoragePath(req.url || "/")) return next()
  res.statusCode = 404
  res.setHeader("Content-Type", "text/plain; charset=utf-8")
  res.end("Not found")
}
