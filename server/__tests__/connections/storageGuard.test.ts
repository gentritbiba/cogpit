// @vitest-environment node
import { win32 } from "node:path"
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

  it("are the same files by their Windows paths, as Vite's /@fs/ spells them or a client sends them", () => {
    const key = win32.join("C:\\Users\\me\\checkout", "connections", "vault", "key")
    for (const path of [
      `/@fs/${key.replaceAll("\\", "/")}`,
      `/@fs/${key}`,
      `/@fs/${encodeURIComponent(key)}`,
      `/@fs/${key.toUpperCase()}`,
      `/@fs/${["C:", "Users", "me", "checkout", "x", "..", "connections", "connections.json"].join(win32.sep)}`,
    ]) expect([path, isConnectionsStoragePath(path)]).toEqual([path, true])
    const source = win32.join("C:\\Users\\me\\checkout", "src", "connections", "api.ts")
    for (const path of [`/@fs/${source.replaceAll("\\", "/")}`, `/@fs/${source}`]) {
      expect([path, isConnectionsStoragePath(path)]).toEqual([path, false])
    }
  })
})
