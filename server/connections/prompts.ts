import type { IncomingMessage } from "node:http"
import { raiseHostPrompt, type HostPromptAnswer } from "../agents/hostPrompts"
import { projectElicitationSchema } from "../lib/elicitationSchema"
import type { MissionControlElicitationField } from "../../shared/contracts/agentPrompts"
import type { Connector } from "../../shared/contracts/connections"
import { googleTrainingNotice } from "../../shared/googleTrainingNotice"
import { audienceSentence, type SessionAudience } from "./audience"
import { connectionsDirectory, type ConnectionPerson } from "./directory"
import { signsInThroughService, vaultConnector } from "./service"
import type { UpstreamAnswer, UpstreamInput } from "./vault/types"

/** The cards a tool call raises in its session. Only the person it is for may answer one. */

/** How long a card waits for its person. */
export const ANSWER_WAIT_MS = 10 * 60_000

interface Card {
  sessionId: string
  person: ConnectionPerson
  connector: Connector
  signal: AbortSignal
}

function onlyFor(person: ConnectionPerson): { allows(req: IncomingMessage): boolean; label: string } {
  return {
    allows: (req) => connectionsDirectory().caller(req)?.userId === person.userId,
    label: connectionsDirectory().nameOf(person.userId),
  }
}

/** Stays up until `signal` aborts it, which a finished sign-in does, or the person says not now. `url` is the card's link. */
export function askToConnect({ sessionId, person, connector, signal }: Card, expired: boolean, url: string): Promise<HostPromptAnswer> {
  const ask = expired
    ? `Your ${connector.name} sign-in has ended. Sign in again and the agent goes on by itself.`
    : `Connect your ${connector.name} account and the agent goes on by itself.`
  return raiseHostPrompt({
    sessionId,
    serverName: connector.slug,
    displayName: connector.name,
    title: connector.name,
    // Before the link, which can take the person straight to Google's page.
    message: signsInThroughService(connector) && vaultConnector(connector).provider === "google" ? `${ask} ${googleTrainingNotice()}` : ask,
    mode: "url",
    url,
    staysOpen: true,
    acceptLabel: expired ? `Sign in to ${connector.name}` : `Connect ${connector.name}`,
    declineLabel: "Not now",
    fields: [],
    answerableBy: onlyFor(person),
  }, signal)
}

/** Whether the person lets this session, which others can see, use their own accounts. */
export function askToShare({ sessionId, person, connector, signal }: Card, audience: SessionAudience): Promise<HostPromptAnswer> {
  return raiseHostPrompt({
    sessionId,
    serverName: connector.slug,
    displayName: "Your accounts",
    title: "Your accounts",
    message: `${audienceSentence(audience)} Let this session use your own accounts, such as ${connector.name}? Whatever the agent reads stays in the chat.`,
    mode: "form",
    acceptLabel: "Use my accounts",
    declineLabel: "Not now",
    fields: [],
    answerableBy: onlyFor(person),
  }, signal)
}

/** A service that offers its own refusal among the choices, as Google does, gets no second one beside it. */
function hasRefusal(fields: readonly MissionControlElicitationField[]): boolean {
  return fields.length === 1 && (fields[0]!.options ?? []).some(({ value }) => /^DENY(_|$)/.test(value))
}

/** A form or link the service itself wants answered before it goes on. Not answered in time is declined. */
export async function askForService({ sessionId, person, connector, signal }: Card, input: UpstreamInput): Promise<UpstreamAnswer> {
  const projection = input.mode === "form" ? projectElicitationSchema(input.requestedSchema) : { fields: [] }
  // A form Cogpit cannot draw would block the call with nothing on screen.
  if (!("fields" in projection)) return { action: "decline" }
  const answer = await raiseHostPrompt({
    sessionId,
    serverName: connector.slug,
    displayName: connector.name,
    title: connector.name,
    message: input.message,
    markdown: true,
    mode: input.mode,
    ...(hasRefusal(projection.fields) && { choicesIncludeDecline: true }),
    ...(input.url !== undefined && { url: input.url }),
    fields: projection.fields,
    answerableBy: onlyFor(person),
  }, AbortSignal.any([signal, AbortSignal.timeout(ANSWER_WAIT_MS)]))
  return answer.action === "accept" ? { action: "accept", content: answer.content } : { action: answer.action }
}
