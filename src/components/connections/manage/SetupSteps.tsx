import type { ReactNode } from "react"
import { ExternalLink } from "lucide-react"
import { buttonVariants } from "@/components/ui/button"
import { CallbackUrlWarning } from "./CallbackUrlWarning"
import { CopyField } from "./CopyField"
import { GOOGLE_AUTH_URL, GOOGLE_CLIENTS_URL, GOOGLE_ENABLE_COMMAND, GOOGLE_ENABLE_URL } from "./googleSetup"
import { SLACK_APPS_URL, slackNewAppUrl } from "./slackSetup"

interface SetupStepsProps {
  /** Null while the server has no public address. */
  callbackUrl: string | null
}

interface GoogleStepsProps extends SetupStepsProps {
  /** For accounts outside one company's own Google Workspace, personal Google accounts among them. */
  external: boolean
}

export function GoogleSteps({ callbackUrl, external }: GoogleStepsProps) {
  return (
    <Steps>
      <Step title="Create the app">
        <p>
          Open <OutLink href={GOOGLE_AUTH_URL}>Google Auth Platform</OutLink> in the Google Cloud console and create an
          app.{" "}
          {external
            ? <>Choose <b>External</b> as its audience and publish it. Google signs people out of an unpublished app after 7 days.</>
            : <>Choose <b>Internal</b> as its audience, so only your company can use it.</>}
        </p>
      </Step>
      <Step title="Turn on the services">
        <p>
          <OutLink href={GOOGLE_ENABLE_URL}>Turn them on in the console</OutLink>, or run this in a terminal:
        </p>
        <CopyField label="command" value={GOOGLE_ENABLE_COMMAND} />
      </Step>
      <Step title="Create the client">
        <p>
          Under <OutLink href={GOOGLE_CLIENTS_URL}>Clients</OutLink>, choose <b>Create client</b>, then{" "}
          <b>Web application</b>. Add this as an authorized redirect URI, and tick{" "}
          <b>Use this client for an AI-powered agent</b>.
        </p>
        <RedirectUrl callbackUrl={callbackUrl} />
      </Step>
      <Step title="Paste what Google shows you">
        <p>Copy the client ID and the client secret into the fields below.</p>
      </Step>
    </Steps>
  )
}

interface SlackStepsProps extends SetupStepsProps {
  /** What the app may ask of an account. */
  scopes: readonly string[]
}

export function SlackSteps({ callbackUrl, scopes }: SlackStepsProps) {
  return (
    <Steps>
      <Step title="Create the app">
        <p>Slack&apos;s form opens filled in. Pick your workspace, then choose <b>Create</b>.</p>
        {callbackUrl === null ? <CallbackUrlWarning /> : (
          <a
            href={slackNewAppUrl(callbackUrl, scopes)}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonVariants({ size: "sm", className: "self-start" })}
          >
            Create the Slack app
            <ExternalLink data-icon="inline-end" />
          </a>
        )}
      </Step>
      <Step title="Let agents use it">
        <p>In the app, open <b>Agents</b> and turn on <b>Slack Model Context Protocol (MCP) Server</b>.</p>
      </Step>
      <Step title="Paste what Slack shows you">
        <p>
          Under <b>Basic Information</b> in <OutLink href={SLACK_APPS_URL}>your app</OutLink>, copy the Client ID and
          the Client Secret into the fields below.
        </p>
      </Step>
      {callbackUrl !== null && (
        <details className="pl-8 text-xs text-muted-foreground">
          <summary className="w-fit cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Using an app you already have?
          </summary>
          <div className="flex flex-col gap-2 pt-2">
            <p>Add this redirect URL to it under OAuth &amp; Permissions.</p>
            <CopyField label="redirect URL" value={callbackUrl} />
          </div>
        </details>
      )}
    </Steps>
  )
}

function RedirectUrl({ callbackUrl }: SetupStepsProps) {
  return callbackUrl === null ? <CallbackUrlWarning /> : <CopyField label="redirect URL" value={callbackUrl} />
}

function Steps({ children }: { children: ReactNode }) {
  return <ol className="flex flex-col gap-5 [counter-reset:step]">{children}</ol>
}

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="relative flex flex-col gap-2 pl-8 text-sm text-muted-foreground [counter-increment:step] before:absolute before:top-0 before:left-0 before:flex before:size-5.5 before:items-center before:justify-center before:rounded-full before:bg-muted before:text-xs before:font-medium before:text-foreground before:content-[counter(step)] [&_b]:font-medium [&_b]:text-foreground">
      <span className="font-medium text-foreground">{title}</span>
      {children}
    </li>
  )
}

function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded-sm text-foreground underline decoration-foreground/30 underline-offset-2 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </a>
  )
}
