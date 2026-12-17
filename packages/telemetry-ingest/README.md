# telemetry-ingest

The Cloudflare Worker behind `telemetry.cogpit.dev`. Cogpit servers post their
[usage data](../../docs/telemetry.md) to `POST /v1/batch`; the Worker checks
every field, adds country, region, continent and timezone from Cloudflare's
`request.cf` (never the city or the IP address), keeps a raw copy in R2, and
forwards the batch to PostHog as anonymous events with PostHog's own IP lookup
off.

The app sends its own format, `{ installId, batch: [{ uuid, event, timestamp,
properties }] }`, so the analytics backend can change without an app release.
PostHog de-duplicates by `uuid`, so the app may safely resend a batch.

Answers: `200` accepted; `400`/`413` the batch is malformed; `422` PostHog
refused it (the app drops it); `503` try again later.

## Deploy

```bash
cd packages/telemetry-ingest
bunx wrangler@4 r2 bucket create cogpit-telemetry-archive   # once
bunx wrangler@4 secret put POSTHOG_API_KEY                   # the PostHog project's API key
bun run deploy
```

`wrangler.jsonc` binds the custom domain `telemetry.cogpit.dev` and sets
`POSTHOG_HOST`. Until `POSTHOG_API_KEY` is set, the Worker only archives each
batch to R2 and accepts it, so nothing sent before PostHog is set up is lost.
Without the R2 binding it forwards only.

Tests run with the root Vitest suite (`bun run test`), and
`bun run typecheck:telemetry-ingest` checks the Worker.

## Direct feedback

Messages are stored in R2 only. For an alert, optionally set
`bunx wrangler@4 secret put FEEDBACK_WEBHOOK_URL` from this package: a
private HTTPS webhook that accepts a JSON POST with a `text` field and
returns 2xx without redirecting. The URL itself authorizes delivery. Only
the R2 key goes there. Restrict archive read access to maintainers. On
`cogpit-telemetry-archive`, add an R2 lifecycle rule deleting objects with
prefix `feedback/` after 90 days. Leave `events/` alone.

Deploy this Worker with the existing ARCHIVE binding and the FEEDBACK_LIMIT
binding in wrangler.jsonc (10 accepted attempts per minute per Cloudflare
location, shared key, no IP). Without the bindings the endpoint returns 503. POST /v1/feedback returns 201 only after R2 writes, 429 when
limited. Optional alerts retry twice. Check the feedback/ prefix for new messages.

## Privacy checks after deployment

- Confirm the active cogpit-telemetry version has Workers Logs, invocation logs
  and traces disabled. Check that no Tail Worker or Logpush job captures request
  headers for this Worker. Leave FEEDBACK_WEBHOOK_URL unset for storage only.
- Note the UTC time. Send synthetic requests to /v1/batch and /v1/feedback
  with a unique, harmless header. Confirm 200 and 201 respectively. After log
  ingestion, verify neither call produced a new invocation, trace or header record.
- Inspect both R2 objects and the PostHog batch event. Verify the header and
  source IP are absent, and the message appears only under feedback/. Verify
  the 90-day deletion rule applies only to that prefix.
- Disabling collection does not erase earlier logs. Check the prior logging
  window and confirm expiry or deletion of any retained request headers.
