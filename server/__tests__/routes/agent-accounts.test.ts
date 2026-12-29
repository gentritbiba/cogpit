// @vitest-environment node
import { Readable } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { orchestrationStore } from "../../orchestration/storage"
const admin = vi.hoisted(() => vi.fn(() => true))
vi.mock("../../edition", async (load) => ({ ...await load<typeof import("../../edition")>(), mayActHostWide: admin }))

import type { Middleware, UseFn } from "../../http"
import { registerAgentAccountRoutes } from "../../routes/agent-accounts"
import { asIncomingMessage, asServerResponse } from "../http-fixtures"

function handler(): Middleware {
  let registered: Middleware | undefined
  const use: UseFn = (_path, middleware) => { registered = middleware }
  registerAgentAccountRoutes(use)
  return registered!
}

function makeResponse() {
  const raw = {
    statusCode: 200,
    headersSent: false,
    setHeader: vi.fn(),
    body: "",
    end(chunk?: string) { this.body = chunk ?? "" },
  }
  return { res: asServerResponse(raw), raw, json: () => JSON.parse(raw.body) }
}

async function get(url: string) {
  const { res, raw, json } = makeResponse()
  const next = vi.fn()
  await handler()(asIncomingMessage({ method: "GET", url }), res, next)
  return { raw, next, json }
}

async function post(url: string, body: unknown) {
  const { res, raw, json } = makeResponse()
  const next = vi.fn()
  const req = asIncomingMessage(Object.assign(Readable.from([JSON.stringify(body)]), {
    method: "POST",
    url,
    headers: {} as Record<string, string>,
  }))
  await handler()(req, res, next)
  if (!next.mock.calls.length) await vi.waitFor(() => expect(raw.setHeader).toHaveBeenCalled())
  return { raw, next, json }
}

describe("built-in account selection", () => {
  beforeEach(() => {
    admin.mockReturnValue(true)
    const store = orchestrationStore()
    store.putInstance({ id: "work", agent: "codex", label: "Work", homeDir: "/private", createdAt: 1 })
    store.setDefaultAccount("codex", "default")
  })

  it("sets the default for one provider only without exposing home paths", async () => {
    expect((await post("/codex/switch", { instanceId: "work" })).raw.statusCode).toBe(200)
    const report = (await get("/codex")).json()
    expect(report.defaultId).toBe("work")
    expect(report.accounts).toContainEqual({ id: "work", label: "Work" })
    expect((await get("/claude")).json().defaultId).toBe("default")
    expect((await post("/codex/switch", { instanceId: "default" })).json().defaultId).toBe("default")
  })

  it("rejects invalid, unknown, mismatched and archived profiles", async () => {
    expect((await post("/codex/switch", { slot: 1 })).raw.statusCode).toBe(400)
    expect((await post("/codex/switch", { instanceId: "bad" })).raw.statusCode).toBe(404)
    expect((await post("/claude/switch", { instanceId: "work" })).raw.statusCode).toBe(404)
    orchestrationStore().putInstance({ id: "work", agent: "codex", label: "Work", retired: true, homeDir: "/private", createdAt: 1 })
    expect((await post("/codex/switch", { instanceId: "work" })).raw.statusCode).toBe(404)
  })

  it("allows only an administrator to change defaults", async () => {
    admin.mockReturnValue(false)
    expect((await post("/codex/switch", { instanceId: "work" })).raw.statusCode).toBe(403)
    expect((await get("/codex?usage=1")).json().administer).toBe(false)
  })

  it("passes unknown paths along and rejects unsupported agents", async () => {
    expect((await get("/vim")).next).toHaveBeenCalled()
    expect((await get("/claude/switch/extra")).next).toHaveBeenCalled()
    expect((await get("/copilot")).raw.statusCode).toBe(404)
  })
})
