// @vitest-environment node
import { describe, expect, it } from "vitest"

import { messageWithoutSecrets, withoutSecrets } from "../../connections/vault/redact"

describe("taking a login out of an answer", () => {
  it("finds it in values and names, however the JSON wrote it", () => {
    const secret = `k/e"y\\é1`
    const escaped = JSON.parse(`{"a":["x k\\/e\\"y\\\\\\u00e91 x"],"\\u006b/e\\"y\\\\é1":{"b":1}}`) as unknown
    expect(withoutSecrets(escaped, [secret])).toEqual({ a: ["x [hidden] x"], "[hidden]": { b: 1 } })
  })

  it("finds short ones and numbers, and all of several", () => {
    expect(withoutSecrets(["Key abc123", "abc12", 123456, 1234567], ["abc123", "123456"])).toEqual(["Key [hidden]", "abc12", "[hidden]", 1234567])
    expect(withoutSecrets("token-1-longer token-1", ["token-1", "token-1-longer"])).toBe("[hidden] [hidden]")
  })

  it("leaves everything else as it was", () => {
    const value = JSON.parse(`{"__proto__":{"x":1},"list":[null,true,1.5,"a"]}`) as unknown
    const cleaned = withoutSecrets(value, ["abc123"])
    expect(JSON.stringify(cleaned)).toBe(JSON.stringify(value))
    expect(withoutSecrets(value, [])).toBe(value)
    expect(withoutSecrets("a ab abc", ["a", "ab"])).toBe("a ab abc")
  })

  it("ends at a depth nothing needs", () => {
    const depth = 20_000
    const deep = JSON.parse(`${"[".repeat(depth)}"abc123"${"]".repeat(depth)}`) as unknown
    expect(() => withoutSecrets(deep, ["abc123"])).not.toThrow()
  })

  it("keeps what makes a message one", () => {
    expect(messageWithoutSecrets({ jsonrpc: "2.0", id: 123456, result: { text: "123456" } }, ["123456"]))
      .toEqual({ jsonrpc: "2.0", id: 123456, result: { text: "[hidden]" } })
    expect(messageWithoutSecrets({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "bad abc123" } }, ["abc123"]))
      .toEqual({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "bad [hidden]" } })
  })
})
