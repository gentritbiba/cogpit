/** What an address ends with to open the app at the connections. */
export const START_HASH = "#connections"

/** Whether the address asks for the connections, as a link to them does; true once. */
export function takeStartHash(): boolean {
  const { hash, pathname, search } = window.location
  if (hash !== START_HASH) return false
  window.history.replaceState(window.history.state, "", pathname + search)
  return true
}
