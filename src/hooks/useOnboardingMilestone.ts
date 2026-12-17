import { useEffect } from "react"
import { useDeviceScopedKey } from "@/contexts/DevicePaneContext"
import { reportUiFeature } from "@/lib/telemetry"

const visited = new Set<string>()

export function useOnboardingMilestone(feature: "setup.blocked" | "guide.open" | "guide.folder_ready", active: boolean) {
  const key = useDeviceScopedKey(feature)
  useEffect(() => {
    if (!active || visited.has(key)) return
    visited.add(key)
    reportUiFeature(feature)
  }, [key, active, feature])
}
