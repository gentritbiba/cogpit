/**
 * The hub's own verdicts (`X-Cogpit-Hub-Error`) on a device it could not get a
 * token from: the device refused its credentials, did not answer, or is not
 * admitting the account right now for a reason that can pass.
 */
export const MINT_FAILURE_CODES = ["DEVICE_AUTH_FAILED", "DEVICE_UNREACHABLE", "DEVICE_REFUSED"] as const
export type MintFailureCode = (typeof MINT_FAILURE_CODES)[number]

/**
 * A device's 403 on `POST /api/auth/verify` for credentials it checked: its
 * own code and text. `retryable` says the refusal can pass without the
 * credentials changing, so the hub keeps them and tries again.
 */
export interface DeviceRefusal {
  code: string
  error: string
  retryable?: true
}

/**
 * Sent with a request that must reach a device as its sender knew it: the
 * device's registry revision when the sender's flow began. The hub refuses the
 * request, before forwarding anything, once the device's connection has
 * changed since, answering `DEVICE_CHANGED`.
 */
export const EXPECTED_DEVICE_REVISION_HEADER = "x-cogpit-device-revision"

/**
 * Set by a hub on every request and upgrade it sends to a device, so the device
 * can keep what only a person at it or signed in to it directly may change
 * (screen sharing) from being changed through a hub.
 */
export const HUB_FORWARDED_HEADER = "x-cogpit-hub-forwarded"

/**
 * Where a hub on the device's own network reaches it without the tunnel or
 * proxy it is registered under: TLS on its usual port, with a certificate only
 * that server holds the key of. Part of `/api/network-info`.
 */
export interface DirectAccess {
  port: number
  /** The device's IPv4 addresses, most of which a given hub cannot reach. */
  addresses: string[]
  /** PEM. Trusted because it was read over the device's registered connection. */
  cert: string
}
