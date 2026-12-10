# auth-relay

The Cloudflare Worker behind `auth.cogpit.dev`, Cogpit's sign-in service. It
signs people in to Google and Slack with Cogpit's own app at each, whose
client secrets only the Worker holds, so both work in every Cogpit without an
app of its own. A Cogpit points at another deployment of it under Connections →
Manage → Sign-in apps, or with `COGPIT_SIGNIN_SERVICE_URL`.

Google's and Slack's sign-ins go the same way, each under its own path
(`/google/…`, `/slack/…`). Each sign-in's Durable Object is named after its
provider and id, so one provider's routes never reach another's sign-in.
Below, "Google" stands for either; [Slack](#slack) lists where Slack differs.

## How a sign-in goes

1. Cogpit makes a sign-in id and a PKCE verifier, and posts
   `{ id, challenge, scope, returnTo }` to `POST /google/start`. A scope that no
   Cogpit preset uses is refused. `returnTo` is set when the browser is on the
   same computer as that Cogpit (it reached it on loopback directly, not
   through a proxy, a tunnel or the hub): the address on loopback the browser
   comes back to, which must be
   `http://127.0.0.1|localhost|[::1]:<port>/api/connections/service-return`.
   Otherwise it is empty.
2. Cogpit sends the browser to `GET /google/begin?id=<id>`. The Worker sends
   it on to Google's page, which it asks for itself: Cogpit's client ID,
   `redirect_uri=https://auth.cogpit.dev/google/callback`, `state=<id>`, the
   S256 challenge, the scopes from the start, offline access and consent. It
   sets a cookie (`__Host-sign-in-<id>`, HttpOnly, Secure, SameSite=Lax) in
   that browser. Only the first browser to open the sign-in gets it, and opens
   it again as often as it likes; any other is refused.
3. Google sends the browser to `GET /google/callback`. Without the cookie of
   the browser that began it, nothing counts. Otherwise the Worker keeps the
   one-time code, or Google's error, and the proof that will take it:
   - with `returnTo`, a random one-time handle: the browser is sent to
     `<returnTo>?id=<id>&handle=<handle>`, which only reaches a Cogpit on the
     computer that browser is on;
   - without, a six-character completion code, shown on the page. Its person
     types it into the Cogpit where they chose Connect.
   The first answer counts. A callback naming a scope outside Cogpit's counts
   as a refusal.
4. Cogpit polls `POST /google/claim { id, codeVerifier, proof }`, `proof`
   empty until it has the handle or the code: `202 pending`, `202 answered`
   (Google answered; the proof is still missing), `403 wrong` with how many
   tries are left (five wrong proofs end the sign-in), `410 gone` (claimed,
   over, unknown, or a verifier that is not the sign-in's), `200 error` for an
   error from Google's page, which needs no proof as it hands nothing over,
   `200 failed` when the code was spent but Google could not swap it (Google's
   whole answer, read to its end, has 10 seconds, within Cogpit's 15), or
   Google's token answer once the Worker swapped the code with the secret, the
   verifier and the redirect URI. The sign-in is deleted before the swap, so it
   is handed over once. An answer that grants a scope this sign-in did not ask
   for (`email` and `profile` count as Google's long names for them) is not
   handed over: `400 invalid_scope`. Nothing is revoked at Google, which would
   end the same person's grant in every other Cogpit.
5. Cogpit renews a login with `POST /google/token { refresh_token }`, which
   the Worker passes on to Google with the secret, again only within Cogpit's
   scopes. Nothing is kept.

The scopes are those of Cogpit's Google presets, in `shared/googleScopes.ts`,
which core's presets read too.

Each sign-in is a Durable Object of its own (`SignIn`), which keeps its
requests in order. For ten minutes from the start at most it holds: the
sign-in id (its name), the PKCE challenge, the scopes asked for, the loopback
return address if any, the browser's cookie value, Google's one-time code or
error, the handle or completion code that takes it, and how many wrong ones
were tried. Claiming deletes it, and an alarm deletes it when the time is up.
The alarm is set before anything is stored, and data is deleted before the
alarm, so a write that fails halfway leaves nothing behind. The Worker stores
and logs no tokens. Its observability logs are off, as a request log would keep
the code from the callback's address.

Only servers call its API: `POST` requests that name an `Origin` are refused,
no response allows a browser's script, bodies are JSON of at most 4 KB with
exactly the fields above, and ids are 43 base64url characters. Rate limits
keep each kind of request to its own budget, so polling never uses up a
renewal's: starts 30, claims 900, renewals 300 and browser pages (begin and
callback) 60 a minute per address. `NEW_SIGN_INS` caps starts at 3,000 a minute
from all addresses together. Cloudflare counts every one of these limits at
each of its locations on its own, so they bound what one location takes, not
the whole service; the ten-minute lifetime of every sign-in is what bounds
storage. A `429` carries `Retry-After: 60`, and Cogpit waits at least that
long before asking again. Until `GOOGLE_CLIENT_SECRET` is set the Worker
answers `503`.

## Slack

- Its page is `https://slack.com/oauth/v2_user/authorize`, for user scopes, and
  asks for nothing beyond the common fields (no offline access or consent
  prompt). Slack names no issuer, so a callback that names one is refused.
- The scopes are those of Cogpit's Slack preset, in `shared/slackScopes.ts`.
  Slack writes a granted list with commas; either separator is read.
- The code is swapped at `https://slack.com/api/oauth.v2.user.access`. Slack
  answers 200 either way and says which with `ok`; a grant beyond what was
  asked for is dropped as `400 invalid_scope`. What goes back is `ok`,
  `error`, the token fields, `authed_user` (its `id` and token fields) and
  `team` (`id`, `name`), nothing else.
- Cogpit's Slack app has token rotation off, so its tokens do not expire:
  there is no `/slack/token`.
- Slack lets only Marketplace and internal apps use its MCP server. Until
  Cogpit's app is listed, sign-ins work, but Slack's MCP server refuses them
  outside the app's own workspace.

## A public client

Cogpit is open source and has no accounts, so the service cannot know which
program is asking: anyone can run Cogpit, or write something else that speaks
to the service. Its Google app is a public client in the sense of RFC 8252,
like any installed app: holding the secret here keeps it out of Cogpit's
source, not out of reach of whoever uses the service. What is protected:

- Tokens go only to whoever started the sign-in (the PKCE verifier proves it)
  and only once the person who signed in has shown they are at that Cogpit:
  their browser, on the same computer, brought the handle back to it, or they
  typed the completion code into it. A link to the service sent to someone
  else, opened and signed in to, gives the sender nothing: the stranger's
  browser takes the handle to their own computer, or they see a code they
  would have to hand over themselves, which the page tells them not to do.
- Google's page opened in another browser than the one the sign-in began in
  signs nobody in.
- Nothing beyond the scopes of Cogpit's presets can be asked for, and a sign-in
  hands over nothing beyond what it asked for.

What is not:

- Anything can start a sign-in with Cogpit's app. Google's page names Cogpit
  and lists exactly what is asked; the person decides there. A program other
  than Cogpit could use the service to get access that people grant under
  Cogpit's name, to itself, when they sign in from its own link. Google's
  verification of the app, the scope limit and the rate limits are what bound
  that; the service has no further way to tell Cogpit from it.
- A person who types their completion code into someone else's Cogpit, or
  confirms there that they are someone they are not, gives that Cogpit access.

## Deploy

The Google client is "Cogpit sign-in service" in the Google Cloud project
`cogpit-signin`, with `https://auth.cogpit.dev/google/callback` among its
redirect URIs. The Slack app is "Cogpit" in the Cogpit Slack workspace, with
`https://auth.cogpit.dev/slack/callback` as its redirect URL, the user scopes
of `shared/slackScopes.ts`, token rotation off and the MCP server on.

```bash
cd packages/auth-relay
# Put the client IDs in wrangler.jsonc (vars.GOOGLE_CLIENT_ID, vars.SLACK_CLIENT_ID); they are public.
bun run deploy                                    # creates the Durable Object and binds auth.cogpit.dev; each provider answers 503 until its secret is set
bunx wrangler@4 secret put GOOGLE_CLIENT_SECRET   # paste the client secret
bunx wrangler@4 secret put SLACK_CLIENT_SECRET    # paste the Slack app's client secret
curl https://auth.cogpit.dev/google/config        # {"clientId":"…"}
curl https://auth.cogpit.dev/slack/config         # {"clientId":"…"}
```

Keep request logging of the cogpit.dev zone (Logpush, Workers Logs) off for
this host: the callback's address carries the one-time code.

`wrangler.jsonc` binds the custom domain `auth.cogpit.dev` in the cogpit.dev
zone, creates the SQLite-backed Durable Object class `SignIn` (migration
`v1`) and the `LIMITS` rate limit. A self-hosted copy needs its own Google and
Slack apps with `https://<its host>/google/callback` and
`https://<its host>/slack/callback` as redirect URIs, and its own `routes`.

Tests run with the root Vitest suite (`bun run test`), and
`bun run typecheck:auth-relay` checks the Worker. Cogpit's own side of the
exchange is tested against this Worker in
`server/__tests__/connections/signInService.test.ts`.
