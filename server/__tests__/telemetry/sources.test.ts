// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

vi.mock("../../sessionPaths", () => ({ findJsonlPath: vi.fn() }))
vi.mock("../../agents/transcriptFile", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../agents/transcriptFile")>(),
  readTranscriptText: vi.fn(),
}))

const { findJsonlPath } = await import("../../sessionPaths")
const { readTranscriptText, TranscriptTooLargeError, WHOLE_TRANSCRIPT_LIMIT } = await import("../../agents/transcriptFile")
const { readSessionTurns } = await import("../../telemetry/sources")

let dir: string
let filePath: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogpit-telemetry-sources-"))
  filePath = join(dir, "session.jsonl")
  await writeFile(filePath, "{}\n")
  vi.mocked(findJsonlPath).mockResolvedValue(filePath)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("readSessionTurns", () => {
  it("leaves a transcript too large to read whole unreported", async () => {
    vi.mocked(readTranscriptText).mockRejectedValueOnce(new TranscriptTooLargeError(WHOLE_TRANSCRIPT_LIMIT))
    await expect(readSessionTurns("s1", undefined)).resolves.toBeNull()
  })

  it("still fails on any other read error", async () => {
    vi.mocked(readTranscriptText).mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }))
    await expect(readSessionTurns("s1", undefined)).rejects.toThrow("denied")
  })
})
