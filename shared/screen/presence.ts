import type { ScreenPresence } from "./types"

/** "Ana (Laptop)": who it is, and where from when that is another machine and says more than the name. */
function presenceName(presence: ScreenPresence): string {
  return presence.device && presence.device !== presence.label ? `${presence.label} (${presence.device})` : presence.label
}

/** Viewers that read the same and do the same, shown once. */
export interface PresenceGroup {
  /** Unique among the groups of one presence list. */
  key: string
  kind: ScreenPresence["kind"]
  control: boolean
  /** "this computer (2 windows)" when the same viewer is on the screen more than once. */
  name: string
}

export function groupPresence(presence: ScreenPresence[]): PresenceGroup[] {
  const groups = new Map<string, { entry: ScreenPresence; count: number }>()
  for (const entry of presence) {
    // By the fields, not the wording, which two viewers from different devices can share.
    const key = JSON.stringify([entry.kind, entry.control, entry.label, entry.device ?? null])
    const group = groups.get(key)
    if (group) group.count += 1
    else groups.set(key, { entry, count: 1 })
  }
  return [...groups].map(([key, { entry, count }]) => {
    const name = presenceName(entry)
    const times = entry.kind === "person" ? `${count} windows` : `${count}`
    return { key, kind: entry.kind, control: entry.control, name: count > 1 ? `${name} (${times})` : name }
  })
}

function listNames(groups: PresenceGroup[]): string {
  const names = groups.map((group) => group.name)
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

/** "Your screen is being controlled by A and watched by B", for the banner and the desktop indicator. */
export function presenceSentence(presence: ScreenPresence[]): string {
  const groups = groupPresence(presence)
  const controlling = groups.filter((group) => group.control)
  const watching = groups.filter((group) => !group.control)
  if (controlling.length === 0) return `Your screen is being watched by ${listNames(watching)}`
  const watched = watching.length > 0 ? ` and watched by ${listNames(watching)}` : ""
  return `Your screen is being controlled by ${listNames(controlling)}${watched}`
}
