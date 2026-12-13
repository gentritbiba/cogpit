import { useId, useState } from "react"
import { ExternalLink, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Button, buttonVariants } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/Spinner"
import { cn } from "@/lib/utils"
import { googleTrainingNotice } from "../../../shared/googleTrainingNotice"
import { saveKey } from "./api"
import { PROVIDER_LABEL } from "./manage/labels"
import { KeyDialog } from "./KeyDialog"
import { cancelSignIn, sendSignInCode, switchToCode, usePendingCode, type PendingSignIn } from "./signIn"
import type { Connect } from "./useConnect"

interface ConnectButtonProps {
  connect: Connect
  size?: "xs" | "sm"
  className?: string
}

/** "Connect", or the way back in once a sign-in ran out; nothing while one is under way. */
export function ConnectButton({ connect, size = "sm", className }: ConnectButtonProps) {
  const { target, pending, busy } = connect
  if (pending) return null
  const expired = target.status.state === "expired"
  const label = expired ? "Sign in again" : "Connect"
  return (
    <Button
      size={size}
      variant={expired ? "outline" : "default"}
      disabled={busy}
      aria-label={expired ? `${label} to ${target.name}` : `${label} ${target.name}`}
      onClick={() => void connect.connect()}
      className={cn(expired && "border-warning/40 text-warning hover:bg-warning/10 hover:text-warning", className)}
    >
      {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
      {label}
    </Button>
  )
}

/** What goes with a connect button, wherever the row has room for it: waiting, trouble, and the API key dialog. */
export function ConnectProgress({ connect, className }: { connect: Connect; className?: string }) {
  const { target, pending, error, enteringKey, setEnteringKey } = connect
  return (
    <>
      {pending && <WaitingForSignIn pending={pending} className={className} />}
      {error && <FieldError className={className}>{error}</FieldError>}
      {target.auth === "key" && (
        <KeyDialog
          target={{ name: target.name, keyHelp: target.keyHelp, save: (key, pin) => saveKey(target.id, key, pin) }}
          open={enteringKey}
          onOpenChange={setEnteringKey}
        />
      )}
    </>
  )
}

function WaitingForSignIn({ pending, className }: { pending: PendingSignIn; className?: string }) {
  const code = usePendingCode(pending.id)
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <WaitingLine pending={pending} />
      {code !== null && <CodeEntry pending={pending} wrong={code === "wrong"} />}
      {/* Only the sign-in service signs in with Cogpit's own Google app, whose users Google's Limited Use rules cover. */}
      {pending.provider === "google" && <TrainingNotice />}
    </div>
  )
}

function TrainingNotice() {
  return <p className="text-xs text-muted-foreground">{googleTrainingNotice()}</p>
}

/** The code the provider's page shows once a sign-in through the sign-in service reached it from another computer than this Cogpit's. */
function CodeEntry({ pending, wrong }: { pending: PendingSignIn; wrong: boolean }) {
  const id = useId()
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const problem = error ?? (wrong ? "That code is not right. Check it and enter it again." : null)

  async function send() {
    setBusy(true)
    try {
      setError(await sendSignInCode(pending.id, code))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      <label htmlFor={id} className="text-sm text-foreground">Enter the code {PROVIDER_LABEL[pending.provider ?? "google"]}&apos;s page shows</label>
      <div className="flex gap-2">
        <Input
          id={id}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          maxLength={12}
          className="w-36 font-mono uppercase tracking-widest"
        />
        <Button type="submit" size="sm" disabled={busy || code.trim() === ""}>Connect</Button>
      </div>
      {problem && <FieldError>{problem}</FieldError>}
    </form>
  )
}

function WaitingLine({ pending }: { pending: PendingSignIn }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      <span role="status" className="flex min-w-0 flex-1 basis-52 items-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-3.5 shrink-0" />
        Waiting for you to finish signing in…
      </span>
      <span className="flex items-center gap-1">
        {/* A link, because a browser that blocked the page's own window still opens one. */}
        <a
          href={pending.url}
          target="_blank"
          rel="noopener noreferrer"
          className={buttonVariants({ variant: pending.blocked ? "default" : "ghost", size: "xs" })}
        >
          {pending.blocked ? "Open sign-in page" : "Open again"}
          <ExternalLink data-icon="inline-end" />
        </a>
        {/* Coming back to this computer can fail, as where a browser will not open its address. */}
        {pending.handoff === "return" && (
          <Button variant="ghost" size="xs" onClick={() => void codeInstead(pending.id)}>
            Use a code instead
          </Button>
        )}
        <Button
          variant="ghost"
          size="xs"
          aria-label={`Cancel signing in to ${pending.name}`}
          onClick={() => void cancelSignIn(pending.id)}
        >
          Cancel
        </Button>
      </span>
    </div>
  )
}

async function codeInstead(id: string): Promise<void> {
  const failed = await switchToCode(id)
  if (failed) toast.error(failed)
}
