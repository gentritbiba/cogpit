import type { ScreenPresence } from "./types"

/** "Ana (Laptop)": who it is, and where from when that is another machine and says more than the name. */
export function presenceName(presence: ScreenPresence): string {
  return presence.device && presence.device !== presence.label ? `${presence.label} (${presence.device})` : presence.label
}

function listNames(entries: ScreenPresence[]): string {
  const names = entries.map(presenceName)
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

/** "Your screen is being controlled by A and watched by B", for the banner and the desktop indicator. */
export function presenceSentence(presence: ScreenPresence[]): string {
  const controlling = presence.filter((entry) => entry.control)
  const watching = presence.filter((entry) => !entry.control)
  if (controlling.length === 0) return `Your screen is being watched by ${listNames(watching)}`
  const watched = watching.length > 0 ? ` and watched by ${listNames(watching)}` : ""
  return `Your screen is being controlled by ${listNames(controlling)}${watched}`
}
