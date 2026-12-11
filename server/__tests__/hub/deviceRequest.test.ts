// @vitest-environment node
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { DeviceResponseTooLargeError, sendDeviceRequest } from "../../hub/deviceRequest"
import type { HubDevice } from "../../hub/registry"

let server: Server
let device: HubDevice

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "image/png" })
    // In pieces, so the limit is passed partway through the body.
    for (let index = 0; index < 8; index++) res.write(Buffer.alloc(512))
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  device = { id: "dev_test", name: "laptop", host: "127.0.0.1", port: (server.address() as AddressInfo).port, auth: "none", addedAt: 0 }
})

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

describe("sendDeviceRequest", () => {
  it("fails a response past its limit with the typed error, not an abort", async () => {
    const sending = sendDeviceRequest({ device, token: null, method: "GET", path: "/api/screen/screenshot", maxResponseBytes: 1024 })
    await expect(sending).rejects.toBeInstanceOf(DeviceResponseTooLargeError)
    await expect(sending).rejects.toMatchObject({ limit: 1024, message: 'Response from device "laptop" exceeds its limit' })
  })

  it("reads a response within its limit", async () => {
    const answer = await sendDeviceRequest({ device, token: null, method: "GET", path: "/api/screen/screenshot", maxResponseBytes: 4096 })
    expect(answer.body.length).toBe(4096)
  })
})
