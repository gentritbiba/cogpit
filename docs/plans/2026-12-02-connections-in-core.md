# Connections in core

Owner decision, 2026-12-02: Connections (agents using a person's own accounts on
other services through Cogpit's MCP gateway) move from the closed team package
into core, so personal Cogpit has them too. The code becomes public. The team
package keeps what only a team needs: people, shared logins, audiences and
admin rules.

## What moves

Into core, unchanged in behaviour unless this plan says otherwise:

| From `editions/team/` | To core |
|---|---|
| `server/connections/**` (store, service, gateway, calls, launches, actors, audience, prompts, definitions, presets, signIns, callbackPage, runtime, `vault/**`) | `server/connections/**` |
| `server/routes/connections.ts` | `server/routes/connections.ts`, registered once in `server/api-routes.ts` |
| `shared/connections.ts` | `shared/contracts/connections.ts` |
| `ownerOnlyStore.ts`, `snapshotWriter.ts` (the parts connections use) | `server/lib/` (team imports them from core) |
| `ui/connections/**` except the team-only pieces below | `src/components/connections/**` |
| connection tests | `server/__tests__/connections/**`, `src/components/connections/__tests__/**` |

Stays in the team package: `audience` choice (everyone / chosen people) and
`shared` logins in the UI (`AudienceField`, `PeoplePicker`,
`ConnectorPeopleDialog`, the shared section of Manage), the people directory,
session access records, licence lockout, the team route policy, and an alias for
the old `/api/team/connections/*` paths (the Mac mini's Google clients and any
open sign-in link use `/api/team/connections/callback`).

## The seam

Core's connections code asks an edition-provided directory instead of importing
team modules. Personal edition provides a default.

```ts
// server/connections/directory.ts
export interface ConnectionsDirectory {
  /** Someone who may own a login; null once they no longer exist or are disabled. */
  person(userId: string): ConnectionPerson | null
  people(): ConnectionPerson[]
  /** Who started a session, its agent, its parent (crew), and who else can see it. */
  session(sessionId: string): ConnectionSession | null
  /** The licence (or anything else) keeps this person out right now. */
  lockedOut(userId: string): boolean
  /** May manage connectors, sign-in apps and host access. */
  administers(principal: SessionPrincipal): boolean
  /** Offers shared logins and audiences (team), or personal logins only (personal). */
  readonly shared: boolean
}
```

`EditionModule.connections?: EditionConnections` (today `{ forAgent }`) becomes
`EditionModule.connectionsDirectory?: ConnectionsDirectory`. `forAgent`,
`bind`, the gateway and the vault are core's for every edition. Missing
directory = personal default.

Personal default: one person, the owner (`userId` "owner", display name "You").
Every session is theirs; `session()` reads core's own session records (agent
kind from the runtimes); others who can see a session are share-link guests
(core's share registry), which the consent card already knows as "link".
`lockedOut` is false, `administers` is true, `shared` is false.

## Routes and storage

- Core mounts `/api/connections/*` (same sub-paths as today). Personal edition
  needs no policy entry; the team policy maps the new ids the way it maps the
  old ones, and the team package registers `/api/team/connections/*` as an
  alias that rewrites to the core handler.
- Callback URL: `<public URL>/api/connections/callback`. Personal edition has
  no public URL by default; it uses the address the browser reached the server
  at (`http://127.0.0.1:<port>` on the desktop app), which self-registering
  services accept. Google and Slack show the URL to register, as today.
- Storage: `<data dir>/connections/` in core (store JSON, `vault/` with its key).
  The team package keeps reading its existing `data/team/connections.json` and
  `data/team/vault/` (the directory tells core where), so the Mac mini needs no
  migration.

## UI

- Core main view **Connections** (rail button, `#connections`): Your accounts,
  and Manage for whoever `administers` (sign-in apps, add connection, accounts
  signed in on this computer). In personal edition Manage has no audience or
  shared choices.
- Home welcome card "Connect the tools you use" and the composer's Connections
  chip move to core. The `HomeWelcome` slot and the `inRail` main-view flag go
  away if nothing else uses them.
- New edition UI slots for the team-only parts: `ConnectionAudienceField`,
  `ConnectionPeople` (who connected), `SharedConnections` section.

## Phases

1. [x] Server move behind the directory seam; team package supplies its directory,
   alias and policy; tests move; team behaviour unchanged (Mac mini regression).
   - The directory grew to what the moved code reads: `caller`/`signedIn` (personal requests carry
     no principal), `nameOf`, `viewers`/`knownViewers`/`mayWrite` (team lineage and grants),
     `callback`, `storageDir`, `recordEvent`/`recordCall` (team audit); `lockedOut()` takes no
     user, since the license lapse is server-wide.
   - Team keeps `/api/team/connections/callback` as its redirect URI: Google/Slack apps and
     self-registered clients are bound to it. Start links and the gateway use core's paths.
   - `StoreLoadError` takes an optional `help`: the team's stores and its directory's
     `storage.help` keep the deploy guide pointer. Write failures now log as `[store]`.
   - The team's `turns.start` now passes the new session's id on to the caller's `onSessionId`
     (it dropped it: cancelled starts were not stopped, handoffs did not record their session).
2. [x] Personal edition: default directory, storage, loopback callback; connections
   on for personal Cogpit (Claude and Codex sessions).
   - Personal turns now note who wrote in them (owner, or a share guest) so a guest's turn never
     uses the owner's accounts; no I/O.
   - `storage.required` decides boot: team fails closed; personal starts with connections closed
     (agents get no gateway, `/api/connections/*` answers 503) and leaves unreadable files as they are.
3. [x] UI move with the team slots.
   - One grouped slot, `connectionSharing` (`isAvailable(identity)`, `AudienceField`, `People`), instead of three:
     the shared and audience choices only appear together, and nothing in Accounts needs the team.
     Shared logins the server lists render from data in core.
   - `HomeWelcome`, `ComposerControls` and `inRail` are gone. Core's own main views (Connections) sit in
     the rail and the mobile workspace; edition views are reached from the edition's controls.
   - `manage` on `GET /api/connections` and `/session` (the directory's `administers`) decides Manage, the
     composer's shared sign-ins and the account menu's count, instead of `canManagePeople`.
   - The team's `DialogForm`, `ChoiceCards`, `PanelStatus`, `useTeamResource`, `useTeamMutation` moved to core
     (`useJsonResource`, `useJsonMutation`, `requestJson`) and reach the package through the SDK.
   - A 503 from the connections routes shows the server's message plainly ("Connections are not available").
   - Personal connects in one click: `GET /api/connections` also says `shared` (the directory's), and where the
     caller manages and nothing is shared, Accounts lists the built-in services not added yet and the home card
     offers Google, ClickUp, Notion and Slack. Connect adds one (own, all tools) and signs in; Google and Slack set
     up their sign-in app first, Keyword Tool asks for its key. Team is unchanged.
   - Server text says "Connections" instead of "My connections", which personal Cogpit has no item for.
4. Docs (`docs/connections.md`, operator guide pointer), Cogpit skill reference,
   QA (personal desktop: ClickUp sign-in and a real call; team QA server:
   personal, shared and consent flows), Codex review, release, Mac mini.

## Checks

`check:architecture` (no edition vocabulary in core), `check:agents`,
`check:public-clone`, the three test suites, live QA on both editions.
