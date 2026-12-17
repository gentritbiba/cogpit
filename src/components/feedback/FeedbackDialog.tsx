import { useState, type FormEvent } from "react"
import { CheckCircle2, Send } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { DevicePin } from "@/lib/device"
import { jsonFetch } from "@/lib/auth"
import { useFeedbackInfo } from "./useFeedbackInfo"

const uncertain = "Couldn't confirm delivery. Your message may have arrived. It won't be resent automatically."

export default function FeedbackDialog({ close, pin }: { close: () => void; pin: DevicePin }) {
  const { info, changed } = useFeedbackInfo(pin)
  const [stale, setStale] = useState(false)
  const blocked = changed || stale
  const [message, setMessage] = useState("")
  const [email, setEmail] = useState("")
  const [include, setInclude] = useState(true)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState("")

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (sending || blocked || !message.trim()) return
    if (!pin.current()) return setStale(true)
    setSending(true)
    setError("")
    const controller = new AbortController()
    let timer: number | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => {
        controller.abort()
        reject(new Error("Delivery timeout"))
      }, 15_000)
    })
    try {
      const request = jsonFetch("/api/feedback", {
        message: message.trim(), email: email.trim() || undefined, system: include ? info?.system : undefined,
      }, { pin, signal: controller.signal })
      const response = await Promise.race([request, deadline])
      if (response.status === 201) setSent(true)
      else if (response.status === 409) setStale(true)
      else if (response.status === 429) setError("Too many messages. Try again in a minute.")
      else if (response.status === 400) setError("Check your message and email address.")
      else setError(uncertain)
    } catch {
      setError(uncertain)
    } finally {
      window.clearTimeout(timer)
      setSending(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !sending) close() }}>
      <DialogContent showCloseButton={!sending} className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Talk to the developer</DialogTitle>
          <DialogDescription>
            {sent ? "Thanks for helping improve Cogpit." : "What could make Cogpit work better for you?"}
          </DialogDescription>
        </DialogHeader>
        {sent ? (
          <>
            <p role="status" className="flex items-center gap-2 text-sm"><CheckCircle2 className="size-4 text-success" />Message sent.</p>
            <DialogFooter><Button onClick={close}>Done</Button></DialogFooter>
          </>
        ) : (
          <form className="grid gap-4 text-sm" onSubmit={submit}>
            <label className="grid gap-1.5">Message
              <Textarea required maxLength={4000} disabled={sending} className="min-h-28 max-h-52"
                placeholder="I was trying to…" value={message} onChange={e => setMessage(e.target.value)} />
            </label>
            <label className="grid gap-1.5">Email for a reply (optional)
              <Input type="email" maxLength={254} pattern="[^@\s]+@[^@\s]+\.[^@\s]+" disabled={sending} value={email} onChange={e => setEmail(e.target.value)} />
            </label>
            {info?.system && <label className="flex items-start gap-2">
              <Checkbox className="mt-0.5" checked={include} disabled={sending} onCheckedChange={setInclude} />
              <span>Include version and system
                <span className="block text-xs text-muted-foreground">{info.system}</span>
              </span>
            </label>}
            <p className="text-xs leading-relaxed text-muted-foreground">
              Sent privately to Cogpit’s developer. Stored with time and country for 90 days.
              No logs or chats attached. Leave out secrets.
            </p>
            {(blocked || error) && <p role="alert" className="text-destructive">
              {blocked ? "The device or account changed. Copy your draft and reopen this form." : error}
            </p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={sending} onClick={close}>Cancel</Button>
              <Button type="submit" disabled={!message.trim() || sending || blocked}><Send />{sending ? "Sending…" : "Send message"}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
