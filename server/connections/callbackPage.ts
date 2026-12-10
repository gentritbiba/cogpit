import { randomBytes } from "node:crypto"
import type { ServerResponse } from "node:http"

/**
 * The page a service sends the browser back to. The session cookie is
 * SameSite=Strict and does not come with that redirect, so the page posts the
 * answer back to the address it was served at, where it does. It shows no request data as markup:
 * everything it says arrives as JSON and is set as text.
 */

const STYLE = `
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 ui-sans-serif,system-ui,sans-serif;background:#fafafa;color:#18181b}
main{width:min(26rem,calc(100vw - 3rem));text-align:center}
h1{font-size:1.25rem;font-weight:600;margin:0 0 .5rem}
p{margin:0 0 1.25rem;color:#52525b}
button{font:inherit;font-weight:500;padding:.55rem 1.1rem;border-radius:.5rem;border:0;background:#18181b;color:#fafafa;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
button[hidden]{display:none}
a{color:inherit}
label{display:block;font-size:.875rem;margin:0 0 .25rem}
input{font:600 1.25rem/1.2 ui-monospace,monospace;letter-spacing:.1em;text-align:center;width:10rem;padding:.4rem;margin:0 0 1rem;border:1px solid #d4d4d8;border-radius:.5rem;background:transparent;color:inherit}
.problem{color:#b91c1c}
@media (prefers-color-scheme:dark){body{background:#18181b;color:#fafafa}p{color:#a1a1aa}button{background:#fafafa;color:#18181b}}
`

const SCRIPT = `
const title=document.querySelector("h1"),text=document.querySelector("p"),button=document.querySelector("button");
const query=new URLSearchParams(location.search);
history.replaceState(null,"",location.pathname);
const body={state:query.get("state")||""};
for(const name of ["code","error","iss"])if(query.get(name))body[name]=query.get(name);
function say(heading,detail){title.textContent=heading;text.textContent=detail;document.title=heading;}
async function finish(confirmed){
  button.disabled=true;
  let answer;
  try{
    const response=await fetch(location.pathname,{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(confirmed?{...body,confirmed:true}:body)});
    answer=await response.json();
  }catch{
    say("Could not reach Cogpit","Check your connection, then start again from Connections.");return;
  }
  button.hidden=true;button.disabled=false;
  if(answer.result==="connected"){
    say(answer.connector+" is connected",(answer.account?"Signed in as "+answer.account+". ":"")+"You can close this tab and go back to Cogpit.");
    setTimeout(()=>window.close(),1500);
  }else if(answer.result==="confirm"){
    say("Connect "+answer.connector+" for "+answer.person+"?","Only go on if you are "+answer.person+". Their Cogpit agents will use the account you just signed in with.");
    button.textContent="I am "+answer.person+", connect";button.hidden=false;button.onclick=()=>finish(true);
  }else{
    say("Not connected",answer.message||answer.error||"Start again from Connections.");
  }
}
finish(false);
`

export function sendCallbackPage(res: ServerResponse): void {
  const nonce = randomBytes(16).toString("base64")
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connecting…</title><style nonce="${nonce}">${STYLE}</style></head><body><main><h1>Connecting…</h1><p>One moment.</p><button hidden type="button">Connect</button></main><script nonce="${nonce}">${SCRIPT}</script></body></html>`)
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

/** For a sign-in that cannot start: a link that ran out, or a service that cannot be reached. */
export function sendNoticePage(res: ServerResponse, status: number, heading: string, detail: string): void {
  const nonce = randomBytes(16).toString("base64")
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(heading)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main><h1>${escape(heading)}</h1><p>${escape(detail)}</p></main></body></html>`)
}

/**
 * Asks a browser not signed in here to confirm whose sign-in a card's link
 * starts. Going on posts the page to where it was served, with `confirmation`,
 * which only a cookie set beside it also holds. `onward` are the origins the
 * answer sends the browser on to: the sign-in service, then Google or Slack.
 */
export function sendConfirmPage(res: ServerResponse, { heading, detail, label, confirmation, onward }: {
  heading: string
  detail: string
  label: string
  confirmation: string
  onward: readonly string[]
}): void {
  sendFormPage(res, heading, onward, `<p>${escape(detail)}</p><form method="post"><input type="hidden" name="confirmation" value="${escape(confirmation)}"><button type="submit">${escape(label)}</button></form>`)
}

/**
 * For a browser on another computer than this server's: the way to the
 * provider's sign-in in a new tab, and a form for the code its page then shows,
 * posted back here with `confirmation`, as the confirmation page's is.
 */
export function sendCodePage(res: ServerResponse, { heading, provider, signInUrl, attempt, confirmation, problem }: {
  heading: string
  /** Whose sign-in page it is, such as Google. */
  provider: string
  signInUrl: string
  /** The sign-in the code is for. */
  attempt: string
  confirmation: string
  problem: string | null
}): void {
  sendFormPage(res, heading, [], [
    `<p>Sign in on ${escape(provider)}'s page, then enter the code it shows here.</p>`,
    `<p><a href="${escape(signInUrl)}" target="_blank" rel="noopener noreferrer">Open ${escape(provider)}'s sign-in</a></p>`,
    `<form method="post"><input type="hidden" name="confirmation" value="${escape(confirmation)}">`,
    `<input type="hidden" name="attempt" value="${escape(attempt)}">`,
    `<label for="code">Code</label><input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" required>`,
    problem === null ? "" : `<p class="problem">${escape(problem)}</p>`,
    `<button type="submit">Connect</button></form>`,
  ].join(""))
}

/**
 * A page with a form posted back to where it was served. Its referrer policy
 * sends the origin along, which the post is checked against: with none, a
 * browser posts `Origin: null` and the post is refused.
 */
function sendFormPage(res: ServerResponse, heading: string, onward: readonly string[], body: string): void {
  const nonce = randomBytes(16).toString("base64")
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "strict-origin",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'${onward.map((origin) => ` ${origin}`).join("")}; frame-ancestors 'none'`,
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(heading)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main><h1>${escape(heading)}</h1>${body}</main></body></html>`)
}
