# Connections

Connections let agents work in your accounts on other services: Gmail, Google
Calendar and Drive, ClickUp, Notion, Linear, Jira, Figma and more. You sign in
once in Cogpit. From then on, Claude and Codex sessions get that service's
tools, and the agent never sees your password or the service's tokens.

## Connect an account

Open **Connections** from **Tools**, or go to `#connections`. Pick a
service and choose **Connect**. Your browser opens the service's own sign-in
page, then comes back to Cogpit, and the service shows as connected. Google
and Slack send you to a page that says you're signed in instead: go back to
Cogpit, which connects it within a few seconds or says why it couldn't.
Keyword Tool asks for its API key and Figma Files asks for a personal access token.

A service can accept the sign-in and still refuse to work with Cogpit, as
Slack does for an app it does not let use its MCP server. The connection then
says so under **Connected**, in the service's own words, until the service
starts answering.

You don't have to connect before you start. When an agent needs a service you
haven't connected, a card appears in the chat. Sign in from the card and the
agent carries on by itself. **Not now** tells the agent to stop and say so.

## What you can connect

| Service | What agents can do | Sign-in |
|---|---|---|
| Google | Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts | Cogpit's sign-in service, or your own Google app |
| Google Analytics, Google Search Console | reports, read only | Cogpit's sign-in service, or your own Google app |
| Slack | messages, channels, canvases, lists | Cogpit's sign-in service, or your own Slack app |
| ClickUp, Notion, Linear, Jira and Confluence, Sentry, Dataslayer | the service's own tools | registers by itself |
| Figma Files | read layers, components and screenshots | a personal access token |
| Figma | Figma's remote MCP tools | requires Figma to approve the client |
| Keyword Tool | keyword ideas and search volume | an API key |

Under **Manage**, **Add connection** takes any other service that speaks MCP:
its address, and a sign-in or an API key.

## Figma Files

Choose **Figma Files** for read-only access. In Figma, open **Settings →
Security → Personal access tokens** and [generate a token](https://developers.figma.com/docs/rest-api/personal-access-tokens/)
with `current_user:read` and `file_content:read`. Paste it into the **API key**
field in Cogpit. Cogpit checks your identity before saving the token in the
vault. File permissions are checked when you request a design.

Paste a design link in chat to inspect pages, layers and components. For
a screenshot, copy a link to the selected frame or layer in Figma. Agents
can read the design and render that node as a PNG. They cannot edit the file.

The separate **Figma** connection uses [Figma’s remote MCP server](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/).
Figma restricts registration to approved clients. If it refuses Cogpit,
use **Figma Files** for reads. Existing remote connections stay as they are.

## Google sign-in

**Google** works out of the box, through Cogpit's sign-in service at
`https://auth.cogpit.dev`. It holds the secret of Cogpit's own Google app,
which can't ship in Cogpit's source, so you don't register anything. Google
sends your browser to the service, which keeps the one-time code for ten
minutes at most. Your Cogpit claims it with a key only it holds, the service
swaps it for your sign-in and hands it over once, and Cogpit keeps the sign-in
in its own vault as with every service. The service also renews sign-ins. It
stores and logs no tokens. This works wherever Cogpit runs: on this computer,
another one on your network, a hub device or behind a tunnel, without
`COGPIT_PUBLIC_URL`.

Before handing anything over, the service makes sure the person who signed in
is at the Cogpit that asked:

- When your browser is on the same computer as Cogpit and reached it there
  directly, as with the desktop app, the service sends it back to Cogpit on
  this computer (`http://127.0.0.1:<port>`) with a one-time handle. Nothing to
  do: the page says Google is connected.
- Otherwise, as from another computer, through a tunnel or a proxy, or on a
  machine you reach through the hub, Google's page ends with a six-character
  code. Enter it in Cogpit where you chose **Connect**: in the connection's
  row, or on the page a card's link opened. Five wrong codes end the sign-in.
  Never enter it anywhere else: whoever has it gets the access.

If the browser doesn't come back to Cogpit, as when it won't open
`127.0.0.1`, choose **Use a code instead** in the connection's row, or open
the card's link again: either cancels that sign-in, so it can no longer
finish, and starts a new one with a code. If it connected in the meantime,
the row says so instead of starting over.

So a sign-in link sent to someone else gives the sender nothing: their browser
takes the handle to their own computer, or they see a code only they have.

Under Manage → **Sign-in apps** → Google:

- **Sign-in service** is the service's address, for Google and Slack alike. If
  you run your own copy (`packages/auth-relay` in the Cogpit repository, with
  your own Google and Slack apps), enter its address here. Emptying it goes back to the default, which an
  operator can change with `COGPIT_SIGNIN_SERVICE_URL`.
- **Use your own Google app** registers an app of yours instead, which is then
  used for every new Google sign-in. Tick *Use this client for an AI-powered
  agent*. The steps ask for the app's audience: *External* on personal Cogpit,
  which a personal Google account needs. On a team server whose people are all
  in one Google Workspace, they ask for *Internal* instead. Google lets you use
  an unverified app with your own account after a warning screen.

Finish the sign-in in the browser where you chose **Connect**: the service
refuses Google's page opened anywhere else. A card's link opened in a browser
that isn't signed in to Cogpit first asks whose account it connects.

## Slack sign-in

**Slack** signs in the same way as Google, through the sign-in service, as
Cogpit's own Slack app. The service holds that app's secret and hands the
person's Slack token over once, with the same handle or six-character code.
Slack's tokens for it don't expire, so nothing is renewed.

Slack lets only two kinds of app use its MCP server, which is what agents talk
to: apps listed in the Slack Marketplace, and a workspace's own internal apps.
Until Cogpit's app is listed, it works in its own workspace only. In any other
workspace, Slack refuses the connection, and Connections shows Slack's reason
under **Connected**. Use an app of your own there.

Under Manage → **Sign-in apps** → Slack, **Use your own Slack app** registers
one, which is then used for every new Slack sign-in. **Create the Slack app**
opens Slack's form filled in: the redirect URL, the scopes and the MCP server
setting. Then copy its Client ID and Client Secret into Cogpit.

Cogpit's app is open to anything that uses the service, as an installed app's
is: a program other than Cogpit could ask people for access under Cogpit's
name through a link of its own. Google's page always lists what is asked for,
and the service asks for nothing beyond what Cogpit's connections use.

What an agent reads from your Google account goes to your AI provider as part
of the chat. Google's rules for Cogpit's app forbid that data being used to
train AI models, so while a sign-in through the service is under way, Cogpit
reminds you to turn model training off with your provider: in Claude, Settings
→ Privacy → Help improve Claude; in ChatGPT, Settings → Data controls → Improve
the model for everyone.

Cogpit's app asks Google for the narrowest scope each service's tools work
with, such as `gmail.modify` for Gmail rather than separate read and write
scopes. A connection held to read-only tools keeps its agents to reading
through Cogpit, not through the scope.

Each sign-in keeps the way it was made: one made through the service is renewed
there, one made with your own app at Google. If Google shows checkboxes when
you sign in, tick all of them: a service you left unticked refuses the sign-in,
and Cogpit says which one, with Google's own reason when it gives one.

A work account's Google Workspace admin can keep a service such as Gmail to apps
they trust. Google then lets you sign in, but the service refuses the login.
The admin trusts the app under Security → API controls → Manage third-party app
access in Google Admin, by its client ID.

**Disconnect** on a sign-in made through the service removes it from this
Cogpit only. Every Cogpit that uses the service shares its Google app, so
revoking at Google would also sign out your other computers. To take Cogpit's
access away from your Google account everywhere, remove Cogpit under your
Google Account's third-party connections.

## What an agent may do

- Each connection can be held to read-only tools, or to a list you choose,
  under **Manage**. That holds in every permission mode, bypass included.
- Tools that change something, such as sending an email, still go through the
  service's own approval, which shows up as a card in the chat.
- The **Connections** chip beside the composer turns a connection off for one
  session.
- Only Claude and Codex sessions get connections. Copilot, Antigravity and
  other ACP agents don't.
- Cogpit tries to keep a share guest's turns off your accounts: a turn a guest
  wrote in normally doesn't use them. This is best effort, not a guarantee.
  A guest's answer to a card may not always be noticed, so that turn can still
  use your accounts.
- Work an agent hands to another session, or to another machine, runs like any
  other turn and can use your accounts.

## Accounts signed in on this computer

Claude and Codex can also have their own connectors, set up in the Claude or
ChatGPT account or in MCP settings on this computer. Under **Manage**,
**Accounts signed in on this computer** decides whether agents keep those
beside your Cogpit connections. It starts on. Turn it off once you've moved to
Cogpit's connections, so an agent can't pick the other copy of the same
service. It applies from each session's next message.

## The sign-in address

Services send your browser back to
`<Cogpit's address>/api/connections/callback`. On the desktop app that's
`http://127.0.0.1:<port>`, the address the app itself uses. Services that
register by themselves accept it. Google and Slack with your own app need it
registered in your app; Manage shows the exact URL. Through the sign-in
service they need none.

If you reach Cogpit through another address, set `COGPIT_PUBLIC_URL` to it.
That covers a server you open from another computer, or a tunnel. Many
services accept only `https` addresses or this computer's own `127.0.0.1`.

## Where logins are kept

In Cogpit's data folder, under `connections/`: `connections.json` holds what
is set up, and `vault/` holds the logins, encrypted, with the key beside them.
Only your user account can read them.

That protects a copied file, not the running computer. Agents run as you, so an
agent that goes out of its way could read both. Back up the whole
`connections/` folder: logins without their key are lost.

If that folder can't be read when Cogpit starts, Connections stay off and the
page says so. Cogpit starts as usual and never rewrites the files. Restore the
folder from a backup, or move it away and sign in again.

One Cogpit at a time uses the folder. A second one started on the same data
folder shows Connections as in use, and its agents keep none of the accounts
signed in on this computer until it restarts alone.

Run from source with `bun run dev`, Cogpit keeps them in
`~/.cogpit/dev/<checkout>/connections/` instead, outside the checkout the dev
server serves.
