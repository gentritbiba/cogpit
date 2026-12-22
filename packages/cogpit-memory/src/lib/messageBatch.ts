// SHARED SESSION CORE: edit shared/session only; cogpit-memory copies are generated.
/**
 * Messages that waited in a session's queue and went to the agent as one
 * prompt, so they take one turn. The agent and the transcript read plain text;
 * everything that shows or indexes a prompt splits it back into its messages.
 */

const HEADER_RE = /^(\d+) queued messages, delivered together\. Handle every one of them\.\n\n/
const marker = (index: number, count: number) => `[Message ${index} of ${count}]\n`

export function formatMessageBatch(messages: readonly string[]): string {
  if (messages.length === 1) return messages[0]!
  return `${messages.length} queued messages, delivered together. Handle every one of them.\n\n${messages.map((message, i) => marker(i + 1, messages.length) + message).join("\n\n")}`
}

/** The messages a prompt carries: the prompt itself unless it is a whole batch. */
export function splitMessageBatch(text: string): string[] {
  const header = HEADER_RE.exec(text)
  if (!header) return [text]
  const count = Number(header[1])
  const messages: string[] = []
  let rest = text.slice(header[0].length)
  for (let index = 1; index <= count; index++) {
    const start = marker(index, count)
    if (!rest.startsWith(start)) return [text]
    const end = index < count ? rest.indexOf(`\n\n${marker(index + 1, count)}`) : rest.length
    if (end === -1) return [text]
    messages.push(rest.slice(start.length, end))
    rest = rest.slice(end + 2)
  }
  return messages.length ? messages : [text]
}
