import { describe, expect, it } from "vitest"
import { checkResult } from "../TurnReview"

function check(command: string, result: string | null, isError = false) {
  return checkResult({ id: "check", timestamp: "", name: "Bash", input: { command }, result, isError })
}

describe("turn review", () => {
  it("requires evidence and reports failed checks before successes", () => {
    expect(check("bun run test", "15 passed")).toBe("passed")
    expect(check("bun run test", "1 failed | 15 passed")).toBe("failed")
    expect(check("cargo test", "ok", true)).toBe("failed")
    expect(check("pytest", "All tests skipped")).toBe("skipped")
    expect(check("go test ./...", null)).toBe("unverified")
    expect(check("bun run lint", "Process running with session ID 41")).toBe("unverified")
    expect(check("bun test || true", "exit code 0")).toBe("unverified")
    expect(check("echo bun test", "exit code 0")).toBeNull()
  })
})
