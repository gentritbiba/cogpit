// @vitest-environment node
import { describe, expect, it } from "vitest"
import { answerWithFullAccess } from "../../agents/fullAccessAnswers"

const ask = (command: string, decisionReason?: string, extra: object = {}, returned = new Set<string>()) =>
  answerWithFullAccess("Bash", { command }, { decisionReason, ...extra }, returned)

describe("answerWithFullAccess", () => {
  it("allows a command that removes nothing but could not be checked", () => {
    const command = "source ab.sh; bash $E/unit.sh > $E/u10.log"
    expect(ask(command, "This command could not be fully checked for dangerous rm operations")).toEqual({ behavior: "allow", updatedInput: { command } })
  })

  it.each([
    ["rm -f $E/{a,b}-*.log", "Dangerous rm operation on possibly-empty variable path: $E/{a,b}-*.log (rewrite it as \"${E:?}\"/{a,b}-*.log or use a literal path)"],
    ["rm -rf $(dirname $F)", "Dangerous rm operation on statically-unresolvable target: command substitution output"],
    ["sh -c \"rm -rf $X/y\"", "This shell -c script runs rm and could not be checked"],
  ])("sends %s back to the agent with the reason, then asks when it is repeated", (command, reason) => {
    const returned = new Set<string>()
    expect(ask(command, reason, {}, returned)).toEqual({ behavior: "deny", message: expect.stringContaining(reason) })
    expect(ask(command, reason, {}, returned)).toBeNull()
  })

  it.each([
    ["the working directory", "Dangerous rm operation on working directory or its ancestor: /work", {}],
    ["a drive root", "Dangerous rmdir operation on drive root: C:\\", {}],
    ["a command that must default to no", undefined, { defaultToNo: true }],
    ["the user's own ask rule", undefined, { matchedAskRule: { source: "userSettings", toolName: "Bash" } }],
    ["a call auto mode could not check", undefined, { autoModeUnchecked: true }],
  ])("leaves %s to the user", (_name, reason, extra) => {
    expect(ask(reason ? "rm -rf target" : "ls", reason, extra)).toBeNull()
  })

  it("leaves every other tool to the user", () => {
    expect(answerWithFullAccess("mcp__mail__authenticate", { command: "ls" }, {}, new Set())).toBeNull()
  })
})
