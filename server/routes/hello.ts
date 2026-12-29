import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { hostname } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import type { UseFn } from "../http"
import { CONNECTIONS_API } from "../../shared/contracts/connections"
import type { SignInMode } from "../../shared/contracts/identity"
import { getConfig } from "../config"
import { editionModule } from "../edition"
import { getHostTheme } from "../lib/appearance"

export type HubMode = "electron" | "standalone" | "dev"

// ── Module-level identity (computed once per boot) ───────────────────────

const __dirname = fileURLToPath(new URL(".", import.meta.url))

/** App version, read once at module init. Never throws — "unknown" on failure. */
const VERSION: string = (() => {
  // Source builds live at server/routes/hello.ts; the install-free npm bundle
  // lives at dist/cli.js. Support both layouts without baking a version into
  // the server bundle.
  for (const pkgPath of [
    join(__dirname, "../../package.json"),
    join(__dirname, "../package.json"),
  ]) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown }
      if (typeof pkg.version === "string") return pkg.version
    } catch {
      // Try the next supported package layout.
    }
  }
  return "unknown"
})()

/**
 * Random per-boot identifier. The hub uses this to reject a device that is
 * really the hub itself (self-add) — same host reached via a different name.
 */
const INSTANCE_ID: string = randomBytes(8).toString("hex")

export function getAppVersion(): string {
  return VERSION
}

/** This instance's per-boot id, consumed by the hub's self-add check. */
export function getInstanceId(): string {
  return INSTANCE_ID
}

/** Human-facing device name: explicit override wins, else the OS hostname. */
export function getDeviceName(): string {
  return process.env.COGPIT_DEVICE_NAME || hostname()
}

// ── Route ────────────────────────────────────────────────────────────────

/**
 * Registers the public `/api/hello` handshake endpoint. This is intentionally
 * unauthenticated (listed in PUBLIC_PATHS) and exempt from the NOT_CONFIGURED
 * 503 guard so the hub can identify a device before it holds any credentials.
 * The payload never contains filesystem paths or secrets.
 */
export function registerHelloRoutes(use: UseFn, opts: { mode: HubMode }) {
  use("/api/hello", (req, res, next) => {
    if (req.method !== "GET") return next()

    const config = getConfig()
    // Read per request: loadEdition runs during composition, after modules
    // load — a value captured at import time could freeze stale "personal".
    const running = editionModule()
    const signIn: SignInMode = running.auth ? "account" : "password"
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({
      app: "cogpit",
      version: VERSION,
      hubApi: 1,
      // The session endpoints a hub drives remote sessions through.
      sessionApi: 2,
      crewChat: 1,
      // A repeated answer to a question is taken once, by its command id.
      answerReceipts: 1,
      workspaceEnvironment: 1,
      // The /api/screen routes and the /__screen socket.
      screenApi: 1,
      // The connections routes the renderer calls on a machine.
      connectionsApi: CONNECTIONS_API,
      mode: opts.mode,
      edition: running.edition,
      signIn,
      // Lets the renderer show first-time setup instead of a sign-in nobody
      // can pass yet. It only says "this server has no accounts", which the
      // setup carve-out already implies to anyone who can reach the endpoint.
      setupRequired: running.setupRequired(),
      name: getDeviceName(),
      // The machine's theme, so a hub can show it before opening the machine.
      theme: getHostTheme(),
      instanceId: INSTANCE_ID,
      networkAccess: config?.networkAccess ?? false,
      configured: config !== null,
    }))
  })
}
