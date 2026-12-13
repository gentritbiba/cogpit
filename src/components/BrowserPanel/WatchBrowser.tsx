import { createContext, useContext, useState, type ReactNode } from "react"
import { activityOf, type BrowserAgentActivity } from "../../../shared/session/browserActivity"
import type { ToolCall } from "../../../shared/session/types"
import { BUILT_IN_WORKSPACE_PANEL_IDS } from "@/plugins/builtInPanelIds"
import { Button } from "@/components/ui/button"

interface BrowserTarget {
  requested: BrowserAgentActivity | null
  watch: (activity: BrowserAgentActivity) => void
  clear: () => void
}

const Target = createContext<BrowserTarget | null>(null)

export function BrowserTargetProvider({ children, sessionId, open }: {
  children: ReactNode
  sessionId: string | null
  open?: (panel: string) => void
}) {
  const [target, setTarget] = useState<{ sessionId: string; call: BrowserAgentActivity } | null>(null)
  if (target && target.sessionId !== sessionId) setTarget(null)
  return <Target.Provider value={open && sessionId ? {
    requested: target?.sessionId === sessionId ? target.call : null,
    watch(call) {
      setTarget({ sessionId, call: { ...call } })
      open(BUILT_IN_WORKSPACE_PANEL_IDS.browser)
    },
    clear() { setTarget(null) },
  } : null}>{children}</Target.Provider>
}

export function useBrowserTarget() {
  return useContext(Target)
}

export function WatchBrowser({ call }: { call: ToolCall }) {
  const target = useBrowserTarget()
  const activity = target && activityOf(call)
  if (!activity) return null
  return <Button size="xs" variant="outline" onClick={() => target.watch(activity)}>
    Watch · {activity.session}
  </Button>
}
