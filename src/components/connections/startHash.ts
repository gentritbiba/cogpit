import { getActiveDeviceId, getActiveIdentity, pinActiveDevice, type DevicePin } from "@/lib/device"

/** What an address ends with to open the app at the connections. */
export const START_HASH = "#connections"

const CARD_HASH = `${START_HASH}/card/`

/** The connections, opened for the card whose link could not be followed from where it was shown. */
export function cardStartHash(token: string): string {
  return `${CARD_HASH}${encodeURIComponent(token)}`
}

/**
 * The card the address opened the connections for, with the machine, its
 * connection and the account it was opened as: its link is that server's, and
 * goes to no other. The account is the first one signed in, when none was yet.
 */
let fromCard: { token: string; deviceId: string; revision: number; account: string | null } | null = null

function forgetCard(): void {
  fromCard = null
  window.removeEventListener("cogpit-device-changed", forgetCard)
  window.removeEventListener("cogpit-identity-changed", identityChanged)
  window.removeEventListener("popstate", historyMoved)
}

/** Back or Forward to another machine is a switch too, which no event of the switcher's says. */
function historyMoved(): void {
  if (fromCard !== null && getActiveDeviceId() !== fromCard.deviceId) forgetCard()
}

/** The first account signed in is the card's; a switch to another leaves the card behind. */
function identityChanged(): void {
  if (fromCard === null) return
  const now = getActiveIdentity()
  if (fromCard.account === null) fromCard.account = now
  else if (fromCard.account !== now) forgetCard()
}

/** Whether the address asks for the connections, as a link to them does; true once. */
export function takeStartHash(): boolean {
  const { hash, pathname, search } = window.location
  if (hash !== START_HASH && !hash.startsWith(CARD_HASH)) return false
  const token = hash.startsWith(CARD_HASH) ? decodeURIComponent(hash.slice(CARD_HASH.length)) : ""
  if (token !== "") {
    forgetCard()
    const { deviceId, revision, account } = pinActiveDevice()
    fromCard = { token, deviceId, revision, account }
    // A switch of machine or account leaves it behind, there and then.
    window.addEventListener("cogpit-device-changed", forgetCard)
    window.addEventListener("cogpit-identity-changed", identityChanged)
    window.addEventListener("popstate", historyMoved)
  }
  window.history.replaceState(window.history.state, "", pathname + search)
  return true
}

/**
 * The card the connections were opened for, for the first sign-in begun on the
 * same machine, connection and account, which then answers for it; null for any
 * other. Seen on another, it is dropped: a switch leaves it behind.
 */
export function takeCardFor(pin: DevicePin): string | null {
  const card = fromCard
  forgetCard()
  if (card === null || !pin.current() || card.deviceId !== pin.deviceId || card.revision !== pin.revision) return null
  return card.account === null || card.account === pin.account ? card.token : null
}

export function __resetStartHashForTest(): void {
  forgetCard()
}
