# Reporting a problem with Cogpit

Cogpit is open source at https://github.com/gentritbiba/cogpit. When the
trouble is Cogpit itself, help the user report it there.

## When to offer

Offer a report when any of these is true:

- Something in Cogpit misbehaves: a panel, the session list, sending or
  queueing messages, the Browser or Screen panel, devices, updates, settings,
  `cogpit-session` or `cogpit-memory`.
- You and the user have gone back and forth several times and the cause traces
  to Cogpit, not to their code, their setup or the agent CLI.
- The user can't work out how something in Cogpit works and these guides don't
  answer it. Missing or confusing docs are worth reporting too.

First try to solve it with the other guides. If the fault is in Claude Code,
Codex or another agent CLI, say so; that report belongs with its maker. If you
can't tell, include what you found and say so in the issue.

Ask before doing anything: "This looks like a problem in Cogpit itself. Do you
want me to help you report it on GitHub?" Never open an issue without a yes.

## Gather the facts

```bash
curl -s "http://localhost:${COGPIT_PORT:-$(cat ~/.cogpit/port)}/api/hello"
uname -srm   # on Windows: cmd /c ver
```

From `/api/hello`, use only `version`, `edition` and `mode`. Leave out `name`
and `instanceId`. For a session on another device, `cogpit-session devices`
shows that device's version. Add the agent and its version, such as
`claude --version` or `codex --version`.

Write down:

- what the user did, step by step
- what they expected
- what happened instead, with any error text
- whether it happens every time
- any workaround you found

## Keep it private

The issue is public. Leave out host names, user names, home directory paths,
email addresses, tokens, keys, internal URLs, private repository or customer
names, and conversation content. Replace them with placeholders like
`<project>` or `~/…`. Quote error text only after removing those.

## Draft, show, then file

Check for an existing report first:

```bash
gh issue list -R gentritbiba/cogpit --state all --search "<a few keywords>"
```

If one matches, show it to the user and offer a comment on it instead of a new
issue.

Write a short title that names the symptom, like "Browser panel stays blank
after switching machines". Use this body:

```markdown
## What happened
## Steps to reproduce
1.
## Expected
## Environment
- Cogpit: <version> (<edition>, <mode>)
- OS: <system and version>
- Agent: <agent and version>
## Notes
<frequency, workaround, what you already ruled out>
```

Show the user the full title and body and make any changes they ask for. File
it only after they approve this exact text:

- If `gh auth status` succeeds, run
  `gh issue create -R gentritbiba/cogpit --title "<title>" --body-file <file>`.
- If it doesn't, give them a link that opens the form already filled in:
  `https://github.com/gentritbiba/cogpit/issues/new?title=<url-encoded>&body=<url-encoded>`.
  Keep the body under about 6,000 characters so the link still works.

`gh` can't attach images. If a screenshot or recording helps, ask the user to
drag it into the issue on GitHub. Finish by giving them the issue link, plus any
workaround they can use in the meantime.
