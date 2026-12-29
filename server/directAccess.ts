import { generateKeyPairSync, randomBytes, sign } from "node:crypto"
import type { Server } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { networkInterfaces } from "node:os"
import { createSecureContext, TLSSocket } from "node:tls"
import type { DirectAccess } from "../shared/contracts/hub"

/**
 * TLS on the server's own port, so a hub on the same network can skip the
 * tunnel this machine is registered under. The certificate is made at each
 * start and vouched for by nobody: a hub trusts it because it read it over the
 * connection it already trusts (`/api/network-info`).
 */

/** The first byte of a TLS connection; no HTTP request starts with it. */
const TLS_HANDSHAKE = 0x16
/** How long a new connection may take to say what it is, and to agree on TLS. */
const OPENING_MS = 60_000

// ── Certificate ──────────────────────────────────────────────────────

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  const size = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...size]), body])
}

const SEQUENCE = 0x30
const ECDSA_WITH_SHA256 = der(SEQUENCE, Buffer.from("06082a8648ce3d040302", "hex"))
const COMMON_NAME = Buffer.from("0603550403", "hex")

/** Node can sign a certificate but not write one, so the few fields it needs are written here. */
function selfSignedCertificate(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const name = der(SEQUENCE, der(0x31, der(SEQUENCE, COMMON_NAME, der(0x0c, Buffer.from("cogpit")))))
  const body = der(
    SEQUENCE,
    Buffer.from("a003020102", "hex"),
    der(0x02, Buffer.from([1]), randomBytes(15)),
    ECDSA_WITH_SHA256,
    name,
    der(SEQUENCE, der(0x17, Buffer.from("200101000000Z")), der(0x18, Buffer.from("99991231235959Z"))),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  )
  const certificate = der(SEQUENCE, body, ECDSA_WITH_SHA256, der(0x03, Buffer.from([0]), sign("sha256", body, privateKey)))
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`,
  }
}

// ── Listener ─────────────────────────────────────────────────────────

let active: { server: Server; cert: string } | null = null

/** Serve TLS connections on `server`'s port along with the plain ones. Returns what drops connections that never got going. */
export function attachDirectAccess(server: Server): () => void {
  // Bun reports a connection only with its first request, too late to look for TLS.
  if (process.versions.bun) return () => {}
  const [serve] = server.listeners("connection") as ((socket: Socket) => void)[]
  const { key, cert } = selfSignedCertificate()
  // Only hubs come this way, and TLS 1.3 has no renegotiation to limit.
  const secureContext = createSecureContext({ key, cert, minVersion: "TLSv1.3" })
  const opening = new Set<Socket>()

  server.removeListener("connection", serve)
  server.on("connection", (socket: Socket) => {
    const drop = () => socket.destroy()
    const timer = setTimeout(drop, OPENING_MS)
    const opened = () => {
      clearTimeout(timer)
      opening.delete(socket)
    }
    opening.add(socket)
    socket.once("close", opened)
    socket.once("error", drop)
    socket.once("readable", () => {
      const first = socket.read(1) as Buffer | null
      if (!first) return drop()
      socket.unshift(first)
      socket.removeListener("error", drop)
      if (first[0] !== TLS_HANDSHAKE) {
        opened()
        serve.call(server, socket)
        return
      }
      const secure = new TLSSocket(socket, { isServer: true, secureContext })
      // Half-open like its server's sockets, so a client leaving during the handshake closes nothing by itself.
      secure.once("end", drop)
      secure.once("secure", () => {
        opened()
        secure.removeListener("end", drop)
        serve.call(server, secure)
      })
      // A failed handshake closes the TLS side alone.
      secure.once("close", drop)
    })
  })
  const access = { server, cert }
  active = access
  server.once("close", () => {
    if (active === access) active = null
  })
  return () => {
    for (const socket of opening) socket.destroy()
  }
}

/** Where a hub on this network reaches this server directly; null while it only listens to this machine. */
export function directAccess(): DirectAccess | null {
  const address = active?.server.address() as AddressInfo | null | undefined
  if (!active || !address || (address.address !== "0.0.0.0" && address.address !== "::")) return null
  const addresses = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address)
  return { port: address.port, addresses, cert: active.cert }
}
