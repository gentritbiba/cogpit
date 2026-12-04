import { ExternalLink, Loader2 } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { Spinner } from "@/components/ui/Spinner"
import { cn } from "@/lib/utils"
import { saveKey } from "./api"
import { KeyDialog } from "./KeyDialog"
import { cancelSignIn, type PendingSignIn } from "./signIn"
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
  return (
    <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1.5", className)}>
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
