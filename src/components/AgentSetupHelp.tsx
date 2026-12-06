import { useEffect, useState } from "react"
import { ArrowRight, Check, Copy, ExternalLink, LogIn, PackageX, X, XCircle } from "lucide-react"

import { openAgentCheck } from "@/components/AgentCheck/AgentCheckHost"
import { Button } from "@/components/ui/button"
import { useCapability } from "@/hooks/useCapability"
import { useCopyWithFeedback } from "@/hooks/useCopyWithFeedback"
import { descriptorFor, type AgentKind } from "@/lib/agents"
import { agentAvailability, refreshAgentAvailability, useAgentAvailability } from "@/lib/agents/availability"
import { useContinueWith } from "@/lib/agents/continueWith"
import { agentShortName } from "@/lib/agents/presentation"
import { startAgentSignIn, useCanRunSignIn, useSignInCommand, type SignInTarget } from "@/lib/agents/signIn"
import { cn } from "@/lib/utils"
import {
  agentFailureTitle,
  agentNotInstalledTitle,
  agentSignedOutTitle,
  type AgentFailure,
} from "../../shared/session/agentFailures"

/**
 * What to do when an agent cannot run: install it, or sign it in. Written for
 * someone who has never used the agent's CLI, so each card names the problem
 * in one sentence and offers one action.
 */

function CopyableCommand({ command }: { command: string }) {
  const [copied, copy] = useCopyWithFeedback()
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-md border bg-muted/40 py-0.5 pl-2 pr-0.5">
      <code className="min-w-0 flex-1 truncate font-mono text-xs" title={command}>{command}</code>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={() => copy(command)}
        aria-label={copied ? "Command copied" : "Copy command"}
        title={copied ? "Copied" : "Copy"}
      >
        {copied ? <Check /> : <Copy />}
      </Button>
    </div>
  )
}

/** Install page link plus the install command, for an agent this computer does not have. */
export function AgentInstallHelp({ kind, className }: { kind: AgentKind; className?: string }) {
  const installPage = descriptorFor(kind).cli.install?.page
  // The server says which command fits the machine the agent would run on.
  const command = agentAvailability(useAgentAvailability(), kind)?.installCommand
  return (
    <div role="status" className={cn("flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/5 px-3 py-2.5 text-sm", className)}>
      <div className="flex items-center gap-2 font-medium">
        <PackageX className="size-4 shrink-0 text-warning" />
        {agentNotInstalledTitle(kind)}
      </div>
      <p className="text-xs text-muted-foreground">Install it, then try again.</p>
      <div className="flex flex-wrap items-center gap-2">
        {installPage && (
          <Button
            variant="outline"
            size="xs"
            render={<a href={installPage} target="_blank" rel="noopener noreferrer" />}
            nativeButton={false}
          >
            <ExternalLink data-icon="inline-start" />
            How to install
          </Button>
        )}
        {command && <CopyableCommand command={command} />}
      </div>
    </div>
  )
}

/** No agent on this machine can take a task: how to change that, for whoever can. */
export function NoAgentReady({ className }: { className?: string }) {
  const ownsMachine = useCapability("configWrite")
  return (
    <div role="status" className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/40 bg-warning/5 px-3 py-2.5 text-sm", className)}>
      <PackageX className="size-4 shrink-0 text-warning" />
      <span className="min-w-0 flex-1">
        <span className="font-medium">No AI is ready here yet.</span>{" "}
        <span className="text-muted-foreground">
          {ownsMachine ? "Install one, or sign in to one you have." : "Ask the person who runs Cogpit to sign one in."}
        </span>
      </span>
      {ownsMachine && <Button size="sm" onClick={openAgentCheck}>Set up</Button>}
    </div>
  )
}

/**
 * The agent's login is missing or no longer works. Its own sign-in runs in
 * Cogpit's terminal; where there is none, the command is shown to copy.
 */
export function AgentSignInCard({ target, detail, unanswered = false, className = "mx-4 my-3", onDismiss }: {
  /** The agent, and the account instance the session runs under. */
  target: SignInTarget
  /** A message is waiting for an answer, which another agent could give. */
  unanswered?: boolean
  /** The agent's own words, when it said why. */
  detail?: string
  className?: string
  onDismiss?: () => void
}) {
  const canRun = useCanRunSignIn()
  const ownsMachine = useCapability("configWrite")
  const [started, setStarted] = useState(false)
  const command = useSignInCommand(target)
  const another = useContinueWith(target.kind)
  const other = unanswered ? another : null
  useEffect(() => { void refreshAgentAvailability() }, [target.kind])

  let advice = "Ask the person who runs Cogpit to sign this account in."
  if (started) advice = "Finish signing in in the terminal below, then send your message again."
  else if (other) advice = `Your message wasn't answered. Send it to ${agentShortName(other.kind)} instead.`
  else if (canRun || ownsMachine && (command || !target.instanceId)) advice = "Sign in once, then send your message again."

  return (
    <div role="alert" data-agent-sign-in className={cn("flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm", className)}>
      <div className="flex items-center gap-2 font-medium text-destructive">
        <LogIn className="size-4 shrink-0" />
        <span className="flex-1">{agentSignedOutTitle(target.kind)}</span>
        {onDismiss && (
          <Button variant="ghost" size="icon-xs" onClick={onDismiss} className="text-muted-foreground" aria-label="Dismiss">
            <X />
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{advice}</p>
      {detail && ownsMachine && <p className="text-xs text-muted-foreground/80">It said: {detail}</p>}
      {(other || canRun) && (
        <div className="flex flex-wrap items-center gap-2">
          {other && (
            <Button size="sm" onClick={other.start}>
              Continue with {agentShortName(other.kind)}
              <ArrowRight data-icon="inline-end" />
            </Button>
          )}
          {canRun && (
            <Button size="sm" variant={started || other ? "outline" : "default"} onClick={() => setStarted(startAgentSignIn(target))}>
              <LogIn data-icon="inline-start" />
              {started ? "Open sign-in again" : "Sign in"}
            </Button>
          )}
        </div>
      )}
      {!canRun && ownsMachine && command && (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Run this on the computer running Cogpit:</span>
          <CopyableCommand command={command} />
        </div>
      )}
    </div>
  )
}

/**
 * The agent's login ends soon. Quieter than the sign-in card: everything still
 * works, and signing in again now keeps it that way.
 */
export function AgentSignInEndingNotice({ target, endsAt, className, onDismiss }: {
  target: SignInTarget
  /** ISO instant the agent reported. */
  endsAt: string
  className?: string
  onDismiss: () => void
}) {
  const canRun = useCanRunSignIn()
  const command = useSignInCommand(target)
  const [copied, copy] = useCopyWithFeedback()
  const date = new Date(endsAt).toLocaleDateString([], { month: "short", day: "numeric" })
  return (
    <div role="status" data-agent-sign-in-ending className={cn("flex items-center gap-2 text-xs text-muted-foreground", className)}>
      <LogIn className="size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 truncate">
        {descriptorFor(target.kind).displayName}'s sign-in ends around {date}. Sign in again to keep sessions running.
      </span>
      {canRun ? (
        <Button variant="ghost" size="xs" onClick={() => startAgentSignIn(target)}>Sign in</Button>
      ) : command && (
        <Button variant="ghost" size="xs" onClick={() => copy(command)} title={command}>
          {copied ? "Copied" : "Copy sign-in command"}
        </Button>
      )}
      <Button variant="ghost" size="icon-xs" onClick={onDismiss} aria-label="Dismiss">
        <X />
      </Button>
    </div>
  )
}

/** A turn that ended on an error instead of a reply, in the conversation's last status slot. */
export function AgentFailureNotice({ target, failure }: { target: SignInTarget; failure: AgentFailure }) {
  const { kind } = target
  if (failure.reason === "not_signed_in") return <AgentSignInCard target={target} detail={failure.message} unanswered />
  if (failure.reason === "not_installed") return <AgentInstallHelp kind={kind} className="mx-4 my-3" />
  return (
    <div role="status" data-agent-failed className="flex min-w-0 items-center gap-2.5 px-4 py-3">
      <XCircle className="size-4 shrink-0 text-destructive" />
      <span className="shrink-0 text-xs font-medium text-destructive">{agentFailureTitle(kind, failure)}</span>
      <span className="truncate text-xs text-muted-foreground" title={failure.message}>{failure.message.split("\n", 1)[0]}</span>
    </div>
  )
}
