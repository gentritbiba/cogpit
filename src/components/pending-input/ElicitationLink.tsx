import { useState } from "react"
import { ExternalLink } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/Spinner"
import { cardStartHash, START_HASH } from "@/components/connections/startHash"
import { useDeviceId } from "@/contexts/DevicePaneContext"
import type { ElicitationAnswer } from "@/lib/agentPromptsApi"
import { deviceLink, LOCAL_DEVICE_ID } from "@/lib/device"
import type { MissionControlElicitation } from "../../../shared/contracts/agentPrompts"
import { CARD_CALLBACK_HOST, CONNECTION_START_PATH } from "../../../shared/contracts/connections"

/**
 * Where a card's sign-in comes back to once the person signed in: the public
 * address its link was given at, or `http://127.0.0.1:<port>` for one given
 * without, `here` being the page that machine served. Null for a link that is
 * not a sign-in's.
 */
function signInReturnsTo(url: string, here: URL): string | null {
  if (url.startsWith(`${CONNECTION_START_PATH}/`)) return `http://${CARD_CALLBACK_HOST}:${here.port}`
  try {
    const link = new URL(url)
    return link.pathname.startsWith(`${CONNECTION_START_PATH}/`) ? link.origin : null
  } catch {
    return null
  }
}

/** The card a sign-in link starts for. */
function cardOf(url: string): string | null {
  const path = url.startsWith("/") ? url : URL.canParse(url) ? new URL(url).pathname : ""
  return path.startsWith(`${CONNECTION_START_PATH}/`) ? path.slice(CONNECTION_START_PATH.length + 1) || null : null
}

/**
 * Where a card's link opens, on the machine the request came from. A sign-in
 * that would come back anywhere but the address this browser is at, which is
 * only ever this machine's, signs in from that machine's Connections page
 * instead, which comes back to the address the browser reached it at, and
 * answers for the card.
 */
function linkOnDevice(url: string, deviceId: string, here: URL): string {
  const returnsTo = signInReturnsTo(url, here)
  const opensHere = returnsTo === null || (deviceId === LOCAL_DEVICE_ID && returnsTo === here.origin)
  if (opensHere) return deviceLink(url, deviceId)
  const card = cardOf(url)
  return deviceLink(`/${card === null ? START_HASH : cardStartHash(card)}`, deviceId)
}

interface ElicitationLinkProps {
  request: MissionControlElicitation
  url: string
  responding: boolean
  onAnswer: (requestId: string, answer: ElicitationAnswer) => void
}

/** Opens the link a request asks for. Opening it is the answer, unless the request stays open until its work is done. */
export function ElicitationLink({ request, url, responding, onAnswer }: ElicitationLinkProps) {
  const [opened, setOpened] = useState(false)
  const waiting = opened && request.staysOpen
  // The request's machine is this pane's, whose server may have given a link only it can answer.
  const deviceId = useDeviceId()

  function open() {
    window.open(linkOnDevice(url, deviceId, new URL(window.location.href)), "_blank", "noopener,noreferrer")
    setOpened(true)
    if (!request.staysOpen) onAnswer(request.requestId, { action: "accept" })
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {waiting ? (
        <>
          <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="size-3.5" />
            Waiting for you to finish…
          </span>
          <Button variant="outline" size="sm" disabled={responding} onClick={open}>
            Open again
            <ExternalLink data-icon="inline-end" />
          </Button>
        </>
      ) : (
        <Button size="sm" disabled={responding} onClick={open}>
          {request.acceptLabel ?? "Open link"}
          <ExternalLink data-icon="inline-end" />
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        disabled={responding}
        onClick={() => onAnswer(request.requestId, { action: "decline" })}
      >
        {request.declineLabel ?? "Decline"}
      </Button>
    </div>
  )
}
