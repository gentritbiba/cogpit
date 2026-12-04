// @vitest-environment node
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { createWriteStream } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_LINE_BYTES } from "../../agents/transcriptFile"
import { readTranscriptRecords } from "../../lib/usageCost/reader"

// The real scanner, with the longest line it was handed.
const seen = vi.hoisted(() => ({ longest: 0 }))
vi.mock("../../agents/usageScanners", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/usageScanners")>()
  return {
    ...actual,
    createUsageScanner: (...args: Parameters<typeof actual.createUsageScanner>) => {
      const scanner = actual.createUsageScanner(...args)
      return {
        ...scanner,
        wantsLine: (line: string) => {
          seen.longest = Math.max(seen.longest, line.length)
          return scanner.wantsLine(line)
        },
      }
    },
  }
})

let dir: string
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "cogpit-usage-reader-")) })
afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

const usage = (id: string, outputTokens: number) => JSON.stringify({
  type: "assistant",
  sessionId: "s1",
  timestamp: "2026-12-02T09:00:00.000Z",
  requestId: `req-${id}`,
  message: { id, model: "test-model", usage: { input_tokens: 10, output_tokens: outputTokens } },
})

it("skips a record too long to hold and reads the usage after it", async () => {
  const filePath = join(dir, "session.jsonl")
  const out = createWriteStream(filePath)
  const write = (text: string) => new Promise<void>((resolve, reject) => out.write(text, (error) => (error ? reject(error) : resolve())))
  await write(`${usage("m1", 5)}\n`)
  await write('{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"')
  const megabyte = "x".repeat(1024 * 1024)
  for (let written = 0; written < 129; written++) await write(megabyte)
  await write('"}]}}\n')
  await write(`${usage("m2", 7)}\n`)
  await new Promise<void>((resolve) => out.end(resolve))

  const records = await readTranscriptRecords(filePath, "claude")
  expect(records?.map((record) => record.dedupeKey)).toEqual(["m1:req-m1", "m2:req-m2"])
  expect(seen.longest).toBeLessThan(MAX_LINE_BYTES)
})
