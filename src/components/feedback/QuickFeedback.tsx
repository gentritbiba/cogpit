import { useState } from "react"
import { Button } from "@/components/ui/button"
import { jsonFetch } from "@/lib/auth"
import type { FeedbackChoice } from "../../../shared/contracts/telemetry"
import { useFeedbackFlag } from "./preferences"
import { useFeedbackInfo } from "./useFeedbackInfo"

const options = {
  windows: [["win_shell", "Works in PowerShell"], ["win_wsl", "Works only in WSL"], ["win_neither", "Neither"]],
  trial: [["trial_ai", "I expected built-in AI"], ["trial_setup", "I need setup help"], ["trial_demo", "I wanted to try a demo"]],
} as const

type Topic = keyof typeof options

export function QuickFeedback({ topic }: { topic: Topic }) {
  const [hidden] = useFeedbackFlag("hidden")
  const [dismissed, dismiss] = useFeedbackFlag(topic)
  if (hidden || dismissed) return null
  return <Question topic={topic} dismiss={() => dismiss(true)} />
}

function Question({ topic, dismiss }: { topic: Topic; dismiss: () => void }) {
  const { info } = useFeedbackInfo()
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<"idle" | "sending" | "failed">("idle")
  if (!info?.usageData || (topic === "windows" && !info.windows)) return null

  async function send(choice: FeedbackChoice) {
    setStatus("sending")
    try {
      const res = await jsonFetch("/api/feedback/choice", { choice })
      if (res.ok && (await res.json()).recorded) return dismiss()
    } catch {
      // Keep the choices available for a manual retry.
    }
    setStatus("failed")
  }

  if (!open) return (
    <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => setOpen(true)}>
      {topic === "windows" ? "Already installed?" : "Something missing?"}
    </button>
  )

  return (
    <div className="flex basis-full flex-col gap-2 rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">
      {topic === "windows" && <p>Restart Cogpit after installing. Where does the agent work?</p>}
      <p>Tap to send one anonymous answer with usage data.</p>
      <div className="flex flex-wrap gap-1.5">
        {options[topic].map(([code, label]) => (
          <Button type="button" key={code} variant="outline" size="sm" disabled={status === "sending"} onClick={() => void send(code)}>{label}</Button>
        ))}
        <Button type="button" variant="ghost" size="sm" onClick={dismiss}>Dismiss</Button>
      </div>
      {status === "failed" && <span role="alert">Couldn't record that answer.</span>}
    </div>
  )
}
