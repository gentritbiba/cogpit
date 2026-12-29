// @vitest-environment node
import { describe, expect, it } from "vitest"
import { newConnector } from "../../connections/definitions"
import { vaultConnector } from "../../connections/service"
import { fetchThrough, openTestVault, sendJson, startServer, yes } from "./vaultFixture"

const owner = { type: "user", userId: "user" } as const
const token = "test-token-123"
const signal = new AbortController().signal

function figma() {
  const body = { presetId: "figma-files", name: "Figma Files", tools: { mode: "read" } }
  return vaultConnector({ ...newConnector(body, owner.userId), id: "f", slug: "figma-files", createdAt: 1 })
}

async function setup() {
  const server = await startServer(({ path }, res) => {
    if (path === "/api.figma.com/v1/me") return sendJson(res, { id: "123", email: "designer@example.com" })
    if (path.startsWith("/api.figma.com/v1/images/")) {
      return sendJson(res, { images: { "1:2": "https://figma-alpha-api.s3.us-west-2.amazonaws.com/render" } })
    }
    if (path.endsWith("/render")) {
      res.writeHead(200, { "content-type": "image/png" }).end(Buffer.from("89504e470d0a1a0a00000000", "hex"))
      return
    }
    if (path.includes("Private")) return sendJson(res, { err: token }, 403)
    return sendJson(res, { name: token, nodes: { "1:2": { document: { name: "Button" } } } })
  })
  const vault = await openTestVault({ fetch: fetchThrough(server) })
  const connector = figma()
  const saved = await vault.saveKey(connector, owner, token, yes)
  const call = (name: string, args: Record<string, unknown>) => vault.call(connector, "figma", owner, { name, arguments: args }, { signal })
  return { server, vault, connector, saved, call }
}

describe("Figma Files", () => {
  it("explains a remote registration refusal even when Figma answers with plain text", async () => {
    const server = await startServer(({ path }, res) => {
      if (path.includes("oauth-protected-resource")) return sendJson(res, {
        resource: "https://mcp.figma.com/mcp", authorization_servers: ["https://api.figma.com"],
      })
      if (path.includes("oauth-authorization-server")) return sendJson(res, {
        issuer: "https://api.figma.com",
        authorization_endpoint: "https://www.figma.com/oauth/mcp",
        token_endpoint: "https://api.figma.com/v1/oauth/token",
        registration_endpoint: "https://api.figma.com/v1/oauth/mcp/register",
        code_challenge_methods_supported: ["S256"],
      })
      res.writeHead(path.endsWith("/register") ? 403 : 401).end("Forbidden")
    })
    const vault = await openTestVault({ fetch: fetchThrough(server) })
    const body = { presetId: "figma", name: "Figma", tools: { mode: "all" } }
    const connector = vaultConnector({ ...newConnector(body, owner.userId), id: "f", slug: "figma", createdAt: 1 })
    const returnTo = { type: "callback", redirectUri: "http://127.0.0.1:1234/callback" } as const
    await expect(vault.beginSignIn({ connector, owner, returnTo })).rejects.toThrow(/403.*Figma Files/)
  })

  it("checks the account once, lists read-only tools and reads a linked node without leaking the key", async () => {
    const { vault, connector, saved, call, server } = await setup()
    expect(saved.account).toBe("designer@example.com")
    const tools = await vault.tools(connector, "figma", owner)
    expect(tools?.map((tool) => tool.name)).toEqual(["whoami", "get_design_context", "get_screenshot"])
    expect(tools?.every((tool) => tool.annotations?.readOnlyHint)).toBe(true)
    const answer = await call("get_design_context", { file: "https://www.figma.com/design/abc123/Button?node-id=1-2", depth: 3 })
    expect(JSON.stringify(answer)).toContain("Button")
    expect(JSON.stringify(answer)).not.toContain(token)
    expect(server.received.map(({ path }) => path)).toEqual(["/api.figma.com/v1/me", "/api.figma.com/v1/files/abc123/nodes?ids=1%3A2&depth=3"])
    expect(server.received.every(({ method, headers }) => method === "GET" && headers["x-figma-token"] === token)).toBe(true)
    await vault.disconnect(connector.id, owner)
    await expect(call("whoami", {})).rejects.toMatchObject({ code: "NOT_CONNECTED" })
  })

  it("returns an inline PNG and leaves credentials off the image request", async () => {
    const { server, call } = await setup()
    const answer = await call("get_screenshot", { file: "abc123", nodeId: "1:2" })
    expect(answer.content).toEqual([{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAAA" }])
    expect(server.received[1].path).toBe("/api.figma.com/v1/images/abc123?ids=1%3A2&format=png")
    expect(server.received[2].headers["x-figma-token"]).toBeUndefined()
  })

  it("rejects unknown tools, untrusted links, invalid IDs and unbounded reads before sending anything", async () => {
    const { server, call } = await setup()
    for (const file of ["https://figma.com.fake/design/a", "../me", "https://figma.com/file/a/Test?node-id=bad"]) {
      await expect(call("get_design_context", { file })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
    await expect(call("get_screenshot", { file: "abc" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(call("get_design_context", { file: "abc", depth: 100 })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(call("write", { file: "abc" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(server.received).toHaveLength(1)
  })

  it("keeps a login when one file is forbidden", async () => {
    const { vault, call } = await setup()
    await expect(call("get_design_context", { file: "Private" })).rejects.toThrow("file_content:read")
    await call("get_design_context", { file: "Other" })
    expect((await vault.connections())[0].state).toBe("connected")
  })

  it.each([401, 403, 429, 500, 302, 200])("never stores a key on failed verification (HTTP %i)", async (status) => {
    const server = await startServer((_, res) => sendJson(res, { err: token }, status, { location: "https://example.com" }))
    const vault = await openTestVault({ fetch: fetchThrough(server) })
    await expect(vault.saveKey(figma(), owner, token, yes)).rejects.toThrow(/^((?!test-token).)*$/)
    expect(await vault.connections()).toEqual([])
    expect(server.received).toHaveLength(1)
  })
})
