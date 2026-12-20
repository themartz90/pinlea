# Architecture decisions, version 1

Date: 4 November 2026. These are the recommended implementation defaults for the [product scope](product.md). They are not claims about Google's private implementation. CP01 validates the editor and sync contracts before the application is built around them.

## ADR-001: A modular application with one supported database

**Decision:** use a TypeScript workspace with a React web client and a Fastify backend. Ship the built client and backend in one application image. Use PostgreSQL as the only supported server database for v1.

| Layer | Choice | Why it fits |
| --- | --- | --- |
| Web client | React, TypeScript, Vite, React Router | An interactive private app with local data does not need server-rendered note pages. |
| Interface | CSS variables and CSS Modules, small accessible primitives, Tabler React icons | Keep ownership of the visual language and import only used icons. No large UI kit is required. |
| Editor | Tiptap/ProseMirror open-source core, restricted schema | Familiar rich editing with a boundary for Markdown conversion. CP01 is a release gate for this choice. |
| Local data | Dexie over IndexedDB | Persist the working copy and outbox; React subscribes to local queries. |
| API server | Node.js supported LTS, TypeScript, Fastify | Shared language and schema-driven request/response validation. |
| Contracts | TypeBox JSON schemas, Fastify type provider, generated OpenAPI | One contract should drive validation, API documentation and client types. |
| Server data | PostgreSQL, node-postgres, Kysely, explicit reviewed migrations | Transactions, visible SQL and locking, text search, durable events and jobs. |
| Sync | HTTPS mutations, cursor-based change retrieval, authenticated SSE | Ordinary writes plus immediate server-to-client notification. |
| Files | Local media volume, database metadata, authorized streaming | A normal small installation does not need object storage. |
| Jobs | PostgreSQL job table, bounded worker loop | Reminders and media jobs survive restarts without a required queue service. |
| Tests | Vitest, real PostgreSQL integration tests, Playwright, accessibility checks | Verify domain rules, transactions, browser persistence and visible behavior. |
| Packaging | pnpm workspace, Docker multi-stage build, Compose | One repository and a small supported deployment surface. |

Pin compatible package versions, the Node LTS release, PostgreSQL major, and image digests during CP02. Do not install floating `latest` dependencies based on this document. Record licenses for the exact versions selected.

React documents Vite as an option for building from scratch; Vite emits static production assets. Fastify documents TypeBox integration. Kysely provides typed SQL and migrations. These capabilities support this recommendation; they are not application benchmarks. [React](https://react.dev/learn/build-a-react-app-from-scratch), [Vite](https://vite.dev/guide/static-deploy.html), [Fastify types](https://fastify.dev/docs/latest/Reference/Type-Providers/), [Kysely](https://kysely.dev/), [migrations](https://kysely.dev/docs/migrations).

**Alternatives:** SQLite would reduce the installation footprint, especially for a strictly single-user app. PostgreSQL is selected for one consistent transaction, job and sync implementation across isolated accounts. Supporting both would multiply migrations and failure tests. Next.js/SvelteKit could self-host, but their server-rendering features are not needed here. Drizzle is a reasonable alternative to Kysely; explicit SQL and transaction control are the priority, not an ORM-specific performance claim. No Redis, mandatory S3, Elasticsearch, or microservices in the baseline.

## ADR-002: Private notes with a single owner

**Decision:** every note has one immutable owner. All note data, files, revisions, search results, jobs and sync events must be scoped to that owner. An instance may contain isolated accounts; it has no note-membership table, invites, shared links, presence, or collaboration endpoints.

Use first-run owner setup, closed registration and local login with maintained password hashing/session libraries. Store password hashes with Argon2id, opaque session IDs in secure HttpOnly cookies, and API-token hashes separately. Provide a documented local recovery command without making mail delivery mandatory. Instance administration does not expose a normal UI for reading another account's notes. A server operator still controls storage and can access it outside the application.

Authorization belongs in application services and repository queries, not only in route handlers. Tests must use two accounts and try cross-account IDs for every resource type. Validate owner relationships on attachment and label references as well as on notes. OIDC may be added later; it must not be required for a basic Compose installation.

**Privacy default:** trusted server, HTTPS, no analytics, no mandatory external calls. End-to-end encryption would require a separate design for search, reminders, media processing, recovery and keys. Do not advertise it or add it as a late storage toggle.

## ADR-003: One authoritative content representation

**Decision:** store a versioned, restricted ProseMirror-compatible JSON document for rich text. Markdown is an editing and interchange format through an adapter. Never keep independently writable HTML, Markdown and JSON versions of the same note.

Tiptap recommends JSON persistence and currently labels its Markdown extension beta. Its documented limits include table-cell content and unsupported comments. CP01 must prove the chosen subset rather than assuming lossless conversion of arbitrary Markdown. [Persistence](https://tiptap.dev/docs/editor/core-concepts/persistence), [Markdown and limitations](https://tiptap.dev/docs/editor/markdown).

The current text subset includes paragraphs, H1/H2/H3, bold, italic, underline, strike, links, ordered/unordered lists, quotations, inline/fenced code, and simple tables. Markdown source mode supports that subset. Underline uses a narrowly allowed `<u>` representation because standard Markdown has no underline syntax. Other raw HTML, scripts, embedded frames and active URLs are rejected or rendered as literal text under a documented rule. Images refer to owned attachments; external images do not load automatically.

New JSON and Markdown writes share semantic validation. Tables must be rectangular, with one paragraph per cell and a header row. Supported column alignment is retained; merged cells, custom widths and unsupported table/cell attributes are rejected. Validation never rewrites an invalid source draft into a different document. Canonical archive recovery retains older schema-valid JSON and history, including formatting outside this editing subset. Plain-text derivation still works for those documents. Markdown conversion checks the supported subset before switching modes and leaves the rich draft intact on failure.

Separate checklist notes use stable item IDs, item text, checked state, order and a constrained parent relationship. Markdown task lists can be imported into checklist notes by an explicit conversion. Text-note task syntax must not silently change the note's type. Conversion previews explain unsupported formatting and preserve a recoverable original.

Keep an exact local source draft while the user edits Markdown. Parse and validate before switching modes or saving normalized content. If conversion would drop a construct, keep the source draft and explain the problem; do not overwrite it with the lossy result. The API rejects unsupported input with a structured error. Preserve semantics for the supported subset; do not promise identical whitespace on Markdown export.

Rich content validation, plain-text extraction, Markdown conversion and safe preview rendering live behind a shared content module. The backend validates independently of the browser. Rich HTML rendering needs sanitization and a restrictive content security policy. Keep search text and card previews as derived data that can be regenerated.

**Alternative:** canonical Markdown with a CodeMirror source editor and preview is simpler for source fidelity but less close to Keep's editing flow. If the Tiptap spike fails the acceptance corpus, revisit this ADR before CP03. Do not quietly ship broken source/rich round trips or add a paid cloud editor dependency.

**CP01 validation, 13 November 2026:** retain the Tiptap/ProseMirror decision. The restricted corpus passed for H1/H2, marks, underline, nested lists, code, quotations, simple tables, safe links, Czech text and emoji. A preflight validator rejects unsupported tokens before Tiptap can drop them, and failed source conversion preserves the exact draft. Table whitespace is normalized while its semantic document remains unchanged. The supported subset, checklist conversion rules, commands and browser limits are recorded in [the editor experiment](../experiments/editor/README.md).

## ADR-004: Immediate local feedback, durable device sync

**Decision:** use a revisioned personal-device protocol, not a collaborative CRDT. Removing collaboration makes Yjs/Hocuspocus unnecessary for v1. Two devices belonging to one person can still conflict, so revision checks and recovery remain essential.

```mermaid
flowchart LR
  UI[React board and editor] --> LOCAL[IndexedDB notes and outbox]
  LOCAL -->|HTTPS operations| API[Fastify application services]
  API -->|one transaction| DB[(PostgreSQL)]
  DB -->|committed change log| STREAM[SSE and replay endpoint]
  STREAM -->|authorized changes| LOCAL
  API --> MEDIA[Media volume]
  DB --> JOBS[Job worker]
  JOBS --> MEDIA
```

The UI updates immediately and journals each edit in account-scoped IndexedDB. The journal retains the original note/revision, lineage, intent time, rich document or checklist, and exact raw Markdown. Automatic saving validates that snapshot, updates the local note, consumes the matching journal token and queues its mutation in one IndexedDB transaction. Ordinary capture and editing have no Save button. A successful local transaction permits a saved-on-device state; a server acknowledgement follows database commit. Network writes are coalesced after a short typing pause, with a maximum wait during sustained input. Local persistence does not wait for the network.

Each editor serializes its own local writes and tracks the durability of the latest input version. Closing waits for local persistence. Unsupported Markdown remains recoverable as exact source. Startup resumes interrupted automatic writes only while their journal token still matches, with a browser lock preventing another tab from replaying a live editor's journal. The outbox retains the existing operation identities, revision checks and conflict recovery. Ordinary journals stay out of the board's recovery controls; actual errors and conflicts remain visible.

Opening an editor reads its base note and lineage in one IndexedDB transaction, before typing begins. A later acknowledgement advances the editor's base only when it belongs to that editor's own write. Recovery actions remove only the journal token owned by that composer. Recovered captures retain their note ID: unchanged submissions from two tabs share one note, while distinct edits receive separate IDs. Definitively rejected requests retain their input; a corrected save renews the operation key. Acknowledgements check the durable operation and newer deletion markers atomically. Failed optimistic moves restore server ranks and reapply remaining queued moves without replacing local content.

IndexedDB version 7 adds deletion markers and requires a bootstrap after upgrading older reminder projections. That refresh preserves pending edits. Reminder flags and derived extraction text are projections, so a change to those fields alone at the same revision does not create a content conflict.

Version 8 refreshes the cache with local lineage annotations. Local writes also carry an identity that lets a later editor distinguish a follow-on edit from an independently opened base. Queue entries retain the authored base and, when applicable, a known predecessor. Acknowledging that predecessor can advance its successor; replay and bootstrap cannot promote an unrelated authored revision. A save from a different base preserves its draft before reporting the mismatch. Raw conversion drafts and editor metadata follow the same check.

Manual ranks are reconciled from the authoritative cache and remaining queued moves. The client reapplies only the moves still pending in each affected section after success, rejection, conflict or purge, while retaining local content and its authored revision. Provisional dense renumbering therefore cannot leave sibling ranks behind after the server accepts a different rank calculation or removes the source.

### Server transaction and cursor rules

Each operation carries a stable operation ID, payload fingerprint, target ID and expected revision. In one database transaction, authenticate/authorize, lock the owner's stream row, check the deduplication receipt and expected revision, update the data, increment the revision, append the event, and store the receipt. Return the committed revision and cursor. A retry of the same operation returns its original result; reusing its ID with another payload fails.

Use a per-owner stream counter incremented while holding the row lock until commit. Do not treat a global auto-increment sequence or timestamp as commit order: concurrent transactions can commit out of order and cause skipped events. The modest per-owner write serialization is an intentional starting tradeoff; batch imports and keep transactions short.

Every durable mutation, including an API-token edit, job result, reminder update and deletion, uses this same path. The event log is authoritative for replay. PostgreSQL notifications or in-process wakeups may reduce delay, but clients must recover even if every notification is lost. Do not hold a database connection per idle SSE client.

### Client and reconnect rules

| Situation | Contract |
| --- | --- |
| First sync | Materialize an authorized snapshot and watermark from one consistent database snapshot. Read at most 500 notes per page, with a default of 250. Owner-scoped page tokens refer to stored snapshot rows for ten minutes. Purge and lineage rotation invalidate them. Keep at most three snapshots per owner. Serialization conflicts retry before the response. |
| Normal updates | Fetch/apply changes after the last cursor; atomically persist applied state and cursor locally. Events may be delivered more than once. |
| Server updates while a draft is dirty | Keep the dirty draft and its base revision. Update the remote base separately; never replace the editor contents. |
| Overlapping write | Reject stale revisions. Preserve both local and committed content; offer compare, keep server, or create a separate conflict copy. No silent last-write-wins behavior. |
| Offline queue | Serialize writes per note and coalesce only an unsent tail operation of the same kind from the same authored local base and lineage. Persist dispatch before sending; freeze its key, payload, origin and base revision across uncertain responses and reload. Retry its receipt before later edits. A blocked note does not block independent notes. |
| Expired cursor or long absence | Return an explicit resync-required response. Re-bootstrap while preserving local drafts/outbox, then reconcile. Do not clear pending work. |
| Stale edit after deletion | Return a deleted/conflict result. Recover content as a new note only through an explicit action; never resurrect the old ID. |
| Multiple tabs | Separate account databases; coordinate sends where supported and rely on server deduplication regardless. Keep tab crashes recoverable. |
| Sign-out or account switch | Warn about unsynced work, offer local export, and clear that account's local data on confirmed sign-out. Never show one account's cached notes to another. |
| Server restore | Rotate a sync epoch as part of restore. Reject old-epoch writes before receipt lookup and require reconciliation, preserving local pending work. |

Keep minimal retired-ID records so an expired device cannot recreate a purged note by reusing its ID. Content retention, change-log retention and idempotency-receipt retention are separate policies. A proposed starting replay window is 30 days; operations older than the supported window require reconciliation instead of blind retries. CP04 specifies and tests the exact expiry contract.

SSE is a one-way notification stream, which fits HTTP writes from the client. Use secure cookie authentication for the first-party browser and bearer headers for API clients using streaming HTTP. Never put long-lived tokens in URLs. Configure proxy buffering, heartbeats, timeouts, reconnect backoff and a replay/poll fallback. Multi-tab connection limits must be tested. [SSE behavior](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events).

**CP01 validation, 13 November 2026:** retain the owner-locked transaction and per-owner cursor design. Real PostgreSQL 18.6 tests passed for atomic receipts/events, identical retries, lost acknowledgements, stale overlapping edits, sixteen concurrent commits, deletion, consistent bootstrap, two-client replay and restore epochs. Cursor expiry and old-operation reconciliation have protocol examples but remain CP04 implementation work. See [the sync experiment](../experiments/sync/README.md).

**Warm startup and sync paging:** warm startup reads indexed local summaries and replays changes. Initial provisioning and expired-cursor recovery download the full offline working set in bounded pages. Pages are reconciled with maps and bulk writes, then installed with their watermark while protecting pending/conflicting notes. Overlapping requests share one bootstrap per manager, so polling cannot repeatedly cancel a slow download. Bootstrap and replay calibrate the clock for newly created intent timestamps. The board initially renders 100 summaries and loads more on request.

## ADR-005: An API used by the web app

**Decision:** every user-facing durable operation is available through the supported `/api/v1` API. The frontend is its first client. There must not be a second private route family that receives features without documentation or compatibility checks.

Use schema-defined REST endpoints, OpenAPI 3.1 initially, scoped/revocable personal tokens, pagination, conditional writes and a documented change stream. A stable API version is separate from the app and database schema versions. OpenAPI 3.2 exists, but 3.1 is the initial interoperability target until the selected generator/client tooling passes CP02. [OpenAPI](https://spec.openapis.org/oas/v3.1.2.html), [Fastify generator](https://github.com/fastify/fastify-swagger).

The proposed resource surface and contracts are in [API design](api.md). A checkpoint that adds a feature also adds its API schemas, error cases, ownership tests and examples. CP11 audits coverage; it does not postpone API work until the end.

## ADR-006: Data and module ownership

| Module | Owns | Boundary |
| --- | --- | --- |
| Accounts | Users, sessions, tokens, preferences | Supplies an authenticated actor; cannot bypass note ownership. |
| Notes | Notes, checklist items, labels, ranks, archive/trash | Owns note lifecycle and validation; accepts content through the content module. |
| Content | Versioned document schema, converters, safe previews | Pure transforms; no database or UI imports. |
| Sync | Operation receipts, owner stream counters, events, epochs | Coordinates commits and replay across domain services. |
| Media | File metadata, storage paths, uploads, thumbnails, drawings/audio | Verifies ownership and file state before attaching or serving. |
| Reminders/jobs | Schedules, delivery records, durable jobs | Uses domain services for durable changes; jobs are retryable. |
| Recovery | Revisions, imports, exports, restore procedures | Calls existing write services, never bypasses authorization or event creation. |

Recommended workspace boundaries: `apps/web`, `apps/server`, `packages/contracts`, `packages/content`, `packages/db`, and later `apps/clipper`. Worker mode can use the server image; avoid a separate service package until its responsibilities justify it. Keep infrastructure adapters behind service boundaries and resist generic repositories that conceal transaction requirements.

Each note holds an owner, type, title, document or checklist, color/background IDs, timestamps, revision, pin/archive/trash state and rank. Labels, files, history and reminders are related records. Board layout/density are device preferences; default list behavior and reminder presets are account preferences. File binaries do not belong in note JSON. All queries and search indexes enforce account ownership.

## ADR-007: Search, media and jobs stay on the host

Use an indexed, language-neutral word search over titles, derived note/checklist text and OCR/transcripts. The API and local index split lowercase Unicode alphabetic characters, decimal digits and underscores into terms. Every query term must occur. There is no stemming, accent folding or substring matching; a query with no word terms is treated as empty. PostgreSQL stores a generated term array with a GIN index, and IndexedDB stores the same terms. The database expression uses PostgreSQL 18's [Unicode collation](https://www.postgresql.org/docs/18/collation.html), independent of the database's default locale. The English/Czech and Unicode fixtures compare both implementations.

Board queries combine label, color, type and active/archive/trash state with media, URL and reminder filters. URL matching covers literal HTTP/HTTPS/mailto URLs and supported document links. A reminder means at least one scheduled or paused reminder. Pinned notes come first. Manual order compares rank, creation time and ID; created/modified sorting is descending, with ID as the tie-break. Offline search covers the downloaded working set and says when results are incomplete.

Manual movement names a source note, destination note and before/after placement. It stays within one pin/archive/trash section. Changing pin sections requires an explicit Pin or Unpin action first. The browser offers moves only in unfiltered manual order. The owner-locked server evaluates the destination's current position and checks the source revision. Both clients use the same fractional-rank calculation. Exhausted rank gaps trigger deterministic section renumbering and revisioned events. Stale concurrent edits remain conflicts; renumbering does not silently overwrite them. Board drag, touch and keyboard presentation belongs to UX1.

Uploads use generated storage IDs, strict size/type limits and staged files. Validate content, finalize the binary atomically, then make its database reference visible. Track incomplete/orphan files for cleanup. Download and thumbnail requests authorize the owner; filenames never determine storage paths. Replacing media must preserve references needed by live notes or supported recovery. Backup mode must stop writes and destructive cleanup while capturing database and media together.

Jobs claim bounded work with leases, retries and stable result keys. Thumbnails may run in a limited subprocess. OCR and speech recognition belong in optional CPU workers with resource limits; no inference work runs in the request/event loop. Evaluate Tesseract and a local Whisper-compatible runtime at CP08, including model licenses and CPU/RAM cost. These are candidates, not selected production dependencies.

Reminders store the intended local time, IANA time zone, recurrence and next UTC occurrence. Give each occurrence a unique ID and deduplicate delivery. Specify daylight-saving transitions, host downtime, archive, trash, completion and snooze. Web Push uses browser/OS push infrastructure even with a self-hosted application; it is optional and must not carry note text by default. In-app delivery works without it.

Optional link previews require explicit outbound-fetch settings, SSRF protection, redirect/DNS checks, content limits and safe parsing. Remote image URLs, imports and pasted HTML are untrusted input. No preview fetching by default.

**UX4 implementation, 18 November 2026:** the account preference `linkPreviews` defaults to false. A separate owner-bound cache stores derived metadata and re-encoded thumbnails for single-URL notes. GET only reads the cache; POST can fetch after checking consent, note ownership and the current sync epoch. Fetching runs outside database transactions. The final write locks the owner again and rechecks the URL, consent revision and epoch, so an earlier request cannot repopulate invalidated data. Cache writes do not change canonical note revisions, history, operation receipts or sync events. They are repeatable derived work, not offline note edits.

Every page, image and redirect destination receives scheme, port and public-address checks. DNS results are validated and pinned to the outgoing connection. Requests send no session credentials, reject compressed responses and cap headers, redirects and downloaded bytes. Only signature-validated JPEG, PNG and WebP images reach bounded decoding; thumbnails are re-encoded as JPEG. No external image URL is rendered in the browser. Cache entries expire after 24 hours, including unavailable results, and are bounded to 500 per owner. Content/type changes, trash, purge, opt-out and epoch rotation invalidate the applicable rows. See [the API contract](api.md#link-previews) and [operator limits](operations.md#link-preview-cache).

## ADR-008: Compose, recovery and measured performance

The default long-running services are `app` and `db`. PostgreSQL has a named data volume; the app has a media volume. A one-shot migration command runs under a database lock before the app becomes ready. Optional workers use a Compose profile. Existing HTTPS proxies are supported; supply a small example proxy configuration. Do not expose the database port by default.

Use non-root application containers, health/readiness checks, bounded logs, graceful shutdown, secret files or protected environment configuration, explicit trusted-proxy settings and a documented base URL. Local development may use localhost; real device PWA use needs a secure origin. Build linux/amd64 and linux/arm64 candidates and test both before claiming support. A separate frontend production container is not required.

Ship backup, restore and upgrade instructions with versioned images. Start with a supported maintenance-mode backup: stop application/worker writes and media cleanup, capture PostgreSQL and media, record application/schema versions and hashes, then resume. Restore into a separate clean instance first, rotate the sync epoch, verify accounts/notes/files/history, and test a previously offline client. A volume alone is not a backup, and a live copy of PostgreSQL's data directory is not a substitute for a consistent database backup.

Proposed performance gates below are engineering targets, not achieved numbers. CP01/CP04 establish a baseline; CP12 reports hardware, browser, dataset, network and concurrent clients with results.

| Scenario | Initial target |
| --- | --- |
| Input to visible local update | p95 under 50 ms on the reference device, without network dependency. |
| Local draft persistence | p95 under 100 ms for ordinary notes, with storage failures surfaced. |
| Cross-device text sync | p95 under 500 ms from local commit to another foreground client's update on a healthy LAN; under 1 s with a defined 100 ms round-trip WAN profile. |
| Warm board | First usable board within 1 s for an account with 10,000 ordinary notes, loading summaries incrementally. |
| Server search | p95 under 200 ms at the defined small-instance load and 10,000-note dataset. |
| Resources | Measure idle and active app/database usage on a 2-core, 2 GB reference host; heavy workers get separate budgets. No minimum hardware claim until tested. |

Do not mount editors in every card, fetch every full note at startup, or repeatedly lay out the full board for one changed note. Use compact summaries, indexed local queries, lazy media and bounded rendering. Introduce virtualization where measurements show it helps without breaking keyboard/screen-reader behavior. Publish realistic limits and revise a target explicitly when evidence shows a better tradeoff.

## Decision status and changes from research

Martin fixed MIT, no collaboration, Markdown, the aligned grid, expanded colors, themes and a supported API. Other decisions above are the recommended v1 architecture. The older research remains evidence, but its suggested Yjs/WebSocket collaboration stack and open license discussion are superseded. Record future changes by updating the relevant ADR with a date and reason, then adjust the affected checkpoints.
