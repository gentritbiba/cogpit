// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer, request } from "node:http"
import { connect } from "node:net"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, win32 } from "node:path"

import { isFileLoadingAllowed, normalizePath, resolveConfig } from "vite"
import { WebSocket } from "ws"
import { hashPassword } from "../security"
import { __resetEditionForTest } from "../edition"
import {
  close,
  createAppServer,
  createDevAppServer,
  createStandaloneAppServer,
  fixtureRoot,
  listen,
  openServers,
  staticDir,
  useAppServerFixture,
  userDataDir,
} from "./appServerFixture"
import { withUserHome } from "./userHome"

type AppServerFactory = typeof createAppServer

const adapterCases: ReadonlyArray<readonly [
  name: string,
  mode: "electron" | "standalone",
  factory: AppServerFactory,
]> = [
  ["Electron", "electron", createAppServer],
  ["standalone", "standalone", createStandaloneAppServer],
]

const shellCases: ReadonlyArray<readonly [name: string, factory: AppServerFactory]> = [
  ...adapterCases.map(([name, , factory]) => [name, factory] as const),
  ["Vite dev", createDevAppServer],
]

useAppServerFixture()

describe.each(shellCases)("%s shell", (_name, factory) => {
  /** Starts the shell with the user's home in the fixture, so ~/.cogpit is whatever the test makes it. */
  async function startWithHome(cogpitHomeBefore: boolean) {
    const home = join(fixtureRoot, "user-home")
    await mkdir(cogpitHomeBefore ? join(home, ".cogpit") : home, { recursive: true })
    await withUserHome(home, async () => {
      const { httpServer } = await factory(staticDir, userDataDir)
      await close(httpServer)
    })
    return JSON.parse(await readFile(join(userDataDir, "install-state.json"), "utf8")) as { freshInstall: boolean }
  }

  it("decides a fresh install before anything this start writes", async () => {
    expect(await startWithHome(false)).toMatchObject({ freshInstall: true })
    // The start went on to write its own files, which an earlier install would have left.
    expect(existsSync(join(userDataDir, "plugin-host-classification"))).toBe(true)
  })

  it("keeps an install an earlier one when ~/.cogpit was there before it started", async () => {
    expect(await startWithHome(true)).toMatchObject({ freshInstall: false })
  })

  it("answers an API path no handler serves with a JSON 404, never the app shell", async () => {
    await writeFile(join(userDataDir, "config.local.json"), JSON.stringify({ claudeDir: fixtureRoot }))
    const { httpServer } = await factory(staticDir, userDataDir)
    const baseUrl = await listen(httpServer)

    for (const [method, path] of [["GET", "/api/active-sessions/unserved"], ["HEAD", "/api/find-session/a/b"], ["POST", "/api/unserved"]]) {
      const response = await fetch(`${baseUrl}${path}`, { method })
      expect({ status: response.status, type: response.headers.get("content-type") }, `${method} ${path}`)
        .toEqual({ status: 404, type: expect.stringMatching(/^application\/json/) })
      if (method !== "HEAD") await expect(response.json()).resolves.toEqual({ error: "Not found", code: "NOT_FOUND" })
    }

    await close(httpServer)
  })

  /** Where this shell keeps connections, and whether it holds that folder now. */
  function keptConnections() {
    const kept = join(factory === createDevAppServer ? join(fixtureRoot, "dev-connections") : userDataDir, "connections")
    return { kept, held: () => [existsSync(join(kept, "connections.lock")), existsSync(join(kept, "connections-owner.json"))] }
  }

  it("opens connections in its data folder, or the dev shell's own outside the checkout, and has let the folder go once closed", async () => {
    await writeFile(join(userDataDir, "config.local.json"), JSON.stringify({ claudeDir: fixtureRoot }))
    const { httpServer } = await factory(staticDir, userDataDir)
    const baseUrl = await listen(httpServer)
    const { kept, held } = keptConnections()

    const connections = await fetch(`${baseUrl}/api/connections`)
    expect(connections.status).toBe(200)
    await expect(connections.json()).resolves.toMatchObject({ connections: [] })
    expect(existsSync(join(kept, "vault", "key"))).toBe(true)
    expect(held()).toEqual([true, true])

    await close(httpServer)
    expect(held()).toEqual([false, false])
  })

  it("has let the folder go once closed, though it never listened", async () => {
    const { httpServer } = await factory(staticDir, userDataDir)
    const { held } = keptConnections()
    expect(held()).toEqual([true, true])

    await close(httpServer)
    expect(held()).toEqual([false, false])
  })
})

describe.each(adapterCases)("%s app-server adapter", (_name, expectedMode, factory) => {
  it("preserves platform mode, public route ordering, and SPA fallback", async () => {
    const { httpServer } = await factory(staticDir, userDataDir)
    const baseUrl = await listen(httpServer)

    const helloResponse = await fetch(`${baseUrl}/api/hello`)
    expect(helloResponse.status).toBe(200)
    await expect(helloResponse.json()).resolves.toMatchObject({
      app: "cogpit",
      mode: expectedMode,
      connectionsApi: 1,
    })

    const fallbackResponse = await fetch(`${baseUrl}/deep/client/route`)
    expect(fallbackResponse.status).toBe(200)
    await expect(fallbackResponse.text()).resolves.toBe("<main>composition-fixture</main>")

    await close(httpServer)
  })

  it("serves SPA deep links when the build lives under a hidden worktree directory", async () => {
    const hiddenStaticDir = join(fixtureRoot, ".worktrees", "preview", "dist")
    await mkdir(hiddenStaticDir, { recursive: true })
    await writeFile(join(hiddenStaticDir, "index.html"), "<main>hidden-worktree-fixture</main>")

    const { httpServer } = await factory(hiddenStaticDir, userDataDir)
    const baseUrl = await listen(httpServer)
    const response = await fetch(`${baseUrl}/preview/session-123`)

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("<main>hidden-worktree-fixture</main>")
    await close(httpServer)
  })

  // A packaged app runs from a read-only bundle, so anything Cogpit writes for
  // itself has to land in the user-data directory it was handed. Reading the
  // value back proves the composition pointed the store somewhere writable.
  it("stores per-session config under the user-data directory", async () => {
    await writeFile(
      join(userDataDir, "config.local.json"),
      JSON.stringify({ claudeDir: fixtureRoot }),
    )
    const { httpServer } = await factory(staticDir, userDataDir)
    const baseUrl = await listen(httpServer)

    const saved = await fetch(`${baseUrl}/api/session-config/probe.jsonl`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ultracode: false }),
    })
    expect(saved.status).toBe(200)

    await expect(
      readFile(join(userDataDir, "session-config", "probe.jsonl.json"), "utf-8"),
    ).resolves.toContain('"ultracode": false')

    const reloaded = await fetch(`${baseUrl}/api/session-config/probe.jsonl`)
    await expect(reloaded.json()).resolves.toEqual({ ultracode: false })

    await close(httpServer)
  })

  it("preserves the environment-selected Vite development proxy", async () => {
    const upstream = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify({ method: req.method, url: req.url }))
    })
    const upstreamUrl = await listen(upstream)
    process.env.ELECTRON_RENDERER_URL = upstreamUrl

    const { httpServer } = await factory(staticDir, userDataDir)
    const baseUrl = await listen(httpServer)
    const response = await fetch(`${baseUrl}/vite-probe?source=adapter`)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      method: "GET",
      url: "/vite-probe?source=adapter",
    })

    await Promise.all([close(httpServer), close(upstream)])
  })
})

/** GET `path` exactly as written, which fetch would normalize first. */
function rawGet(baseUrl: string, path: string): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, path }, (res) => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk: string) => { body += chunk })
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on("error", reject)
    req.end()
  })
}

/** Vite's URL for a file outside its root: `/@fs/C:/…` on Windows, `/@fs/home/…` elsewhere. */
const fsUrl = (file: string) => `/@fs/${normalizePath(file).replace(/^\//, "")}`

describe("the dev shell over its own checkout", () => {
  it("serves nothing connections keep, there or anywhere else, to anyone", async () => {
    // As `bun run dev` runs it: the checkout is both what Vite serves and the data root.
    const checkout = userDataDir
    await writeFile(join(checkout, "index.html"), "<main>checkout</main>")
    await writeFile(join(checkout, "config.local.json"), JSON.stringify({ claudeDir: fixtureRoot }))
    // What an earlier dev shell left in the checkout.
    await mkdir(join(checkout, "connections", "vault"), { recursive: true })
    await writeFile(join(checkout, "connections", "vault", "key"), "LEFTOVER-KEY")
    await writeFile(join(checkout, "connections", "vault", "credentials.json"), "LEFTOVER-CREDENTIALS")
    await writeFile(join(checkout, "connections", "connections.json"), "LEFTOVER-STORE")
    const { httpServer } = await createDevAppServer(checkout, checkout)
    const baseUrl = await listen(httpServer)

    const kept = join(fixtureRoot, "dev-connections", "connections")
    expect(existsSync(join(kept, "vault", "key"))).toBe(true)
    const paths = [
      "/connections/vault/key",
      "/connections/vault/credentials.json",
      "/connections/connections.json",
      "/Connections/Vault/key",
      "/%63onnections/vault/key",
      "/connections/vault/key?raw",
      "/connections/vault/key?import",
      fsUrl(join(checkout, "connections", "vault", "key")),
      fsUrl(join(kept, "vault", "key")),
    ]
    for (const path of paths) {
      const response = await fetch(`${baseUrl}${path}`)
      expect([path, response.status, await response.text()]).toEqual([path, 404, "Not found"])
    }
    // Spelled as a client may send them, which name the same file once resolved.
    for (const path of ["/connections//vault/key", "//connections/vault/key", "/connections/./vault/key", "/x/../connections/vault/key", "/connections/vault//key"]) {
      const answer = await rawGet(baseUrl, path)
      expect([path, answer.status === 403 || answer.status === 404, answer.body.includes("LEFTOVER")]).toEqual([path, true, false])
    }
    expect((await fetch(`${baseUrl}/index.html`)).status).toBe(200)

    await close(httpServer)
    expect(await readFile(join(checkout, "connections", "vault", "key"), "utf8")).toBe("LEFTOVER-KEY")
  })
})

describe("Vite's file boundary in the dev shell", () => {
  const refused = ["connections/vault/key", "connections/vault/credentials.json", "connections/connections.json", "connections/connection-sessions.json", "connections/connections-owner.json", "Connections/Vault/KEY", ".env"]
  const served = ["src/main.tsx", "src/connections/api.ts"]
  async function devConfig() {
    const { sessionApiPlugin } = await import("../api-plugin")
    return resolveConfig({ configFile: false, root: fixtureRoot, logLevel: "silent", plugins: [sessionApiPlugin()] }, "serve")
  }

  it("refuses what connections keep, besides Vite's own refusals, and serves the rest", async () => {
    const config = await devConfig()
    // Vite checks a file by its path with forward slashes, as normalizePath spells it.
    const allowed = (file: string) => [file, isFileLoadingAllowed(config, normalizePath(join(fixtureRoot, ...file.split("/"))))]
    expect(refused.map(allowed)).toEqual(refused.map((file) => [file, false]))
    expect(served.map(allowed)).toEqual(served.map((file) => [file, true]))
  })

  it("refuses the same files by their Windows paths", async () => {
    // The matcher Vite builds from server.fs.deny. On Windows it is handed `C:/Users/…`.
    const { fsDenyGlob } = await devConfig() as Awaited<ReturnType<typeof devConfig>> & { fsDenyGlob: (path: string) => boolean }
    const denied = (file: string) => [file, fsDenyGlob(win32.join("C:\\Users\\me\\checkout", ...file.split("/")).replaceAll("\\", "/"))]
    expect(refused.map(denied)).toEqual(refused.map((file) => [file, true]))
    expect(served.map(denied)).toEqual(served.map((file) => [file, false]))
  })
})

describe("the dev shell's connections folder", () => {
  it("is one per checkout under ~/.cogpit/dev, outside the checkout", async () => {
    const { devConnectionsRoot } = await import("../api-plugin")
    const root = devConnectionsRoot("/work/cogpit", "/home/me")
    expect(root.startsWith(join("/home/me", ".cogpit", "dev", "cogpit-"))).toBe(true)
    expect(root.startsWith("/work/cogpit")).toBe(false)
    expect(devConnectionsRoot("/other/cogpit", "/home/me")).not.toBe(root)
  })
})

describe("app-server shutdown", () => {
  const SESSION = "5d000000-0000-4000-8000-00000000d15c"

  it.each(adapterCases)("%s: ends an open event stream so shutdown does not wait on it", async (_name, _mode, factory) => {
    const project = join(fixtureRoot, "projects", "-tmp-shutdown")
    await mkdir(project, { recursive: true })
    await writeFile(join(project, `${SESSION}.jsonl`), `${JSON.stringify({ type: "user", sessionId: SESSION, message: { role: "user", content: "hi" } })}\n`)
    await writeFile(join(userDataDir, "config.local.json"), JSON.stringify({ claudeDir: fixtureRoot }))
    const { httpServer, dispose } = await factory(staticDir, userDataDir)
    const baseUrl = await listen(httpServer)
    const stream = await fetch(`${baseUrl}/api/watch/-tmp-shutdown/${SESSION}.jsonl`)
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader()
    await reader.read()
    // Resolves once the stream ends, whatever it still had to say.
    const ended = (async () => {
      while (!(await reader.read()).done) { /* a heartbeat */ }
      return true
    })().catch(() => true)

    await dispose()

    await expect(ended).resolves.toBe(true)
    expect(httpServer.listening).toBe(false)
    openServers.delete(httpServer)
  })
})

describe("app-server upgrade lifecycle", () => {
  it("rejects and closes an unmatched production WebSocket upgrade", async () => {
    const { httpServer, dispose } = await createStandaloneAppServer(staticDir, userDataDir)
    const baseUrl = new URL(await listen(httpServer))

    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(baseUrl.port), baseUrl.hostname)
      let received = ""
      const timeout = setTimeout(() => {
        socket.destroy()
        reject(new Error("Unmatched upgrade socket remained open"))
      }, 1_000)

      socket.setEncoding("utf8")
      socket.on("connect", () => {
        socket.write(
          "GET /not-a-websocket-route HTTP/1.1\r\n"
          + `Host: ${baseUrl.host}\r\n`
          + "Connection: Upgrade\r\n"
          + "Upgrade: websocket\r\n\r\n",
        )
      })
      socket.on("data", (chunk) => { received += chunk })
      socket.on("error", reject)
      socket.on("close", () => {
        clearTimeout(timeout)
        resolve(received)
      })
    })

    expect(response).toContain("404 Not Found")
    await dispose()
    openServers.delete(httpServer)
  })

  it("disposes accepted WebSocket clients before awaiting HTTP shutdown", async () => {
    const { httpServer, dispose } = await createStandaloneAppServer(staticDir, userDataDir)
    const baseUrl = await listen(httpServer)
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/__pty`)

    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve)
      ws.once("error", reject)
    })
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()))

    await dispose()
    await closed
    expect(httpServer.listening).toBe(false)
    openServers.delete(httpServer)
  })

  it("disposes accepted browser viewer clients before awaiting HTTP shutdown", async () => {
    const previousBrowserHome = process.env.COGPIT_BROWSER_HOME
    process.env.COGPIT_BROWSER_HOME = join(fixtureRoot, "browser-home")
    try {
      const { httpServer, dispose } = await createStandaloneAppServer(staticDir, userDataDir)
      const baseUrl = await listen(httpServer)
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/__browser?session=qa-fixture`)

      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve)
        ws.once("error", reject)
      })
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()))

      await dispose()
      await closed
      expect(httpServer.listening).toBe(false)
      openServers.delete(httpServer)
    } finally {
      if (previousBrowserHome === undefined) delete process.env.COGPIT_BROWSER_HOME
      else process.env.COGPIT_BROWSER_HOME = previousBrowserHome
    }
  })

  it("rejects a forwarded browser upgrade without a session token", async () => {
    const { httpServer, dispose } = await createStandaloneAppServer(staticDir, userDataDir)
    const baseUrl = new URL(await listen(httpServer))

    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(baseUrl.port), baseUrl.hostname)
      let received = ""
      const timeout = setTimeout(() => {
        socket.destroy()
        reject(new Error("Rejected browser upgrade socket remained open"))
      }, 1_000)
      socket.setEncoding("utf8")
      socket.on("connect", () => socket.write(
        "GET /__browser?session=qa-fixture HTTP/1.1\r\n"
        + `Host: localhost:${baseUrl.port}\r\n`
        + "X-Forwarded-For: 203.0.113.8\r\n"
        + "Connection: Upgrade\r\n"
        + "Upgrade: websocket\r\n\r\n",
      ))
      socket.on("data", (chunk) => { received += chunk })
      socket.on("error", reject)
      socket.on("close", () => {
        clearTimeout(timeout)
        resolve(received)
      })
    })

    expect(response).toContain("401 Unauthorized")
    await dispose()
    openServers.delete(httpServer)
  })

  it.each(["/__pty", "/__screen"])("rejects a forwarded %s upgrade without a session token", async (path) => {
    const { httpServer, dispose } = await createStandaloneAppServer(staticDir, userDataDir)
    const baseUrl = new URL(await listen(httpServer))

    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(baseUrl.port), baseUrl.hostname)
      let received = ""
      const timeout = setTimeout(() => {
        socket.destroy()
        reject(new Error(`Rejected ${path} upgrade socket remained open`))
      }, 1_000)
      socket.setEncoding("utf8")
      socket.on("connect", () => socket.write(
        `GET ${path} HTTP/1.1\r\n`
        + `Host: localhost:${baseUrl.port}\r\n`
        + "X-Forwarded-For: 203.0.113.8\r\n"
        + "Connection: Upgrade\r\n"
        + "Upgrade: websocket\r\n\r\n",
      ))
      socket.on("data", (chunk) => { received += chunk })
      socket.on("error", reject)
      socket.on("close", () => {
        clearTimeout(timeout)
        resolve(received)
      })
    })

    expect(response).toContain("401 Unauthorized")
    await dispose()
    openServers.delete(httpServer)
  })
})

/** Run `body` on a machine without any agent CLI: no home directories, nothing on PATH. */
async function withoutAgentClis(body: () => Promise<void>): Promise<void> {
  const keys = ["CODEX_HOME", "COPILOT_HOME", "PATH", "HOME", "USERPROFILE"] as const
  const previous = new Map(keys.map((key) => [key, process.env[key]]))
  process.env.CODEX_HOME = join(fixtureRoot, "missing-codex-home")
  process.env.COPILOT_HOME = join(fixtureRoot, "missing-copilot-home")
  process.env.PATH = join(fixtureRoot, "missing-bin-dir")
  process.env.HOME = join(fixtureRoot, "empty-home")
  process.env.USERPROFILE = process.env.HOME
  try {
    await body()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe("app-server initialization and proxy failures", () => {
  it("blocks data APIs until configuration exists", async () => {
    await withoutAgentClis(async () => {
      const appServer = await createStandaloneAppServer(staticDir, userDataDir)
      const baseUrl = await listen(appServer.httpServer)

      const response = await fetch(`${baseUrl}/api/projects`)

      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({ code: "NOT_CONFIGURED" })
      await appServer.dispose()
      openServers.delete(appServer.httpServer)
    })
  })

  it("leaves /api/me reachable before configuration, and no path an edition would open", async () => {
    await withoutAgentClis(async () => {
      const appServer = await createStandaloneAppServer(staticDir, userDataDir)
      const baseUrl = await listen(appServer.httpServer)

      // Same unconfigured server: data APIs stay 503-gated…
      const blocked = await fetch(`${baseUrl}/api/projects`)
      expect(blocked.status).toBe(503)

      // …while identity discovery answers.
      const me = await fetch(`${baseUrl}/api/me`)
      expect(me.status).toBe(200)
      await expect(me.json()).resolves.toMatchObject({
        authenticated: true,
        edition: "personal",
    })

    // Personal edition has no first-time setup, so nothing past core's own
    // discovery and sign-in paths answers before configuration.
    const setup = await fetch(`${baseUrl}/api/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "irrelevant" }),
    })
    expect(setup.status).toBe(503)

    await appServer.dispose()
    openServers.delete(appServer.httpServer)
    })
  })

  it("matches 503-gate exemptions on segment boundaries only", async () => {
    await withoutAgentClis(async () => {
      const appServer = await createStandaloneAppServer(staticDir, userDataDir)
      const baseUrl = await listen(appServer.httpServer)

      // /api/messages must not inherit the /api/me exemption.
      const messages = await fetch(`${baseUrl}/api/messages`)
      expect(messages.status).toBe(503)
      await expect(messages.json()).resolves.toMatchObject({ code: "NOT_CONFIGURED" })

      // The exempt path itself stays reachable, query string included.
      const me = await fetch(`${baseUrl}/api/me?probe=1`)
      expect(me.status).toBe(200)

      await appServer.dispose()
      openServers.delete(appServer.httpServer)
    })
  })

  it("starts when its connections cannot be read, says so on their routes, and leaves the file as it was", async () => {
    await writeFile(join(userDataDir, "config.local.json"), JSON.stringify({ claudeDir: fixtureRoot }))
    const store = join(userDataDir, "connections", "connections.json")
    await mkdir(join(userDataDir, "connections"), { recursive: true })
    await writeFile(store, "{ half a file")
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const appServer = await createStandaloneAppServer(staticDir, userDataDir)
      const baseUrl = await listen(appServer.httpServer)

      const connections = await fetch(`${baseUrl}/api/connections`)
      expect(connections.status).toBe(503)
      await expect(connections.json()).resolves.toEqual({
        error: "Connections could not open. Your sign-ins are kept; see the log.",
        code: "CONNECTIONS_UNAVAILABLE",
      })
      expect((await fetch(`${baseUrl}/api/me`)).status).toBe(200)
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("Connections could not open"), expect.any(Error))

      await appServer.dispose()
      openServers.delete(appServer.httpServer)
      await expect(readFile(store, "utf8")).resolves.toBe("{ half a file")
    } finally {
      logged.mockRestore()
    }
  })

  it("returns 502 when the configured Vite development server is unavailable", async () => {
    const unavailable = createServer()
    const unavailableUrl = await listen(unavailable)
    await close(unavailable)
    process.env.ELECTRON_RENDERER_URL = unavailableUrl

    const appServer = await createStandaloneAppServer(staticDir, userDataDir)
    const baseUrl = await listen(appServer.httpServer)
    const response = await fetch(`${baseUrl}/vite-unavailable`)

    expect(response.status).toBe(502)
    await expect(response.text()).resolves.toBe("Vite dev server not ready")
    await appServer.dispose()
    openServers.delete(appServer.httpServer)
  })
})

describe("app-server edition resolution", () => {
  const originalEdition = process.env.COGPIT_EDITION

  afterEach(() => {
    if (originalEdition === undefined) delete process.env.COGPIT_EDITION
    else process.env.COGPIT_EDITION = originalEdition
    __resetEditionForTest()
  })

  it("warns when composition loads an unrecognized persisted edition", async () => {
    await writeFile(join(userDataDir, "config.local.json"), JSON.stringify({
      claudeDir: fixtureRoot,
      edition: "enterprise",
    }))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)

    try {
      const appServer = await createStandaloneAppServer(staticDir, userDataDir)
      await listen(appServer.httpServer)

      try {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(
          'config.local.json edition "enterprise" is not recognized',
        ))
      } finally {
        await appServer.dispose()
        openServers.delete(appServer.httpServer)
      }
    } finally {
      warn.mockRestore()
    }
  })

  it("forces personal composition for the electron shell even when env says team", async () => {
    process.env.COGPIT_EDITION = "team"
    const { httpServer, dispose } = await createAppServer(staticDir, userDataDir)
    const baseUrl = await listen(httpServer)

    const hello = await fetch(`${baseUrl}/api/hello`)
    await expect(hello.json()).resolves.toMatchObject({ edition: "personal" })

    await dispose()
    openServers.delete(httpServer)
  })
})

describe("app-server reverse-proxy trust", () => {
  it("requires password and token auth through a real loopback proxy", async () => {
    const password = "reverse-proxy-password"
    await writeFile(join(userDataDir, "config.local.json"), JSON.stringify({
      claudeDir: fixtureRoot,
      networkAccess: true,
      networkPassword: hashPassword(password),
    }))

    const appServer = await createStandaloneAppServer(staticDir, userDataDir)
    const appUrl = new URL(await listen(appServer.httpServer))
    const proxy = createServer((incoming, outgoing) => {
      const proxyRequest = request({
        hostname: appUrl.hostname,
        port: appUrl.port,
        path: incoming.url,
        method: incoming.method,
        headers: {
          ...incoming.headers,
          host: `localhost:${appUrl.port}`,
          "x-forwarded-for": incoming.socket.remoteAddress || "unknown",
        },
      }, (proxyResponse) => {
        outgoing.writeHead(proxyResponse.statusCode ?? 502, proxyResponse.headers)
        proxyResponse.pipe(outgoing)
      })
      proxyRequest.on("error", () => outgoing.writeHead(502).end())
      incoming.pipe(proxyRequest)
    })
    const proxyUrl = await listen(proxy)

    const missingPassword = await fetch(`${proxyUrl}/api/auth/verify`, { method: "POST" })
    expect(missingPassword.status).toBe(401)

    const verified = await fetch(`${proxyUrl}/api/auth/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${password}` },
    })
    expect(verified.status).toBe(200)
    const { token } = await verified.json() as { token: string }
    expect(token).toMatch(/^[0-9a-f]{64}$/)

    expect((await fetch(`${proxyUrl}/api/network-info`)).status).toBe(401)
    expect((await fetch(`${proxyUrl}/api/network-info`, {
      headers: { Authorization: `Bearer ${token}` },
    })).status).toBe(200)

    const remotePty = new WebSocket(
      `${appUrl.toString().replace(/^http/, "ws").replace(/\/$/, "")}/__pty?token=${token}`,
      { headers: { "x-forwarded-for": "203.0.113.8" } },
    )
    await new Promise<void>((resolve, reject) => {
      remotePty.once("open", resolve)
      remotePty.once("error", reject)
    })
    const remotePtyClosed = new Promise<number>((resolve) => remotePty.once("close", resolve))
    const logout = await fetch(`${proxyUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(logout.status).toBe(200)
    await expect(remotePtyClosed).resolves.toBe(1008)

    await Promise.all([close(proxy), appServer.dispose()])
    openServers.delete(appServer.httpServer)
  })
})
