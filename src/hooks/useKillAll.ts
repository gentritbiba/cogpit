import { useCallback, useRef, useState } from "react"
import { toast } from "sonner"
import { authFetch } from "@/lib/auth"
import { pinActiveDevice, type DevicePin } from "@/lib/device"
import { useDeviceId, useMachines } from "@/contexts/DevicePaneContext"
import type { RunningProcess } from "@/components/LiveSessions/types"

async function inventory(pin: DevicePin): Promise<RunningProcess[]> {
  const response = await authFetch("/api/running-processes", { pin })
  if (!response.ok) throw new Error("Could not check running processes")
  const processes: RunningProcess[] = await response.json()
  return processes.filter((process) => process.managed)
}

export function useKillAll() {
  const deviceId = useDeviceId()
  const machine = useMachines().find((entry) => entry.id === deviceId)?.name ?? deviceId
  const [review, setReview] = useState<{ pin: DevicePin; processes: RunningProcess[] } | null>(null)
  const [killing, setKilling] = useState(false)
  const busy = useRef(false)

  const handleKillAll = useCallback(async () => {
    const pin = pinActiveDevice()
    if (busy.current || deviceId !== pin.deviceId) return
    try {
      const processes = await inventory(pin)
      if (pin.current()) setReview({ pin, processes })
    } catch {
      toast.error("Could not check running processes. Nothing was stopped.")
    }
  }, [deviceId])

  async function confirmStop() {
    if (!review || busy.current) return
    const { pin } = review
    setReview(null)
    if (!pin.current()) return
    busy.current = true
    setKilling(true)
    try {
      const response = await authFetch("/api/kill-all", { method: "POST", pin })
      if (!response.ok) throw new Error()
      const result = await response.json()
      const remaining = await inventory(pin)
      const detail = remaining.map((p) => p.sessionId ?? `PID ${p.pid}`).join(", ")
      if (!result.success || remaining.length) {
        toast.error(`${machine} · ${result.nativeInterruptFailures ?? 0} failed interrupts`, {
          description: detail ? `Still running: ${detail}` : "Check the session list before retrying.",
          duration: 12000,
        })
      } else {
        toast.success(`${machine} · Stopped ${result.killed}`)
      }
    } catch {
      toast.error(`Could not verify the stop on ${machine}. Check running sessions.`)
    } finally {
      busy.current = false
      setKilling(false)
    }
  }

  return { killing, handleKillAll, review, machine, confirmStop, cancelStop: () => setReview(null) }
}
