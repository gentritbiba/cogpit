// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ViteDevServer } from "vite"

// Both shells are booted for real; the registry modules are only wrapped so the
// directory each shell hands them is observable. Spreading the original keeps
// every other export (and all of the persistence behaviour) live.
const { deviceRegistryDirs, shareRegistryDirs } = vi.hoisted(() => ({
  deviceRegistryDirs: [] as string[],
  shareRegistryDirs: [] as string[],
}))

vi.mock("../../hub/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../hub/registry")>()
  return {
    ...actual,
    initDeviceRegistry: async (dir: string) => {
      deviceRegistryDirs.push(dir)
      await actual.initDeviceRegistry(dir)
    },
  }
})

vi.mock("../../share/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../share/registry")>()
  return {
    ...actual,
    initShareRegistry: async (dir: string) => {
      shareRegistryDirs.push(dir)
      await actual.initShareRegistry(dir)
    },
  }
})

import { createServerComposition } from "../../app-server"
import { sessionApiPlugin } from "../../api-plugin"
import { createShare } from "../../share/registry"
import { setConfigPath, setDataRoot } from "../../config"
import { __resetEditionForTest } from "../../edition"
import { cleanupProcesses } from "../../processRegistry"
import { codexAppServer } from "../../agents/codexAppServer"
import { resetServerPortForTest, serverPort } from "../../lib/portFile"

let fixtureRoot: string
let staticDir: string
let userDataDir: string
let previousBrowserHome: string | undefined
let previousSkillHome: string | undefined

beforeEach(async () => {
  deviceRegistryDirs.length = 0
  shareRegistryDirs.length = 0
  fixtureRoot = await mkdtemp(join(tmpdir(), "cogpit-share-init-"))
  staticDir = join(fixtureRoot, "static")
  userDataDir = join(fixtureRoot, "user-data")
  await Promise.all([
    mkdir(staticDir, { recursive: true }),
    mkdir(userDataDir, { recursive: true }),
  ])
  setConfigPath(join(userDataDir, "config.local.json"))
  // Composition installs the browser shim, the plugin and the per-CLI skill;
  // keep all of that inside the fixture rather than the developer's home.
  previousBrowserHome = process.env.COGPIT_BROWSER_HOME
  previousSkillHome = process.env.COGPIT_SKILL_HOME
  process.env.COGPIT_BROWSER_HOME = join(fixtureRoot, "browser")
  process.env.COGPIT_SKILL_HOME = join(fixtureRoot, "home")
})

afterEach(async () => {
  resetServerPortForTest()
  __resetEditionForTest()
  if (previousBrowserHome === undefined) delete process.env.COGPIT_BROWSER_HOME
  else process.env.COGPIT_BROWSER_HOME = previousBrowserHome
  if (previousSkillHome === undefined) delete process.env.COGPIT_SKILL_HOME
  else process.env.COGPIT_SKILL_HOME = previousSkillHome
  await rm(fixtureRoot, { recursive: true, force: true })
})

describe("share registry initialization parity", () => {
  it("initializes the share registry from the Electron/standalone composition", async () => {
    const { dispose } = await createServerComposition(staticDir, userDataDir, {
      mode: "standalone",
    })
    try {
      expect(shareRegistryDirs).toHaveLength(1)
      // A share registry pointed anywhere but the shell's data directory reads
      // an empty file at startup and every existing share silently vanishes.
      expect(shareRegistryDirs[0]).toBe(deviceRegistryDirs[0])
      expect(shareRegistryDirs[0]).toBe(userDataDir)

      // Proves the registry is actually live: an uninitialized one throws on
      // the first mutation instead of persisting.
      await createShare({
        sessionId: "sess-1",
        dirName: "-Users-me-proj",
        fileName: "sess-1.jsonl",
      })
      await expect(stat(join(userDataDir, "shares.local.json"))).resolves.toBeDefined()
    } finally {
      await dispose()
    }
  })

  it("initializes the share registry from the Vite dev plugin", async () => {
    const plugin = sessionApiPlugin({ connectionsRoot: join(userDataDir, "dev-connections") })
    const configureServer = plugin.configureServer
    const closeBundle = plugin.closeBundle
    if (typeof configureServer !== "function" || typeof closeBundle !== "function") {
      throw new Error("Expected configureServer and closeBundle hooks")
    }
    const client = {}

    // The dev shell's data root is the checkout; here, the fixture's folder.
    setDataRoot(userDataDir)
    try {
      const httpServer = new EventEmitter() as EventEmitter & { address: () => { port: number } }
      httpServer.address = () => ({ port: 5200 })
      await configureServer({
        httpServer,
        environments: { client },
        middlewares: { use: () => {} },
      } as unknown as ViteDevServer)
      httpServer.emit("listening")
      expect(serverPort()).toBe(5200)

      expect(shareRegistryDirs).toHaveLength(1)
      expect(shareRegistryDirs[0]).toBe(deviceRegistryDirs[0])
      expect(shareRegistryDirs[0]).toBe(userDataDir)
    } finally {
      // Lets go of the connections folder the way Vite does when it closes.
      await (closeBundle as (this: { environment: object }) => Promise<void>).call({ environment: client })
      await Promise.all([cleanupProcesses(), codexAppServer.shutdown()])
    }
  })
})
