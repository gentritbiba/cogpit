// @vitest-environment node
import { describe, expect, it } from "vitest"
import { syntheticRequest } from "../../lib/syntheticRequest"

describe("syntheticRequest", () => {
  it("always carries a headers object, which some Bun versions leave undefined", () => {
    expect(syntheticRequest().headers).toEqual({})
    expect(syntheticRequest("POST", "/api/send-message")).toMatchObject({ method: "POST", url: "/api/send-message", headers: {} })
  })
})
