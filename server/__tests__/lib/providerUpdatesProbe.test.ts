// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  spawnedExecutableFor: vi.fn(),
  probeCliVersion: vi.fn(),
  runCli: vi.fn(),
}))
vi.mock("../../agents/executables", () => ({ spawnedExecutableFor: mocks.spawnedExecutableFor }))
vi.mock("../../lib/cliProcess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/cliProcess")>()),
  probeCliVersion: mocks.probeCliVersion,
  runCli: mocks.runCli,
}))

import { _resetProviderUpdateCachesForTests, getProviderUpdates } from "../../lib/providerUpdates"

const fetchMock = vi.fn()
const CODEX = "/Users/x/.bun/bin/codex"
const LOGGED_IN = { code: 0, stdout: "Logged in using ChatGPT", stderr: "", timedOut: false }
const SIGNED_OUT = { code: 1, stdout: "", stderr: "Not logged in", timedOut: false }

beforeEach(() => {
  _resetProviderUpdateCachesForTests()
  vi.stubGlobal("fetch", fetchMock)
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ version: "9.9.9" }) })
  mocks.probeCliVersion.mockResolvedValue("2.1.0")
  mocks.runCli.mockResolvedValue(LOGGED_IN)
  mocks.spawnedExecutableFor.mockReturnValue(null)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

const entry = async (provider: string) => (await getProviderUpdates()).find((info) => info.provider === provider)!

describe("getProviderUpdates", () => {
  it("counts Cogpit's bundled Claude as installed but never offers an update it cannot run", async () => {
    mocks.spawnedExecutableFor.mockImplementation((kind: string) =>
      kind === "claude" ? { path: "/app/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude", source: "bundled" } : null)

    const claude = await entry("claude")

    expect(claude).toMatchObject({ installed: true, installMethod: "bundled", status: "unknown", updateCommand: null, latestVersion: null })
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("claude-code"), expect.anything())
  })

  it("reports an agent with nothing to run as not installed, with the command that installs it here", async () => {
    expect(await entry("codex")).toMatchObject({
      installed: false, status: "not-installed", binaryPath: null, installCommand: "npm install -g @openai/codex",
    })
    expect((await entry("acp")).installCommand).toBeNull()
  })

  it("still compares an installed CLI with the registry", async () => {
    mocks.spawnedExecutableFor.mockImplementation((kind: string) =>
      kind === "codex" ? { path: CODEX, source: "path" } : null)
    expect(await entry("codex")).toMatchObject({ installed: true, installMethod: "bun", status: "behind", latestVersion: "9.9.9" })
  })

  describe("whether the account is signed in", () => {
    afterEach(() => vi.useRealTimers())

    function install(...kinds: string[]) {
      mocks.spawnedExecutableFor.mockImplementation((kind: string) => kinds.includes(kind) ? { path: CODEX, source: "path" } : null)
    }

    it("is what the CLI's own status says, and unknown where there is none to ask", async () => {
      vi.stubEnv("COPILOT_GITHUB_TOKEN", "")
      vi.stubEnv("GH_TOKEN", "")
      vi.stubEnv("GITHUB_TOKEN", "")
      install("codex", "copilot", "acp")
      mocks.runCli.mockResolvedValue(SIGNED_OUT)

      const signedIn = Object.fromEntries((await getProviderUpdates()).map((info) => [info.provider, info.signedIn]))

      expect(signedIn).toMatchObject({ codex: false, copilot: "unknown", acp: "unknown", claude: "unknown" })
    })

    it("is asked again after ten seconds, while the version probe keeps its answer for a minute", async () => {
      vi.useFakeTimers()
      install("codex")
      mocks.runCli.mockResolvedValue(SIGNED_OUT)
      const statusRuns = () => mocks.runCli.mock.calls.filter(([, args]) => args[0] === "login").length
      expect((await entry("codex")).signedIn).toBe(false)

      mocks.runCli.mockResolvedValue(LOGGED_IN)
      await vi.advanceTimersByTimeAsync(9_000)
      expect((await entry("codex")).signedIn).toBe(false)
      expect(statusRuns()).toBe(1)

      await vi.advanceTimersByTimeAsync(1_001)
      expect((await entry("codex")).signedIn).toBe(true)
      expect(statusRuns()).toBe(2)
      expect(mocks.probeCliVersion).toHaveBeenCalledOnce()
    })
  })
})
