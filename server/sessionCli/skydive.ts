import { setTimeout as delay } from "node:timers/promises"
import { parseWaitSeconds } from "../lib/sessionWait"
import { LOCAL_CALLER } from "../screen/caller"
import { requireScreenMode, sendScreenInput, skydiveRequest } from "../screen/service"
import { screenAdmission } from "../screen/state"
import { sessionTitleById } from "../sessionPaths"
import { EXIT, json, parseArgs, UsageError, type CliInvocation, type CliOutput } from "./args"
import { chordCodes } from "./screenKeys"

export const SKYDIVE_USAGE = `  skydive [send] MESSAGE [--shortcut CHORD]
        Submit once to Skydive on this Mac. Only supply the user's configured
        shortcut to open a closed or hidden launcher. Requires screen control.
  skydive status | wait [--timeout SECONDS]
        Check the launcher or wait for idle. Idle doesn't verify the result.
        Check the target app. To stop a task, ask the user to press Stop.`

const MODIFIER = /^(Control|Alt|Meta|Shift)/

let submitting = false

function validShortcut(keys: string[]): boolean {
  const modifiers = keys.slice(0, -1)
  return keys.length >= 2 && modifiers.every(key => MODIFIER.test(key)) && !MODIFIER.test(keys.at(-1)!)
    && modifiers.some(key => !key.startsWith("Shift"))
}

export async function skydiveCommand(inv: CliInvocation, rest: string[]): Promise<CliOutput> {
  if (!inv.admin) throw new Error("Only an admin can use Skydive")
  if (rest[0] === "stop") throw new UsageError("Skydive tasks carry no id, so Cogpit can't tell yours from the user's. Ask the user to press Stop in Skydive.")
  const verb = ["status", "wait", "send"].includes(rest[0]) ? rest[0] : "send"
  const args = parseArgs(verb === rest[0] ? rest.slice(1) : rest,
    verb === "wait" ? ["timeout"] : verb === "send" ? ["shortcut"] : [], [])
  const text = args.positionals.join(" ")
  if (verb === "send") {
    if (!text.trim() || [...text].length > 10_000 || text.includes("\0")) throw new UsageError("Skydive needs 1–10000 characters of instructions")
  } else if (args.positionals.length) throw new UsageError(`skydive ${verb} takes no message`)
  const timeout = parseWaitSeconds(args.values.get("timeout"))
  if (timeout === null) throw new UsageError("--timeout must be a non-negative number of seconds")
  const shortcut = args.values.get("shortcut")
  const keys = shortcut === undefined ? null : chordCodes(shortcut)
  if (keys && !validShortcut(keys)) throw new UsageError("Supply the configured Skydive shortcut: its modifiers, then one key, as in ctrl+option+space")

  requireScreenMode("control")
  const admitted = screenAdmission()
  const sessionId = inv.callerSessionId
  const name = sessionId ? await sessionTitleById(sessionId).catch(() => null) : null
  const caller = { label: LOCAL_CALLER, sessionId, name: name ?? undefined }
  const status = () => skydiveRequest({ action: "status" }, caller, admitted)
  const signal = inv.signal
  signal?.throwIfAborted()
  if (verb === "status") return json(await status())
  if (verb === "wait") {
    const deadline = Date.now() + timeout * 1000
    for (;;) {
      const result = await status()
      if (result.status !== "working") return json(result, result.status === "ready" ? EXIT.ok : EXIT.needsInput)
      const left = deadline - Date.now()
      if (left <= 0) return json(result, EXIT.timedOut)
      await delay(Math.min(left, 500), undefined, { signal })
    }
  }
  if (submitting) throw new Error("Another Skydive request is in progress")
  submitting = true
  try {
    let result = await status()
    if (keys && (result.status === "closed" || result.status === "hidden")) {
      signal?.throwIfAborted()
      await sendScreenInput({ events: [{ type: "press", keys }] }, caller)
      const deadline = Date.now() + 5000
      do {
        await delay(200, undefined, { signal })
        result = await status()
      } while (Date.now() < deadline && ["closed", "hidden", "unknown"].includes(result.status))
    }
    if (result.status === "working") throw new Error("Skydive is working. Wait before sending another task.")
    if (result.status === "draft") throw new Error("Skydive has a draft. Leave it for the user.")
    if (result.status !== "ready") throw new Error(`Skydive is ${result.status}. Open Skydive in ChatGPT and leave the launcher empty.`)
    signal?.throwIfAborted()
    const sent = await skydiveRequest({ action: "send", text }, caller, admitted)
    if (sent.status !== "working") throw new Error("Skydive did not confirm submission. Check before retrying.")
    return json(sent)
  } finally {
    submitting = false
  }
}
