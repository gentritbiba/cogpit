# Connections

Connections let agents work in your accounts on other services: Gmail, Google
Calendar and Drive, ClickUp, Notion, Linear, Jira, Figma and more. You sign in
once in Cogpit. From then on, Claude and Codex sessions get that service's
tools, and the agent never sees your password or the service's tokens.

## Connect an account

Open **Connections** from the side rail, or go to `#connections`. Pick a
service and choose **Connect**. Your browser opens the service's own sign-in
page, then comes back to Cogpit, and the service shows as connected. Google
and Slack first walk you through their sign-in app, once; Keyword Tool asks
for its API key.

The home shows **Connect the tools you use**, with Google, ClickUp, Notion and
Slack until you've added them, and any service you added but haven't connected
yet. **Not now** hides it in that browser.

You don't have to connect before you start. When an agent needs a service you
haven't connected, a card appears in the chat. Sign in from the card and the
agent carries on by itself. **Not now** tells the agent to stop and say so.

## What you can connect

| Service | What agents can do | Sign-in |
|---|---|---|
| Google | Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts | your own Google app |
| Google Analytics, Google Search Console | reports, read only | your own Google app |
| Slack | messages, channels, canvases, lists | your own Slack app |
| ClickUp, Notion, Linear, Jira and Confluence, Figma, Sentry, Dataslayer | the service's own tools | registers by itself |
| Keyword Tool | keyword ideas and search volume | an API key |

Under **Manage**, **Add connection** takes any other service that speaks MCP:
its address, and a sign-in or an API key.

**Google** and **Slack** need an app of yours, registered once with that
service. **Connect** on either shows every step, with the values to paste, and
so does Manage → **Sign-in apps**.
For Google, tick *Use this client for an AI-powered agent*. A personal Google
account needs the app's audience set to *External*. Google lets you use an
unverified app with your own account after a warning screen. The other
services register Cogpit by themselves.

## What an agent may do

- Each connection can be held to read-only tools, or to a list you choose,
  under **Manage**. That holds in every permission mode, bypass included.
- Tools that change something, such as sending an email, still go through the
  service's own approval, which shows up as a card in the chat.
- The **Connections** chip beside the composer turns a connection off for one
  session.
- Only Claude and Codex sessions get connections. Copilot, Antigravity and
  other ACP agents don't.
- A shared session never uses your accounts for a guest. A turn a guest wrote
  in, or answered a card in, gets none of them.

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
register by themselves accept it. Google and Slack need it registered in your
app; Manage shows the exact URL.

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
