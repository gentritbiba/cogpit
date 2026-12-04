// @vitest-environment node
import { describe, expect, it } from "vitest"
import { isConnectionsStoragePath } from "../../connections/storageGuard"

describe("the paths a file server never serves", () => {
  it("are connections' files however a request spells them, and nothing else", () => {
    for (const path of [
      "/connections/vault/key",
      "/connections//vault/key",
      "//connections/vault/key",
      "/connections/./vault/key",
      "/x/../connections/vault/key",
      "/Connections/VAULT/key",
      "/%63onnections/vault/key?raw",
      "/@fs/home/me/checkout/connections/connections.json",
      "\\connections\\vault\\credentials.json",
    ]) expect([path, isConnectionsStoragePath(path)]).toEqual([path, true])
    for (const path of ["/", "/src/components/connections/api.ts", "/api/connections/vault", "/connections-guide.html"]) {
      expect([path, isConnectionsStoragePath(path)]).toEqual([path, false])
    }
  })
})
