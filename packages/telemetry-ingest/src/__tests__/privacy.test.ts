// @vitest-environment node
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

it("keeps request logging off for both ingestion paths", () => {
  const config = readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8")
  expect(JSON.parse(config.replace(/^\s*\/\/.*$/gm, "")).observability).toEqual({ enabled: false })
})
