import { useRef, useState } from "react"
import { toast } from "sonner"
import type { JsonResult } from "@/lib/jsonRequest"
import type { AdminConnectionsResponse, AdminConnector, ConnectionStatus, ConnectorPreset } from "../../../shared/contracts/connections"
import { createConnector, saveKey } from "./api"
import { announceConnectionsChanged } from "./changes"
import { providerOf } from "./manage/labels"
import { SIGNED_OUT } from "./manage/sharedTarget"
import { beginSignIn } from "./signIn"

/** What adding a built-in service needs to know: the sign-in apps there are, and what to set one up with. */
export type PresetSetup = Pick<AdminConnectionsResponse, "apps" | "presets" | "callbackUrl">

/**
 * Connecting a built-in service the caller has not added yet, in one step:
 * it is added as their own with every tool, then signed in to. A provider
 * without a sign-in app gets one set up first; a service that takes a key asks
 * for it, and is added once the key is in.
 */
export function usePresetConnect(preset: ConnectorPreset, setup: PresetSetup) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [step, setStep] = useState<"app" | "key" | null>(null)
  // Added already when signing in or the key failed: trying again uses it rather than adding another.
  const added = useRef<AdminConnector | null>(null)
  const provider = providerOf(preset)
  const appId = provider === null ? null : setup.apps.find((app) => app.provider === provider)?.id ?? null

  async function add(withApp: string | null): Promise<JsonResult<AdminConnector>> {
    if (added.current) return { ok: true, value: added.current }
    const result = await createConnector({
      presetId: preset.id,
      name: preset.name,
      kind: "personal",
      audience: { everyone: true },
      tools: { mode: "all" },
      ...(provider !== null && { appId: withApp }),
    })
    if (result.ok) added.current = result.value
    return result
  }

  async function addAndSignIn(withApp: string | null) {
    setBusy(true)
    setError(null)
    try {
      const result = await add(withApp)
      if (!result.ok) {
        setError(result.error)
        return
      }
      const { id, name, auth, setupProblem } = result.value
      // Its own row takes over from here, with the sign-in under way.
      if (auth.type === "oauth" && setupProblem === null) {
        const failed = await beginSignIn({ id, name, status: SIGNED_OUT }, "mine")
        if (failed) toast.error(failed)
      }
      announceConnectionsChanged()
    } finally {
      setBusy(false)
    }
  }

  async function saveKeyFor(key: string): Promise<JsonResult<ConnectionStatus>> {
    const result = await add(null)
    return result.ok ? saveKey(result.value.id, key) : result
  }

  function connect() {
    setError(null)
    if (preset.auth.type === "key") setStep("key")
    else if (provider !== null && appId === null) setStep("app")
    else void addAndSignIn(appId)
  }

  /** A dialog closed; one that added the service before it was done shows it among the caller's own. */
  function closeStep() {
    setStep(null)
    if (added.current) announceConnectionsChanged()
  }

  return { preset, setup, provider, busy, error, step, setStep, connect, closeStep, addAndSignIn, saveKeyFor }
}

export type PresetConnect = ReturnType<typeof usePresetConnect>
