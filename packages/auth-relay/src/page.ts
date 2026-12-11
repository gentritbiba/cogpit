/**
 * The page Google or Slack sends the browser back to. It shows nothing of the request
 * but, for a Cogpit the browser is not on the same computer as, the completion
 * code its person types into that Cogpit: Cogpit, not this page, says whether
 * the account is connected.
 */

export type PageKind = "code" | "cancelled" | "refused" | "over" | "answered" | "elsewhere" | "invalid" | "busy"

const LABELS = { google: "Google", slack: "Slack" } as const

const PAGES: Record<PageKind, { status: number; heading: (label: string) => string; detail: string }> = {
  code: {
    status: 200,
    heading: () => "Signed in. One step left",
    detail: "Enter this code in Cogpit, where you chose Connect. Only enter it in your own Cogpit: whoever has it gets this access.",
  },
  cancelled: { status: 200, heading: () => "Sign-in cancelled", detail: "Nothing was connected. You can close this tab." },
  refused: { status: 200, heading: (label) => `${label} did not sign you in`, detail: "Go back to Cogpit to see why." },
  over: { status: 410, heading: () => "This sign-in is over", detail: "If Cogpit shows the account as connected, you are done. Otherwise start again from Connections." },
  answered: { status: 409, heading: () => "This sign-in already came back", detail: "You can close this tab and go back to Cogpit." },
  elsewhere: { status: 403, heading: () => "This sign-in belongs to another browser", detail: "Finish it in the browser where you chose Connect in Cogpit, or start again from Connections." },
  invalid: { status: 400, heading: () => "Nothing to sign in to", detail: "Start the sign-in from Connections in Cogpit." },
  busy: { status: 429, heading: () => "Too many sign-ins", detail: "Wait a minute, then start again from Connections in Cogpit." },
}

const STYLE = [
  ":root{color-scheme:light dark}",
  "body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 ui-sans-serif,system-ui,sans-serif;background:#fafafa;color:#18181b}",
  "main{width:min(26rem,calc(100vw - 3rem));text-align:center}",
  "h1{font-size:1.25rem;font-weight:600;margin:0 0 .5rem}",
  "p{margin:0;color:#52525b}",
  ".code{margin:.5rem 0 1rem;font:600 2rem/1.2 ui-monospace,monospace;letter-spacing:.15em;color:inherit}",
  "@media (prefers-color-scheme:dark){body{background:#18181b;color:#fafafa}p{color:#a1a1aa}}",
].join("")

/** `code` is a completion code, shown for kind `code`: letters and digits alone, so it needs no escaping. */
export function page(kind: PageKind, provider: keyof typeof LABELS, code?: string): Response {
  const { status, detail } = PAGES[kind]
  const heading = PAGES[kind].heading(LABELS[provider])
  const shown = code === undefined ? "" : `<p class="code">${code.slice(0, 3)}-${code.slice(3)}</p>`
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title><style>${STYLE}</style></head><body><main><h1>${heading}</h1>${shown}<p>${detail}</p></main></body></html>`
  return new Response(html, {
    status,
    headers: {
      ...(kind === "busy" && { "retry-after": "60" }),
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  })
}
