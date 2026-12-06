import type { LookupAddress } from "node:dns"
import { lookup as dnsLookup } from "node:dns/promises"
import { connect as connectTcp, isIP } from "node:net"
import { connect as connectTls } from "node:tls"
import ipaddr from "ipaddr.js"
import { isPublicAddress } from "../../plugins/httpsTransport"
import { hostOf, isLoopback, portOf, RequestError } from "./http"
import { connectTo, type Accepts, type Connect, type Reach } from "./smallRequest"

/**
 * Where a service may send the vault. Its metadata, its sign-in and their
 * redirects name addresses of their own, and a name may lead inside this
 * computer or its network whatever it looks like. The addresses an admin set
 * up are theirs to choose.
 */

const PROOF_MS = 5_000
const ACCEPT_MS = 3_000

export interface Network {
  lookup(hostname: string): Promise<LookupAddress[]>
  accepts: Accepts
  connect: Connect
  /** Whether what listens at `address` holds the certificate of `url`'s host. */
  holdsCertificate(url: URL, address: string): Promise<boolean>
}

export const systemNetwork: Network = {
  lookup: (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
  accepts: ({ address, family }, port) => new Promise((resolve) => {
    const socket = connectTcp({ host: address, family, port })
    const done = (accepted: boolean) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(accepted)
    }
    const timer = setTimeout(() => done(false), ACCEPT_MS)
    socket.once("connect", () => done(true))
    socket.on("error", () => done(false))
  }),
  connect: connectTo,
  holdsCertificate: (url, address) => new Promise((resolve) => {
    const socket = connectTls({ host: address, port: portOf(url), servername: url.hostname })
    const done = (held: boolean) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(held)
    }
    const timer = setTimeout(() => done(false), PROOF_MS)
    socket.once("secureConnect", () => done(socket.authorized))
    socket.on("error", () => done(false))
  }),
}

type Place = "public" | "network" | "computer"

function placeOf({ address, family }: LookupAddress): Place {
  if (isPublicAddress(address, family)) return "public"
  // An unspecified address reaches this computer too.
  const range = ipaddr.isValid(address) ? ipaddr.process(address).range() : null
  return range === "loopback" || range === "unspecified" ? "computer" : "network"
}

export function createReach(network: Pick<Network, "lookup" | "holdsCertificate">): Reach {
  async function addressesOf(url: URL): Promise<LookupAddress[]> {
    const hostname = hostOf(url)
    const family = isIP(hostname)
    if (family !== 0) return [{ address: hostname, family }]
    const addresses = await network.lookup(hostname).catch(() => [])
    if (addresses.length === 0) throw new RequestError("unreachable")
    return addresses
  }

  /** Whether a configured service is where `place` says, beyond what its own name server claims. */
  async function isIn(service: URL, place: Place): Promise<boolean> {
    const addresses = await addressesOf(service)
    const places = addresses.map(placeOf)
    if (places.includes("public") || (place === "computer" && places.includes("network"))) return false
    if (isLoopback(service) || isIP(hostOf(service)) !== 0) return true
    for (const { address } of addresses) if (await network.holdsCertificate(service, address)) return true
    return false
  }

  return async (url, configured) => {
    const addresses = await addressesOf(url)
    if (configured.some(({ hostname }) => hostname === url.hostname)) return addresses
    const places = addresses.map(placeOf)
    if (places.every((place) => place === "public")) return addresses
    const place = places.includes("computer") ? "computer" : "network"
    for (const service of configured) if (await isIn(service, place)) return addresses
    throw new RequestError("inside")
  }
}
