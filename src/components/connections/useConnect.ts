import { useState } from "react"
import { pinActiveDevice } from "@/lib/device"
import { beginSignIn, usePendingSignIn, type SignInSource, type SignInTarget } from "./signIn"
import type { ConnectorAuth, MyConnection } from "../../../shared/contracts/connections"

export interface ConnectTarget extends SignInTarget {
  auth: ConnectorAuth["type"]
  keyHelp: MyConnection["keyHelp"]
}

/** Connecting one account: on the service's own page, or by pasting an API key. */
export function useConnect(target: ConnectTarget, source: SignInSource) {
  const pending = usePendingSignIn(target.id)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [enteringKey, setEnteringKey] = useState(false)

  async function connect() {
    setError(null)
    if (target.auth === "key") {
      setEnteringKey(true)
      return
    }
    setBusy(true)
    try {
      setError(await beginSignIn(target, source, pinActiveDevice()))
    } finally {
      setBusy(false)
    }
  }

  return { target, pending, busy, error, connect, enteringKey, setEnteringKey }
}

export type Connect = ReturnType<typeof useConnect>
