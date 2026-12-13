import { homedir } from "node:os"
import { basename, join } from "node:path"
import type { Plugin } from "vite"
import { registerApiRoutes } from "./api-routes"
import { getConfiguredEditionValue, getDataRoot, loadConfig, getConfig } from "./config"
import { authMiddleware, devSecurityHeaders, bodySizeLimit } from "./helpers"
import { apiNotFound, requestTargetPath } from "./http"
import { cleanupProcesses } from "./processRegistry"
import { startCore } from "./core"
import { refreshDirs } from "./sessionPaths"
import { describeEditionSuppression, editionAuthz, editionModule, loadEdition } from "./edition"
import { startConnections } from "./connections/lifecycle"
import { CONNECTIONS_STORAGE_GLOBS, hideConnectionsStorage } from "./connections/storageGuard"
import { sha256Hex } from "./lib/sha256"
import { initDeviceRegistry } from "./hub/registry"
import { initShareRegistry } from "./share/registry"
import { allRuntimes } from "./agents/runtimes"
import { initializeAppPlugins } from "./plugins/startup"
import { captureLegacyPluginHost } from "./plugins/legacyHost"
import { beginServerStart } from "./lib/installState"
import { CLICKUP_CONFIG_FILE } from "./lib/clickupConfig"
import { answersUnconfigured } from "./lib/configGuard"
import { disposeHubPluginRelay } from "./hub/pluginRelay"
import { flushSessionCatalog, startSessionCatalogAfterFirstResponse } from "./sessionCatalog"
import { detachFromParentCogpit } from "./lib/parentCogpit"
import { setServerPort } from "./lib/portFile"

/**
 * Where the dev shell keeps connections: never in the checkout, which is its
 * data root and which Vite serves to whoever reaches it. A folder per checkout
 * under ~/.cogpit/dev, outside every root Vite may serve.
 */
export function devConnectionsRoot(checkout: string, home = homedir()): string {
  return join(home, ".cogpit", "dev", `${basename(checkout)}-${sha256Hex(checkout).slice(0, 12)}`)
}

/** Vite's own deny list, which one a config gives replaces rather than extends. */
const VITE_DENIED = [".env", ".env.*", "*.{crt,pem}", "**/.git/**"]

/**
 * `connectionsRoot` moves the dev shell's connections elsewhere than `devConnectionsRoot`, as tests do.
 * `screenBackend` is the dev switch's (`devScreenBackend`); the PTY plugin gets the same one.
 */
export function sessionApiPlugin({ connectionsRoot, screenBackend }: { connectionsRoot?: string; screenBackend?: "fake" } = {}): Plugin {
  /** Each dev server's connections stop, by its client environment, which `closeBundle` runs in. */
  const connectionStops = new WeakMap<object, () => Promise<void>>()
  return {
    name: "session-api",
    // Vite refuses the files a leftover checkout vault holds, however a request spells their path.
    config: (user) => ({ server: { fs: { deny: [...(user.server?.fs?.deny ?? VITE_DENIED), ...CONNECTIONS_STORAGE_GLOBS] } } }),
    async configureServer(server) {
      // Ahead of Vite's own file serving: a checkout an earlier dev shell kept connections in keeps them to itself.
      server.middlewares.use(hideConnectionsStorage)
      detachFromParentCogpit()
      // The checkout is the dev shell's data root. First, before anything writes.
      const dataDir = getDataRoot()
      await beginServerStart(dataDir)

      server.httpServer?.once("listening", () => {
        const address = server.httpServer?.address()
        if (address && typeof address === "object") setServerPort(address.port)
      })

      // Kill all active child processes when the server shuts down
      server.httpServer?.on("close", () => {
        void Promise.all([
          cleanupProcesses(),
          ...allRuntimes().map((runtime) => runtime.shutdown()),
        ])
      })

      // Vite awaits async configureServer hooks. Complete initialization before
      // registering middleware so the first request observes the same ready
      // config/registry state as Electron and standalone composition.
      const legacyHost = await captureLegacyPluginHost(dataDir)
      await Promise.all([
        loadConfig(),
        initDeviceRegistry(dataDir),
        initShareRegistry(dataDir),
      ])
      refreshDirs()
      const configEdition = getConfiguredEditionValue()

      // The dev shell always resolves personal (team is standalone-only), but
      // a team request must still be visibly suppressed, never silently eaten.
      await loadEdition({ shell: "dev", configEdition })
      const suppression = describeEditionSuppression(process.env, configEdition, "dev")
      if (suppression) console.warn(suppression)
      connectionStops.set(server.environments.client, await startConnections(connectionsRoot ?? devConnectionsRoot(dataDir), editionModule().connectionsDirectory))
      const pluginManager = await initializeAppPlugins(dataDir, { legacyHost, legacyClickUpPath: CLICKUP_CONFIG_FILE })
      const core = await startCore({ dataDir, screenBackend })
      server.httpServer?.on("close", () => {
        void Promise.all([pluginManager.close(), disposeHubPluginRelay(), flushSessionCatalog(), core.release()])
      })

      // Security middleware (before all routes)
      server.middlewares.use(devSecurityHeaders)
      server.middlewares.use(bodySizeLimit)
      server.middlewares.use(authMiddleware)
      // Parity with app-server: a no-op here since the dev shell is always
      // personal edition, but the middleware order stays identical.
      server.middlewares.use(editionAuthz)

      // Guard middleware: block data APIs when not configured
      server.middlewares.use((req, res, next) => {
        // A target with no path never reaches an API handler, but it must not
        // be read as one either: keep it on the guarded side.
        const path = requestTargetPath(req.url || "/") ?? "/api/unroutable"
        if (answersUnconfigured(path)) return next()
        // Allow non-API requests through (HTML, JS, CSS)
        if (!path.toLowerCase().startsWith("/api/")) return next()
        // Block data APIs when not configured
        if (!getConfig()) {
          res.statusCode = 503
          res.setHeader("Content-Type", "application/json")
          res.end(JSON.stringify({ error: "Not configured", code: "NOT_CONFIGURED" }))
          return
        }
        next()
      })

      if (server.httpServer) startSessionCatalogAfterFirstResponse(server.httpServer)
      const use = server.middlewares.use.bind(server.middlewares)
      registerApiRoutes(use, { mode: "dev" })
      use("/api", apiNotFound)
    },
    // Vite awaits this as it closes, listened or not; the HTTP server's close event is neither.
    closeBundle() {
      return connectionStops.get(this.environment)?.()
    },
  }
}
