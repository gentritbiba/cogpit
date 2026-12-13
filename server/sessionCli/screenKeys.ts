import { UsageError } from "./args"

/** Friendly key names agents type, mapped to W3C `KeyboardEvent.code` names. */
const ALIASES: Record<string, string> = {
  ctrl: "ControlLeft", control: "ControlLeft",
  shift: "ShiftLeft",
  alt: "AltLeft", option: "AltLeft", opt: "AltLeft",
  cmd: "MetaLeft", command: "MetaLeft", super: "MetaLeft", win: "MetaLeft", windows: "MetaLeft", meta: "MetaLeft",
  enter: "Enter", return: "Enter",
  esc: "Escape", escape: "Escape",
  tab: "Tab", space: "Space",
  backspace: "Backspace", delete: "Delete", del: "Delete", insert: "Insert", ins: "Insert",
  home: "Home", end: "End", pageup: "PageUp", pgup: "PageUp", pagedown: "PageDown", pgdn: "PageDown",
  up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
  capslock: "CapsLock", printscreen: "PrintScreen", menu: "ContextMenu",
  minus: "Minus", "-": "Minus", equal: "Equal", "=": "Equal",
  "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", ";": "Semicolon", "'": "Quote",
  comma: "Comma", ",": "Comma", period: "Period", ".": "Period", slash: "Slash", "/": "Slash", "`": "Backquote",
  volumeup: "AudioVolumeUp", volumedown: "AudioVolumeDown", mute: "AudioVolumeMute",
  playpause: "MediaPlayPause", nexttrack: "MediaTrackNext", prevtrack: "MediaTrackPrevious",
}

/** One key: an alias, a letter, a digit, F1–F24, or a `code` name as is (the core refuses unknown ones). */
export function keyCode(name: string): string {
  const lower = name.toLowerCase()
  const alias = ALIASES[lower]
  if (alias) return alias
  if (/^[a-z]$/.test(lower)) return `Key${lower.toUpperCase()}`
  if (/^[0-9]$/.test(lower)) return `Digit${lower}`
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower.toUpperCase()
  if (/^[A-Z][A-Za-z0-9]+$/.test(name)) return name
  throw new UsageError(`Unknown key "${name}"; use names like ctrl, shift, alt, cmd, enter, esc, tab, a, 5, f5, or a KeyboardEvent.code such as KeyA`)
}

/** `ctrl+shift+t` → the chord's codes, in the order they go down. */
export function chordCodes(chord: string): string[] {
  const parts = chord.split("+")
  if (parts.some((part) => part === "")) throw new UsageError(`Cannot read the key combination "${chord}"; join keys with +, as in ctrl+shift+t`)
  return parts.map(keyCode)
}
