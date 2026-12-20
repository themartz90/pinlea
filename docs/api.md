# API design, version 1

Updated: 16 November 2026. This describes the current private-development API. Route schemas and the generated OpenAPI artifact are authoritative for exact fields. The interactive reference is available at `/api/docs` on the running app. Its pages and `/api/docs/json` require an authenticated session or a valid bearer token.

## Support commitment

The web app, browser clipper and external clients use the same supported API. Every durable user action must have a documented route, schema, authorization rule and error behavior. Local presentation settings do not need server endpoints unless they sync between devices. Instance maintenance commands may remain local CLI operations, but should have their own documentation.

Use `/api/v1`, JSON over HTTPS, OpenAPI 3.1, generated TypeScript client types, examples using ordinary HTTP, and an authenticated interactive reference. Runtime validation comes from route schemas in `packages/contracts`. The server's OpenAPI adapter adds binary transport, revision and authorization metadata to the same generated and served document. The artifact is generated and diffed in CI, never maintained as an unrelated second specification. [OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.2.html), [Fastify schema generation](https://github.com/fastify/fastify-swagger).

Binary endpoints use their declared media type rather than a JSON wrapper. Import preview and start accept a raw ZIP as `application/zip` or `application/octet-stream`; upload content uses its supported image or audio media type. Attachment downloads declare full and ranged binary responses, thumbnails use WebP, exports use ZIP, and live sync uses `text/event-stream`. Errors retain JSON problem bodies, including HTTP 416 for an invalid byte range. Generated TypeScript uses `Blob` for binary bodies and responses.

Binary upload-content PUT accepts the same optional `Sync-Epoch`, `Operation-Origin-Epoch` and `Operation-Queued-At` headers as other queued writes. A stale lineage is rejected before replacing staged bytes. Retain the original operation lineage and queue time when retrying.

The schema declares the session cookie and bearer-token alternatives, public endpoints, session-only account actions and resource scopes. Cookie-authenticated mutations also require the configured `Origin`; bearer clients do not. Revision-protected operations declare `If-Match` as required. Note edits and reorder keep HTTP 428 for a missing precondition. Endpoints whose runtime header schema already requires it reject a missing header with HTTP 400; each parameter description states that behavior.

The initial API is experimental during private development. At the first stable release, `/api/v1` gains a compatibility policy: additive optional fields are allowed, breaking semantics require a new major API version, and deprecations need a documented migration period. Proposed minimum notice is six months once public stable clients exist. Pin the actual policy at CP12; do not imply a support team or SLA.

## Authentication and access

- Browser: same-origin secure HttpOnly session cookie, session rotation/revocation, CSRF and Origin checks for state-changing requests.
- Integrations: scoped personal access tokens in the Authorization header, displayed once and stored hashed. Tokens have names, optional expiry, last-use information and revocation.
- Initial scopes: `notes:read`, `notes:write`, `media:read`, `media:write`, `reminders:read`, `reminders:write`, `export`, and `import`. Sync is bounded by the token's resource scopes. Account/token administration requires an authenticated session with reauthentication where appropriate; an ordinary notes token cannot mint tokens.
- Ownership is checked for every referenced object. Never use a caller-supplied owner ID to choose whose data to read or write. A missing or foreign resource should not reveal another account's existence.
- SSE accepts the browser cookie or a bearer header from a streaming HTTP client. Long-lived tokens must not appear in query strings, logs, or browser history.
- Default CORS is same-origin. Add explicit origins only where needed for supported integrations. Rate, request-size, upload and job limits are documented and enforceable.

## Current resource surface

Browser requests send `OpenKeep-Account-Id` with the account that owns their local database. The server compares this with the authenticated account and returns `409 ACCOUNT_CHANGED` on a mismatch, before accessing account data. Authenticated responses include the same header. The browser checks it before applying a response and stops sync when another tab changes accounts. Pending work stays in the original account's database. Reload after signing in to that account to resume it.

Native EventSource, media elements and export links use the non-secret `accountId` query parameter for the same check. This parameter is an expectation, never an alternate owner selector or a credential. Integrations can omit the account expectation; their bearer token still determines ownership.

The sync feed projects notes and labels for `notes:read`. Processing events include full job payloads only when the caller also has `media:read`. Notes-only replay projects current derived text for the referenced notes, including in historical note snapshots. Detaching a file therefore removes its old derived text from that projection. Job payloads and worker/lease identities are omitted, and processing events without any note updates are suppressed. Notes-only reminder events project only `noteId` and `hasReminder`; reminder IDs, status and details require `reminders:read`. `nextCursor` advances across every scanned event, including omitted events. Notifications and other resource events remain omitted. SSE sends cursor notifications rather than resource bodies and rechecks authentication and scopes on each pass, waiting up to one second between idle passes. Last-use timestamps are written at most once per five minutes per credential, without caching revocation decisions.

All paths below are under `/api/v1`. Actions that mutate existing records use revision preconditions where applicable.

| Area | Routes/operations | Key checks |
| --- | --- | --- |
| Session and account | `/auth/setup`, `/auth/login`, `/auth/logout`, `/auth/rotate`, `/sessions`, `/me`, `/me/preferences`, `/tokens` | Rotation, expiry, login limits, revocation and account isolation. Registration is closed after setup. |
| Notes | `GET/POST /notes`, `GET/PATCH /notes/{id}` | Text/checklist content, appearance, labels, media, pin/archive and rank. Cursor listing and validated canonical content. |
| Note lifecycle | `/notes/{id}/trash`, `/restore`, `/purge`, `/reorder`; `/notes/batch` | Recoverable trash, permanent purge, ordering and explicit per-item batch results. |
| Checklist editing | `PATCH /notes/{id}`; `/notes/{id}/convert-to-checklist` | Stable item IDs, nesting, order, checked state and note revisions in one note update. |
| Labels | `GET/POST /labels`, `PATCH/DELETE /labels/{id}` | Name uniqueness, ownership and assignment removal. |
| Search | `GET /search` | Query plus label/color/type/state filters and opaque cursors. OCR/transcription text is derived and removable with its media. |
| Files and media | `POST /uploads`, `PUT /uploads/{id}/content`, `POST /uploads/{id}/complete`; `GET/DELETE /attachments/{id}`, `GET /attachments/{id}/metadata`, `GET /attachments/{id}/thumbnail` | Ownership, staged size/type/signature checks, media quotas, retry and range downloads. Metadata requires `media:read` and includes the attachment kind. |
| Drawings and audio | The note's `drawing`, `attachmentIds` and `audioAttachmentId` fields | Versioned strokes, owned previews/backgrounds, supported audio and note revision checks. |
| Processing jobs | `POST /attachments/{id}/jobs`; `GET /jobs`; `POST /jobs/{id}/cancel`, `/retry` | Optional local OCR/transcription, progress and idempotent retry. |
| Reminders and notifications | `/reminders`, `/reminders/{id}`, `/reminders/{id}/snooze`, `/close`; `/notifications`, `/notifications/{id}`; `/push/subscriptions`, `/push/subscriptions/{id}` | Exact timezones, recurrence, occurrence deduplication, inbox actions and owned subscriptions. |
| History | `GET /notes/{id}/history`; `POST /notes/{id}/history/{revision}/restore` | Restore creates a new current revision. Ownership and retention apply. |
| Import and export | `POST /imports/preview`, `GET/POST /imports`, `GET /imports/{id}`, `POST /imports/{id}/cancel`, `/retry`, `/discard-source`; `GET /export?format=json|markdown|text|html` | ZIP bounds, provenance, progress, duplicate handling, retained-source cleanup and no collaborator creation. |
| Synchronization | `/sync/context`, `/sync/bootstrap`, `/sync/changes`, `/sync/events` | Account binding, snapshot/cursor/epoch validation, replay and resource-scoped filtering. |
| Service capabilities | `/capabilities`, `/health`, `/ready` | Supported content/workers, push public configuration and safe retention limits. |

No collaborator, invitation, presence, share-link or multi-owner endpoints are planned.

## Write and error contracts

Sync-visible mutations return the committed stream cursor and resource revisions where applicable. Binary upload-content PUT acknowledges the upload ID and state without advancing a note revision. Revision-protected writes require `If-Match`: note edit and reorder return 428 for a missing precondition, while endpoints with required runtime header schemas return 400. A stale revision is 412. Domain conflicts use 409. Authentication is 401, insufficient scope is 403, unknown/foreign resource is 404, unsupported content is 422, oversized input is 413, and throttling is 429 with retry guidance.

The body uses a consistent problem format with a stable machine code, readable message, field errors where relevant, and a request ID. Never include another user's data, secrets, stack traces, or the full private request body. Define retryability separately from the message text.

Require a stable idempotency/operation key for retryable mutations. Bind it to the owner, endpoint and payload fingerprint. Duplicate requests return the saved result; conflicting reuse fails. Define receipt expiry together with the sync protocol so an old queued create cannot execute twice after its receipt expires. Expected revisions, retired IDs and a sync epoch supplement deduplication; idempotency alone does not resolve concurrent edits.

Scheduled reminder completion and recurrence advancement increment the reminder revision and append an ordered reminder event. Trash and restore also revise affected reminders. A later edit using the previous revision returns `412 STALE_REVISION`. Notes-only readers receive the per-note `hasReminder` flag through replay, without reminder IDs or schedule details. That flag stays true while any reminder for the note is scheduled or paused.

Push registration validates the destination against the server's configured hosts and public-address policy. An invalid destination returns `422 INVALID_PUSH_ENDPOINT`; temporary DNS failure returns `503 PUSH_DNS_UNAVAILABLE`. The same checks run again before dispatch. The [operations guide](operations.md#reminders-and-notifications) describes the host setting and delivery limits.

The optional `drawing.previewAttachmentId` identifies the drawing's current generated PNG. It must reference an owned, ready attachment of kind `drawing` in the note's `attachmentIds`. Replacing the preview removes that ID from the current note's attachment list and records the new ID. Other attached images and the annotation background remain separate references. Older drawings without this field remain readable; clients should preserve unmarked attachments when preparing their first identified preview. Canonical export/import remaps the preview ID with the other media references.

An unchanged drawing without a preview ID does not require a new upload for an ordinary note edit. Modified or recovered drawing content still needs preview preparation. The annotation background accepts only attachment kind `image`; clients can read `/attachments/{id}/metadata` to distinguish images from generated previews. Removing the attached background also clears that drawing reference. Import preview rejects mismatched preview, background and audio roles before staging an import.

The CP01 spike exercises `OPERATION_CONFLICT`, `STALE_REVISION`, `NOTE_DELETED`, and `STALE_EPOCH`. The implemented API now uses `RESYNC_REQUIRED` for expired cursors and `OPERATION_RECONCILIATION_REQUIRED` for expired receipts, with tests for both. See [the sync experiment](../experiments/sync/README.md) for the original protocol investigation and the current sync rules above for implemented behavior.

Epochs are either a legacy positive integer or a UUID string. Persist the exact bootstrap value when creating queued work and send it as `Operation-Origin-Epoch`. `Sync-Epoch` identifies the lineage used for the attempt; changing it does not change the operation's origin. Send the original `Operation-Queued-At` timestamp too. Bootstrap includes `lineageStartedAt` and `serverTime`; use server time plus elapsed time to date newly queued work when the device clock differs. Preserve existing queued timestamps, including their 30-day expiry.

`GET /sync/context` is available to any authenticated account or token. It returns only `accountId`, `epoch`, `lineageStartedAt` and `serverTime`, without notes, labels or a replay cursor. A write-only capture client can bind its operation without requesting read scopes. Other resource endpoints retain their own scope requirements. `/capabilities` advertises supported optional job kinds, not the presence or health of a running worker. Jobs can remain queued in a worker-free installation.

`GET /sync/bootstrap` returns up to 250 full notes by default, a labels snapshot, an epoch, one replay `cursor`, `serverTime` and `nextPage`. Request `limit=1..500` to change page size. When `nextPage` is a string, pass it unchanged as `page` until the response returns null. Authored content, labels and the watermark stay frozen, including retries. For a token without `media:read`, each page projects extraction text from the currently attached sources, so detaching media can remove text from a later page. Tokens are owner scoped, expire after ten minutes and can be invalidated by purge, restore or the three-snapshot retention bound. Concurrent starts enforce that bound under the owner lock. `410 SNAPSHOT_EXPIRED` requires a new bootstrap while retaining local work. Only install a completed snapshot's watermark; apply later events from that cursor. Replay also returns `serverTime` for clock calibration. A warm client with a valid cursor can replay directly.

Freeze a mutation's operation key, body, origin, queued time and expected revision at its first dispatch. A lost acknowledgement requires retrying that exact operation to obtain its receipt. Queue later edits separately and advance their preconditions only after the predecessor is acknowledged. One note's conflict must not prevent independent queued notes from syncing. Label deletion returns `noteRevisions` with `id`, `fromRevision` and `toRevision`; its replay event contains the same transitions. A client may remove that label from an unsent payload and advance a matching base revision. It must leave dispatched payloads unchanged.

A definitive validation rejection permits a corrected request with a new operation key. It does not permit changing an uncertain request under its old key. The web client validates note requests before consuming a draft and retains rejected queue heads until the user corrects them. Delayed acknowledgements apply only while the exact operation remains pending and cannot replace a newer deletion or a preserved local conflict.

Keep an edit's authored revision and lineage when replay or bootstrap reads a newer server version. A cached remote revision alone does not justify changing the edit's precondition. Only a confirmed predecessor receipt or an explicit revision transition, such as label deletion, establishes that relationship. The web client coalesces an unsent tail only when the editor obtained its base from that local state in the same lineage. Independent drafts remain available for recovery.

`POST /notes/{id}/convert-to-checklist` accepts `source` (up to 500,000 characters) and optional `metadata`: title, color, background, labels, attachment IDs, drawing, audio attachment ID, pin and archive state. Conversion and metadata commit under one revision precondition and receipt. Metadata references receive the same ownership checks as ordinary edits. The web client validates the request before consuming its raw draft; a definitive conversion rejection exposes the source and metadata as a recoverable editor draft. Retrying its corrected conversion uses a new operation key.

The web client sends `itemIdMode: "operation"` for new conversions. This uses the idempotency key to give each checklist item the same ID before and after sync, even when earlier edits are still queued. Omitting the field uses the committed note revision. Retries must keep the original mode and key.

Replay gives notes readers the reminder filter through a `note.reminder-filter` event with only `noteId` and `hasReminder`. It uses a synthetic operation identifier and no reminder revision. Reminder identifiers, original operations and details require `reminders:read`. Both this projection and authorized reminder events update the same note-level flag.

Use `GET /search` for the board's query and sort options. It combines `q`, `labelId`, `color`, `type`, `state`, `sort`, `media`, `url` and `reminder`, with cursor pagination. `q` uses AND across lowercase whole-word terms containing Unicode alphabetic characters, decimal digits and underscores. It does not stem, fold accents or match substrings. Queries with no word terms are treated as empty. `media` accepts `any`, `image`, `audio` or `drawing`. `url=true|false` tests literal HTTP/HTTPS/mailto URLs or supported document links. `reminder=true|false` tests scheduled/paused reminders. Pinned notes sort first; manual order uses rank, creation time and ID, while created/modified order uses descending dates and an ID tie-break. The basic `GET /notes` list retains its active/archive and modified-order contract. Search/list cursors page a changing result set; bootstrap tokens provide a frozen snapshot.

`POST /notes/{id}/reorder` accepts `targetId` and `direction=before|after`, with `If-Match` and the normal operation headers. Source and destination must be different notes in the same pin/archive/trash section. Pin or unpin explicitly before moving between sections. The server evaluates the destination at commit time. Concurrent changes to the source fail the revision precondition. Dense ranks can renumber the section and emit additional note events, which clients must replay. The first-party UI permits movement only in manual order without search or filters.

A clean restore generates a new UUID per account, even for repeated restores of one backup. An old origin requires explicit reconciliation. Current-lineage origins are accepted independently of the restore timestamp, while legacy operations without an origin still use the lineage-start barrier. Do not replace a saved origin and replay blindly. Online integrations that omit these headers do not receive this offline-work fence.

Import preview returns `epoch`, the archive's SHA-256 `digest`, `canApply`, per-note entries and warnings. `POST /imports?kind=openkeep|takeout` requires the preview epoch in `Sync-Epoch` and a stable `Idempotency-Key`. Retain that key for uncertain responses and retries of the same bytes; the server binds it to the authenticated owner, endpoint, kind, warning decision and digest. Reusing it with another archive fails. Send `acceptWarnings=true` only after reviewing preview warnings. Unsupported input fails before staging. The response includes `id`, progress summary, cursor and epoch.

Canonical imports preserve stored label names, including historical names outside the current create/rename length limit. New Takeout labels follow the API's 1 to 80 Unicode code point limit; whitespace is retained. Invalid Takeout names return `INVALID_IMPORT_LABEL` during preview and before staging. Repeated image references to the same resolved archive path within one Takeout note use one attachment and one media-budget charge. The same image referenced by separate notes is charged once for each note.

Canonical JSON archives also preserve older schema-valid note documents and history outside the current editing subset. Preview reports this formatting limit and requires warning acceptance. New JSON/Markdown note writes use the same stricter semantic validation. Markdown conversion can reject historical formatting it cannot represent; use canonical JSON for lossless archive recovery. No import rewrites that formatting into a different document.

`GET /imports` returns the latest 100 owned jobs. A job reports its source state, retained byte count, deletion deadline and whether retry is available. `POST /imports/{id}/discard-source` cancels further import work and queues retained source/unreferenced staged media deletion while preserving imported notes. Its operation key follows the normal mutation contract. Expired/deleted sources require selecting the original ZIP and starting a new job; provenance still prevents duplicate notes. See [operations](operations.md#portable-archive-limits-and-fidelity) for shared archive limits and supported fidelity.

Text bodies accept a versioned document format or supported Markdown. Both normalize into the same stored representation. Explicit output formats provide JSON document, Markdown, plain text and safe HTML. State conversion limits in the schema/docs; never claim arbitrary HTML or full CommonMark/GFM round-trip fidelity without tests.

For bulk actions, return individual success/conflict results with operation IDs and revisions. A network retry cannot reapply successful items. Operations that must be atomic, such as checklist reorder, use one bounded transactional command instead.

## Read, sync and compatibility contracts

Use opaque cursors and bounded page sizes. Document sort order and how concurrent updates affect normal collection pagination. Bootstrap is stronger: the snapshot pages and watermark must belong to one snapshot. A fresh timestamp on each page is not sufficient.

An event contains a version, cursor, epoch, operation ID, resource type/ID, revision and operation kind. Resource data is either included safely or fetched through the API. Delivery is at least once. Clients persist applied changes and their cursor atomically, deduplicate, and recover through `/sync/changes` if SSE disconnects. Handle a deletion as a tombstone, never as an empty editable note.

Authorization filtering must not cause a client to stall forever on events outside its scopes. Advance a safe scan watermark, keep resource authorization on every fetch, and test scope changes/revocation during a live stream. Reject stale epochs and expired cursors explicitly; preserve pending client drafts during re-bootstrap. The [architecture](architecture.md) defines transaction ordering and restore behavior.

Publish supported content schema versions and API capabilities. An older client encountering an unknown document node must preserve it or refuse an edit with an upgrade message; it must not save a stripped document. Database migrations, content migrations and IndexedDB migrations have independent version checks and recovery tests.

## Durable UI coverage at CP11

| UI action | Supported API path |
| --- | --- |
| Create/edit/convert text or checklist; change appearance, labels, pin/archive | `POST /notes`, `PATCH /notes/{id}`, `POST /notes/{id}/convert-to-checklist` |
| Reorder, bulk archive/trash/restore/purge | `/notes/{id}/reorder`, `/notes/batch`, and the individual lifecycle routes |
| Upload/retry media, edit drawings, record audio, remove/download media | `/uploads`, `/uploads/{id}/content`, `/uploads/{id}/complete`, `/attachments/{id}`, and note media fields |
| Queue/cancel/retry OCR or transcription | `/attachments/{id}/jobs`, `/jobs`, `/jobs/{id}/cancel`, `/jobs/{id}/retry` |
| Schedule/edit/snooze/complete/cancel reminders | `/reminders`, `/reminders/{id}`, `/reminders/{id}/snooze`, `/reminders/{id}/close` |
| Read/dismiss inbox entries; register/revoke push | `/notifications`, `/notifications/{id}`, `/push/subscriptions`, `/push/subscriptions/{id}` |
| Restore a prior text/checklist snapshot | `/notes/{id}/history`, `/notes/{id}/history/{revision}/restore` |
| Preview/apply/list/cancel/retry imports; discard retained sources; export portable or derived formats | `/imports/preview`, `/imports`, `/imports/{id}`, `/imports/{id}/cancel`, `/imports/{id}/retry`, `/imports/{id}/discard-source`, `/export` |
| Change synced account preferences; create/revoke API tokens | `/me/preferences`, `/tokens`, `/tokens/{id}` |

Device-only layout/density settings stay in local storage. Account settings and the browser clipper use these same routes, not private UI handlers. Link previews use the explicit opt-in flow below. Ordinary pasted remote images are not loaded automatically.

## Link previews

The account preference `linkPreviews` defaults to false. Change it through the existing revision-checked preferences endpoint. Preview requests require an owned, non-trashed text note containing one written HTTP(S) URL. A named hyperlink or a body with multiple URLs is not eligible. Navigation retains a URL fragment; server fetching and cache identity omit it.

| Endpoint, under `/api/v1` | Contract |
| --- | --- |
| `GET /notes/{id}/link-preview` | Requires `notes:read`. Returns `{ "preview": null }` for an absent or expired cache entry. Never contacts the external website. |
| `POST /notes/{id}/link-preview` | Requires both `notes:read` and `notes:write`, plus the current `Sync-Epoch` header. No request body. Returns a fresh cached entry, or fetches and stores one. |
| `GET /notes/{id}/link-preview/image` | Requires `notes:read`. Returns the owned cached JPEG, or 404. Browser resource requests use the existing account-binding query parameter. |

A preview contains `url`, `title`, `description`, `domain`, `status` (`ready` or `unavailable`), `imageUrl` (a local API path or null), and `fetchedAt`. Responses use `Cache-Control: private, no-store`. Positive and unavailable results remain fresh for 24 hours. An unavailable result is a hostname/link fallback, not a note-save failure. POST does not accept an arbitrary URL or reuse note operation receipts: it only refreshes derived data for the current note and leaves note revisions unchanged.

Consent is checked before fetching and again before storing. Disabled previews return `403 PREVIEWS_DISABLED`; ineligible content returns `422 NO_PREVIEW_URL`; a missing epoch returns `428 EPOCH_REQUIRED`; stale epochs and changed content/consent return 409. Another owner's note returns 404. A write-only capture token cannot use these endpoints to read existing notes. Fetch concurrency is limited to two per owner and four per application process, with `429 PREVIEW_BUSY` when full. The POST route also permits at most 60 requests per minute under the existing rate-limit key policy.

The client loads visible previews after local capture has reached a server revision. Turning the preference off removes the owner's current cache. Offline note editing still works; the preview cache is server-side and is not part of the browser's offline note database.

## Examples and clipper setup

Create a scoped token in Settings or with the token API. The secret is returned once:

```sh
curl -X POST http://localhost:8080/api/v1/tokens \
  -H "Content-Type: application/json" -H "Idempotency-Key: $(uuidgen)" \
  -H "Origin: http://localhost:8080" -H "Cookie: $PINLEA_SESSION" \
  --data '{"name":"Clipper","password":"YOUR_ACCOUNT_PASSWORD","scopes":["notes:write","media:write"]}'
```

Use the returned secret only as `Authorization: Bearer TOKEN`. Do not put it in a URL, page content, logs, or source code. The clipper stores it in extension-local storage. Before sending a clip, it stores the original server, account, epoch, server-based queue time, stable operation keys, source text and selected image bytes in extension IndexedDB. Retries use that binding and the frozen request. A changed account, server or restore epoch requires reconciliation; changing settings does not retarget pending work. Closing the popup leaves that operation available for retry. An expired receipt is not permission to create a replacement blindly. Explicit discard removes the local pending record and cannot undo an uncertain server commit. Restricted browser pages still allow settings and manual text capture.

To try the unpacked development extension, run `pnpm --filter @openkeep/clipper build`, then load `apps/clipper/dist` through the browser's developer extension page. Store publication is not part of this checkpoint.

Create a note with canonical Markdown:

```sh
curl -X POST http://localhost:8080/api/v1/notes \
  -H "Authorization: Bearer $PINLEA_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  --data '{"type":"text","title":"Example","content":{"format":"markdown","value":"A note created through the public API"}}'
```

List and search endpoints use bounded `limit` and an opaque `cursor` or `nextCursor`. Uploads use the declared byte count and supported binary content type. Failed mutations can be retried with the same idempotency key and the original payload. An expired receipt or restore epoch requires reconciliation, not blind replay. Full request/response schemas and examples are available locally in `/api/docs`; no hosted documentation service is required.

## Acceptance for every feature checkpoint

The feature is incomplete until a client using only the documented API can exercise it. Verify success, malformed input, unauthenticated use, insufficient scope, foreign-owner IDs, stale revisions, replayed operations and interruption at a meaningful point. Generate the schema, compile a small client example, and compare behavior against it. Final coverage at CP11 maps every durable UI action to a tested route.

No hosted developer account, Google service, paid SDK or access to OpenKeep's internal database should be necessary to integrate with the finished app.
