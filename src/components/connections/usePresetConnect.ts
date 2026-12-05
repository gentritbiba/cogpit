import { useRef, useState } from "react"
import { toast } from "sonner"
import { pinActiveDevice, type DevicePin } from "@/lib/device"
import type { JsonResult } from "@/lib/jsonRequest"
import type {
  AdminConnectionsResponse,
  AdminConnector,
  ConnectionStatus,
  ConnectorPreset,
  MyConnectionsResponse,
} from "../../../shared/contracts/connections"
import { createConnector, saveKey } from "./api"
import { announceConnectionsChanged } from "./changes"
import { needsSignInApp, providerOf } from "./manage/labels"
import { SIGNED_OUT } from "./manage/sharedTarget"
import { beginSignIn, SWITCHED } from "./signIn"

/** What adding a built-in service needs to know: the sign-in apps and service there are, what to set an app up with, and for whom. */
export type PresetSetup = Pick<AdminConnectionsResponse, "apps" | "presets" | "callbackUrl" | "signInService"> & Pick<MyConnectionsResponse, "shared">

/**
 * Connecting a built-in service the caller has not added yet, in one step:
 * it is added as their own with every tool, then signed in to. A provider
 * without a sign-in app gets one set up first, unless it is Google and the
 * server has the sign-in service; a service that takes a key asks
 * for it, and is added once the key is in. Every request goes to the machine,
 * and as the account, the step began on; a switch mid-way stops it there.
 */
export function usePresetConnect(preset: ConnectorPreset, setup: PresetSetup) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [step, setStep] = useState<"app" | "key" | null>(null)
  // Added already when signing in or the key failed: trying again uses it rather than adding another.
  const added = useRef<AdminConnector | null>(null)
  const pin = useRef<DevicePin | null>(null)
  const provider = providerOf(preset)
  const appId = provider === null ? null : setup.apps.find((app) => app.provider === provider)?.id ?? null

  /** The machine the step began on, while it is still the one on screen as the same account; else null. */
  function pinned(): DevicePin | null {
    const current = pin.current ?? pinActiveDevice()
    if (!current.current()) return null
    pin.current = current
    return current
  }

  async function add(device: DevicePin, withApp: string | null): Promise<JsonResult<AdminConnector>> {
    if (added.current) return { ok: true, value: added.current }
    const result = await createConnector({
      presetId: preset.id,
      name: preset.name,
      kind: "personal",
      audience: { everyone: true },
      tools: { mode: "all" },
      ...(provider !== null && { appId: withApp }),
    }, device)
    if (result.ok) added.current = result.value
    return result
  }

  async function addAndSignIn(withApp: string | null) {
    const device = pinned()
    if (!device) return setError(SWITCHED)
    setBusy(true)
    setError(null)
    try {
      const result = await add(device, withApp)
      if (!result.ok) return setError(result.error)
      if (!device.current()) return setError(SWITCHED)
      const { id, name, auth, setupProblem } = result.value
      // Its own row takes over from here, with the sign-in under way.
      if (auth.type === "oauth" && setupProblem === null) {
        const failed = await beginSignIn({ id, name, status: SIGNED_OUT }, "mine", device)
        if (failed) toast.error(failed)
      }
      announceConnectionsChanged()
    } finally {
      setBusy(false)
    }
  }

  /** From the key dialog, pinned to where it was opened. */
  async function saveKeyFor(key: string, device: DevicePin): Promise<JsonResult<ConnectionStatus>> {
    const result = await add(device, null)
    if (!result.ok) return result
    if (!device.current()) return { ok: false, error: SWITCHED, code: null }
    return saveKey(result.value.id, key, device)
  }

  function connect() {
    setError(null)
    // A new attempt belongs to the machine and account on screen now; what an earlier one added elsewhere is not its.
    if (!pin.current?.current()) added.current = null
    pin.current = pinActiveDevice()
    if (preset.auth.type === "key") setStep("key")
    else if (needsSignInApp(provider, setup.apps, setup.signInService)) setStep("app")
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
