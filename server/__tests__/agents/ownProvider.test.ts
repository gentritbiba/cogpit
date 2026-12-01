// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { usesOwnProvider } from "../../agents/ownProvider"

let home: string

beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "cogpit-own-provider-")) })
afterEach(() => rm(home, { recursive: true, force: true }))

describe("usesOwnProvider", () => {
  const configured = async (toml: string) => {
    await writeFile(join(home, "config.toml"), toml)
    return usesOwnProvider("codex", { CODEX_HOME: home })
  }

  it("is a Codex that talks to a provider other than OpenAI", async () => {
    expect(await configured('model = "llama"\nmodel_provider = "ollama"\n')).toBe(true)
    expect(await configured('"model_provider" = "ollama"\n')).toBe(true)
    expect(await configured('model_provider = "openai"\n')).toBe(false)
    expect(await configured("not toml =")).toBe(false)
    expect(await configured('model = "gpt"\n[profiles.local]\nmodel_provider = "ollama"\n')).toBe(false)
  })

  it("is no other agent, nor a Codex nobody configured", async () => {
    expect(await usesOwnProvider("codex", { CODEX_HOME: join(home, "missing") })).toBe(false)
    expect(await usesOwnProvider("claude", { CODEX_HOME: home })).toBe(false)
  })
})
