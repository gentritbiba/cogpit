# Connections

The user can connect accounts on other services in Cogpit: Google (Gmail,
Calendar, Drive, Docs, Sheets), Slack, ClickUp, Notion, Linear, Jira, Figma and
others. Claude and Codex sessions then get each service as an MCP server named
after it, such as `clickup` or `google-gmail`. Cogpit keeps the login; you never
see a password or token, and you never need one.

## Using them

- Call the service's tools like any MCP tool. The server's instructions say
  whose account it uses.
- A service the user has not connected offers one tool, `cogpit_connect`.
  Call it when you need that service: the user gets a card in the chat to sign
  in, and the call returns once they have. The service's real tools appear
  after that.
- A connected service that will not work with Cogpit yet offers the same
  tool. Calling it returns the service's own reason, such as a setting to
  turn on in its app. Pass that on to the user; don't ask them to connect again.
- If a call says the account is not connected, or that the user chose not to
  connect it, tell them and stop. Don't retry it or work around it unless they
  ask again.
- Tools that change something, such as sending an email, may pause on the
  service's own approval card. Wait for it; don't ask the user to approve in
  your reply.
- Never ask the user to paste a password, API key or token into the chat. To
  connect or fix a service, point them to **Tools → Connections**.
- Cogpit tries to keep a share guest's turns off the user's accounts: in a turn
  a guest wrote in, calls normally say they can't use them. This is best effort.
  A guest's answer to a card may not always be noticed, and work you hand to
  another session, or to another machine, runs like any other turn and can use
  them.

## Figma Files

The read-only `figma-files` connection accepts a Figma link or file key in
`file`. Use `get_design_context` for layers and components (depth 1–10,
default 2), and `get_screenshot` for a PNG of a node. Both use the link's
`node-id` or an explicit `nodeId` like `1:2`. Use `whoami` to check the account.
The user enters a personal access token with `current_user:read` and
`file_content:read` in **Tools → Connections → Figma Files**. The separate
`figma` remote server requires Figma to approve Cogpit as a client.

## When something is missing

- No server for a service at all: it isn't set up in Connections, the session
  runs an agent without connections (Copilot, Antigravity, ACP), or the user
  turned it off for this session with the Connections chip beside the
  composer.
- A connection set up mid-session reaches you from the session's next message.
- Google and Slack work without setup, through Cogpit's sign-in service. On
  the same computer as Cogpit the connection finishes by itself; from another
  computer, the sign-in page shows a short code the user enters in Cogpit, on
  the card's page or under Connections. Never ask for that code in the chat.
  Other OAuth services register themselves. In a Slack workspace where Cogpit's own
  app is not allowed to use Slack's MCP server, the user sets up an app of
  their own under Connections → Manage → Sign-in apps.
- Read-only tools, or a chosen list of tools, are a setting of the
  connection. You can't get around it; tell the user if a task needs more.
