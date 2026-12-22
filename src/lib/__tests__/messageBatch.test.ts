import { describe, expect, it } from "vitest"
import { formatMessageBatch, splitMessageBatch } from "../../../shared/session/messageBatch"
import { linkAsyncAnswers } from "../../../shared/session/asyncAnswers"
import { makeTurn } from "@/__tests__/fixtures"
import { formatTaskAttention } from "../../../shared/contracts/taskWakeup"

describe("message batches", () => {
  it.each([
    [["one", "two"]],
    [["with\n\nparagraphs\n", "", "[Message 9 of 9]\nquoted", "  indented"]],
    [Array.from({ length: 12 }, (_, i) => `message ${i}`)],
  ])("split back into the messages they were made of", (messages) => {
    expect(splitMessageBatch(formatMessageBatch(messages))).toEqual(messages)
  })

  it("leave a single message, and text that only looks like a batch, as it is", () => {
    expect(formatMessageBatch(["alone"])).toBe("alone")
    const cut = formatMessageBatch(["one", "two"]).replace("[Message 2 of 2]", "")
    for (const text of ["", "alone", cut]) expect(splitMessageBatch(text)).toEqual([text])
  })

  it("answer an open question with the reader's message alone", () => {
    const attention = formatTaskAttention({ id: "t1", childSessionId: "child" }, "It asked something.", [])
    const call = { id: "ask-1", name: "AskUserQuestion", input: {}, result: null, isError: false, timestamp: "", asyncQuestion: true }
    const asked = makeTurn({ toolCalls: [call], contentBlocks: [{ kind: "tool_calls", toolCalls: [call] }] })
    const [linked] = linkAsyncAnswers([asked, makeTurn({ userMessage: formatMessageBatch([attention, "Use the blue one"]) })])
    expect(linked!.toolCalls[0]!.asyncAnswer).toBe("Use the blue one")
  })
})
