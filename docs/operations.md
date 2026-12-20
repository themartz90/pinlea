# Operations guide

Always verify backups and restores against a separate instance before relying on them for real notes. A named Docker volume by itself is not a backup.

## Link preview cache

Migration `018-link-previews` adds an owner-bound metadata and thumbnail cache with invalidation triggers. The feature is off by default and each account enables it in Settings. Enabling it permits the server to contact the websites in visible single-URL notes. Pages receive the server's IP address and requested URL; Pinlea sends no account cookies or authorization headers. Existing notes and ordinary editing work without it.

Only HTTP/HTTPS on their standard ports are eligible. Private, loopback, link-local, multicast and other special-purpose addresses are rejected, including IPv4-mapped forms. Native IPv6 must be within `2000::/3` and pass the address library's unicast checks. Each redirect and thumbnail destination is checked again, and validated DNS addresses are pinned to their connection. This policy intentionally excludes local intranet previews.

Fetching has an eight-second network deadline, at most three redirects, 16 KiB headers, 512 KiB HTML and 2 MiB image download limits. Raster decoding is limited to 16 million pixels and the remaining deadline. Stored thumbnails are JPEG, at most 320 by 200 pixels and 100 KiB. Each application process permits four concurrent fetches, at most two per owner. HTML parsing does not execute scripts. These limits do not guarantee that a third-party site provides usable metadata.

The cache keeps at most 500 entries per owner, including unavailable results. That permits up to about 49 MiB of thumbnail bytes per owner, plus metadata and database overhead, separately from the media-upload quota. Entries older than 24 hours are not served; the next eligible request refreshes them. Expired rows can remain stored until refreshed, evicted or invalidated.

Changing note content/type, trashing or purging a note, disabling previews and rotating the account's sync epoch invalidate the applicable cache. Portable note exports exclude previews. Operator PostgreSQL backups include them; disabling previews cannot alter an existing backup. Restore epoch rotation removes restored cache rows. Keep backups under the operator's retention policy.

## Browser updates and capture recovery

Each production build has an immutable shell cache containing its complete asset list and hashes. A replacement worker becomes eligible only after every asset has downloaded and passed its hash check. A failed or missing asset leaves the prior shell available offline. The active shell does not combine newly fetched HTML with older cached JavaScript.

If sign-out removed the active worker's cache and a later sign-in staged the waiting build, a new tab can use that complete build offline while another tab still defers activation. The worker keeps that navigation's shell selection for its asset requests. Reads do not recreate missing caches, and an incomplete cache cannot supply the navigation. Existing dirty tabs keep their drafts and update guards.

Applying an update checks every app tab, flushes recoverable drafts and blocks while a tab has an active dirty editor, quick capture, media operation, API mutation or pending outbox. Save the work or close the editor to leave its persisted recovery draft, then retry the update. Tabs briefly lock input during activation and reload together. A closed draft can be recovered after reload, including raw Markdown that could not be converted. A timed-out or unresponsive tab leaves the update waiting.

Sign-out clears shell caches along with local account data after the app's pending-work confirmation. A successful login stages the waiting build when there is one, otherwise the active build. Closing the last tab lets a waiting worker activate naturally. Activation joins requested staging. If an older page warmed only the active worker, the replacement checks for a valid session before staging its missing cache. Signed-out activation leaves caches clear. Offline use still needs a successful download of the build that will serve it. Browser storage eviction can remove local data, so keep an operator backup and sync recoverable work when possible.

Explicit activation uses the same session check before recovering a missing cache. A stale update request after sign-out leaves caches empty, including when another tab refuses activation.

An uncertain image upload keeps its retry state in the open editor. Updates wait until it is retried and the note is saved, or the user leaves that editor. This guard does not make an unfinished upload recoverable after a browser crash. A newly created token stays only in memory while its one-time value is visible. Updates wait for a successful copy or explicit dismissal. Closing that view still loses the value; the token can be revoked and replaced.

HTTP import start and retry register processing with the app's background-work lifetime. Graceful shutdown stops new timer work, ends live streams, waits for accepted requests and drains registered work before closing the database pool. Import receipts, staged sources and leases remain the recovery contract for an abrupt stop.

The unpacked clipper build is under `apps/clipper/dist` after `pnpm --filter @openkeep/clipper build`. Create a personal token with `notes:write` and `media:write`; read scopes are not needed for capture. The token stays in extension-local settings. Pending source text, image bytes, upload progress and the exact note request stay in extension IndexedDB until acknowledgement or explicit discard. Reopening the popup offers retry for the same operation. Its server, account and restore epoch remain bound even if settings change. Discarding an uncertain save cannot remove a note that already committed. A restricted page may prevent extraction; settings and manual text capture remain available. Store publication and non-Chromium extension support are not verified.

The local API reference at `/api/docs` and schema at `/api/docs/json` require a session cookie or valid bearer token. Use the app's login on the same origin for browser access. `/api/v1/capabilities` describes supported optional workers; it does not report whether a worker is running. A base Compose install can capture notes while processing jobs remain queued.

## Maintenance backup

Run the Linux backup script from the selected Compose workspace. It requires Python 3 and Docker Compose. Set `COMPOSE_PROJECT_NAME` or `COMPOSE_FILE` when the instance uses a non-default project or Compose configuration. The script discovers the app's actual media mount and stops the app and optional processing worker while copying data:

```sh
bash scripts/backup.sh /absolute/path/to/private-backup
```

The destination must be a new absolute directory. The backup contains a PostgreSQL custom-format dump, media archive, per-table and per-file hash inventories, selected project/mount metadata and SHA-256 checksums. A completed staging directory is renamed into place after the files have been flushed. Keep it outside the repository and protect it as private note data.

The script restores each existing service's running and paused state after success, command failure, Ctrl+C or SIGTERM. A previously stopped processing worker stays stopped. The database is started temporarily if needed. A host crash or SIGKILL cannot run that recovery handler; use the service-state metadata and inspect the source project before resuming it. Stop any external database writers before backup. The maintenance window covers all application writers, but does not prevent a separate database administrator from changing data.

Backup and restore take an exclusive maintenance lock for the selected Docker daemon and Compose project before inspecting service state or checking the target. Overlapping invocations wait for that lock. Run maintenance commands on the Docker host so they share its `/tmp` lock files. Direct Docker commands and scripts running on another host do not participate in this lock.

## Media limits and cleanup

Images and drawings are limited to 10 MiB each, and audio to 50 MiB. The default per-account storage quota is 2 GiB, including staged uploads and retained import archives. Set `PINLEA_MEDIA_QUOTA_BYTES` to a positive integer to change it. Cleanup runs at startup and hourly, removing incomplete uploads after they have been unchanged for 24 hours. Independently uploaded ready media is retained while detached, because an offline device may still have a pending note that references it. Generated drawing previews follow the note-retention links described under migration 017 below. Use the owned attachment deletion API to reclaim detached ready media explicitly. Referenced media is preserved. Audio is checked with FFprobe for a real audio stream before it becomes available.

Audio recording currently produces WebM/Opus in Chromium where supported. The server also accepts Ogg and MP4 audio with a recognized audio stream. Actual microphone permission and hardware behavior still depend on the browser and device.

## Optional local OCR and transcription

Start the optional worker with:

```sh
docker compose --profile processing up --build -d
```

The worker uses Tesseract.js 7.0.0 for English (`eng`) and Czech (`ces`) OCR, and Transformers.js 4.3.2 with the Apache-2.0 `Xenova/whisper-base` ONNX model at revision `64da57285918e20ea79ea5c88eed7197933abaa8` for transcription. The first job downloads language data or model files from the upstream Tesseract and Hugging Face hosts. The Compose worker is limited to 2 CPUs and 2 GiB RAM. Model files persist in `processing_models`; note media is mounted read-only.

After downloading and verifying the model cache, set `PINLEA_MODELS_OFFLINE=true` to disable remote Transformers models. Keep the model volume available. Tesseract language files are also cached in that volume. No hosted inference API is used.

Jobs survive restarts, use leases and independent heartbeats, retry transient failures up to three attempts, and can be cancelled or explicitly retried. Extracted text is derived data, separate from the authored document. Original media is preserved. Low-confidence OCR retries three rotations, which increases processing time for difficult images.

Each job runs in its own engine process. Cancellation, a lost lease or an unresponsive ownership check stops that process and its children. An expired cancellation becomes terminal during server maintenance even if the optional worker is stopped. A late result cannot complete a newer attempt.

The engine also watches its IPC connection to the worker supervisor. Losing that connection stops its process tree, including after an abrupt supervisor exit. Queue selection skips locked account streams before applying its work limit. Reminder completion defers a contended account until its claim can be retried, allowing other accounts to continue.

Migration 017 records note-to-drawing-preview retention links, including superseded previews and ordinary attachments that reuse a known generated preview. Each consuming note retains its link after detachment until that note is purged or expires. Permanent purge and trash expiry retire the file after its last retaining note is gone. Standalone uploads are unaffected. The migration backfills owned, ready drawing previews from current notes, replay, receipts and stored bootstrap snapshots, then records ordinary consumers of those known previews. It does not guess the role of older unmarked files or reconstruct references that were already lost. Take the usual pre-upgrade backup. Restore that matching backup to downgrade.

The test fixtures recognized English and Czech OCR accurately, including a rotated image. Whisper base transcribed the English sample accurately; added noise changed one phrase. The synthetic Czech eSpeak sample produced inaccurate text, so Czech transcription remains provisional and needs testing with natural recordings before relying on it.

## Reminders and notifications

Reminders use an exact local date/time and IANA timezone. In Europe/Prague, a nonexistent spring time moves forward past the gap, and an ambiguous autumn time uses the earlier instant. Daily, weekday, weekly, monthly and yearly recurrence uses calendar dates, not fixed 24-hour additions. Missed recurring occurrences advance to the next future occurrence after one notification.

Scheduled completion and recurrence advancement increment the reminder revision and enter ordered sync replay. Clients must use the new revision for later edits. A faulty stored schedule is deferred for five minutes without blocking API startup or other reminders; editing it through the reminder API clears its claim.

Archived notes keep reminders active. Trash pauses them; restore resumes them, with recurrence moved past missed schedules. Purging a note removes its reminders and pending deliveries. Snooze changes only the current occurrence. Completion stops future occurrences without deleting inbox history.

The in-app inbox needs no extra configuration. With notification permission, an open tab can show newly due reminders on the board. A browser enrolled in background push uses its subscription for delivery. If you enabled push on an earlier version, enable it again on that device to avoid duplicate foreground alerts. For background Web Push, generate a VAPID pair and set `PINLEA_VAPID_PUBLIC_KEY`, `PINLEA_VAPID_PRIVATE_KEY` and `PINLEA_VAPID_SUBJECT` in `.env`, then recreate the app:

```sh
docker compose exec -w /app/apps/server app node --input-type=module -e "import { generateVAPIDKeys } from 'web-push'; console.log(JSON.stringify(generateVAPIDKeys()))"
docker compose up -d app
```

Push messages contain only a reminder ID, occurrence timestamp and `/reminders` URL. Delivery uses five bounded attempts, lease recovery and revocation for expired subscriptions. Occurrence uniqueness prevents duplicate queue entries, but a lost transport response can still cause a duplicate browser notification. Do not promise exactly-once delivery.

Push endpoints must use HTTPS on port 443, without credentials or fragments. The default allowed hosts are `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com` and subdomains of `notify.windows.com`. `PINLEA_PUSH_ALLOWED_HOSTS` replaces that list with comma-separated exact hosts or `*.domain` suffixes. Both registration and dispatch reject private, local and reserved addresses. Dispatch resolves again and pins the approved address for the HTTPS request. DNS checks have a five-second deadline and delivery has a ten-second deadline; redirects are not followed. Private push servers are not supported by this policy.

## Clean restore and rollback

Format 2 checks every ready attachment against its stored size and hash. Images also need a thumbnail. Retained import archives must match their database size and digest so a cancelled or failed import can be retried after restore. A missing file stops the backup before the destination is published. Restore repeats these checks against the restored database.

Restore a format 2 backup into a new, unused Compose project. The script validates checksums and media inventory before creating containers, then discovers the target mount from its new app container. Bind mounts, external volumes, existing target volumes and an existing project are rejected. After importing the dump and files, it compares every table and regular-file hash with the backup before applying migrations or starting background work:

```sh
PINLEA_RESTORE_PROJECT=pinlea-restore-test bash scripts/restore.sh /absolute/path/to/private-backup
```

The restored app defaults to port 18081. Set `PINLEA_RESTORE_PORT` and `PINLEA_RESTORE_BASE_URL` for another address. Use the intended application image and matching configuration/secrets from the source installation. Restore starts the app and database, then waits for the app's `/ready` response before reporting success. Optional processing stays stopped. The readiness deadline defaults to 120 seconds; `PINLEA_RESTORE_READY_TIMEOUT` accepts 1 to 900 seconds. Failure stops only containers marked as belonging to that restore invocation, leaving the new volumes available for inspection. A failed target is no longer a clean restore target; choose another project name for the next attempt.

### Earlier format 1 backups

Format 1 recovery is an explicit, isolated operation. Keep the original backup unchanged and select a new project and port:

```sh
PINLEA_RESTORE_PROJECT=pinlea-v1-recovery PINLEA_RESTORE_PORT=18082 \
  PINLEA_RECOVER_FORMAT1=1 bash scripts/restore.sh /absolute/path/to/format1-backup
```

The old checksums must pass. Recovery imports the dump into the unused database, then verifies every ready attachment's size and SHA-256 against the media archive. Missing or mismatched bytes, missing database hashes or unresolved note media references stop recovery. This catches earlier backups that captured the wrong media volume when the expected files are unavailable.

Only verified ready binaries are extracted. Thumbnails are regenerated from those binaries. Unreferenced files, incomplete uploads and retained import ZIPs are omitted because their relationship to the dump cannot be established from format 1 metadata. Import jobs lose source retry availability; incomplete upload reservations follow normal cleanup. Format 1 has no original per-table or full file inventory, so those independent comparisons cannot be recreated. This procedure cannot recover bytes absent from the old backup.

After checking the recovered notes and media, make a format 2 backup of the recovered project:

```sh
COMPOSE_PROJECT_NAME=pinlea-v1-recovery PINLEA_PORT=18082 \
  PINLEA_BASE_URL=http://localhost:18082 bash scripts/backup.sh /absolute/path/to/new-format2-backup
```

The original installation and format 1 backup remain available until that verification is complete. Without `PINLEA_RECOVER_FORMAT1=1`, format 1 input is rejected.

### Restore lineages and client recovery

Migration `013-restore-lineage` retains existing numeric epochs as text in the database, while the API continues to present them as numbers. Each clean restore assigns every account a new random UUID epoch and a lineage start time. Restoring the same bytes twice produces independent lineages. Old numeric and UUID origins receive `STALE_EPOCH`. Queued work carries its original lineage separately from the retry's `Sync-Epoch`, so a slow device clock does not make a current-lineage operation look pre-restore. Legacy work without an origin still uses the lineage-start timestamp barrier. Fresh requests that omit queue/epoch headers cannot be identified as old offline work.

The current browser compares its persisted metadata and each queued operation with the new bootstrap lineage. Older outboxes without per-operation epochs are checked against their stored numeric epoch and queued time. Pending drafts move into the conflict view for an explicit decision, including pending new notes. Reload preserves these recovery drafts. A delayed bootstrap cannot replace a newer lineage or cursor another tab already wrote to shared storage. New queue timestamps use bootstrap server time plus elapsed device time; already queued timestamps retain their original age and the 30-day expiry policy. Review recovery drafts before sending copies. This behavior requires the current browser code; an older cached client must be updated before reconnection.

Keep the previous live project and backup until verification is complete. Roll back by stopping the restore project and restarting the previous project. Do not delete its volumes. Apply upgrades to the live project only after the clean restore and an old offline-client check pass. Retain backups before every migration; rollback to the previous application version requires restoring the matching pre-upgrade backup.

Text and checklist history is retained for 30 days by default. Set `PINLEA_HISTORY_RETENTION_DAYS` to change it.

## Purge and sync retention

Permanent note purge removes the note, its history, reminders and notifications. It also removes attachments used only by that note and their processing jobs, including legacy drawing backgrounds outside the attachment list. Media still referenced by another note remains available. Independently uploaded ready media is retained for pending offline work until explicitly deleted. Import reports replace purged titles with `Deleted note` and remove their warnings. Stored source identities and import operation keys use hashes rather than filenames; content-free import provenance remains so a retry cannot recreate the purged source.

Purge removes related content from replay events and operation receipts in the same owner-locked transaction, using resource identities and defined references rather than text matches. Ordinary links or prose mentioning a retired ID do not invalidate another note's receipt. Replay expires through the last affected content-bearing event. Older cursors receive `410 RESYNC_REQUIRED`; clients bootstrap while preserving pending work. Retired note IDs and receipt keys, endpoints and payload hashes remain as deletion and deduplication metadata. Content-free purge acknowledgements remain retryable until normal receipt expiry. A retry whose result was removed receives `OPERATION_RECONCILIATION_REQUIRED`, and a retired note ID cannot be reused.

Replay payloads and receipt results expire after 30 days, checked at startup and hourly. This does not delete current notes. The normal trash and history settings still apply to those resources separately.

Startup and hourly maintenance also scrub retained events and receipt results for IDs retired by older app versions. Media references still present in those payloads are reconciled against current notes before removal.

File removal is queued durably before media ownership is deleted. Startup cleanup and a 15-second maintenance task retry pending deletions, including temporary thumbnails. A per-file error leaves the queue entry available for the next attempt and does not stop readiness or unrelated work. Database failures still propagate. Database purge can finish while physical deletion is pending. The queue is not an operator backup or a restore mechanism.

Operator backups and downloaded exports have their own lifetime. Purging online data cannot edit an existing backup or export. Delete or rotate those copies under the operator's retention policy. Restoring an older copy can restore its content. Default request logs contain route templates and request IDs, with query values and request bodies omitted.

Migration `011-retention` adds the replay floor and file-deletion queue and allows expired receipt results to be cleared. Back up before upgrading. Returning to an application version that expects every receipt result to be present requires restoring its matching pre-upgrade database.

Migration `012-retention-identities` adds receipt resource identities and hashes existing import source/operation keys. Old import operation keys are normalized on retry, preserving the original payload fingerprint and result. Import provenance can refer to a retired note as a deduplication tombstone. These identity hashes cannot be reversed by a downgrade; restore the matching pre-upgrade backup instead. Legacy import keys retain their old normalization rule; new imports use full hashes bound to their job and lineage.

### Import source archive lifetime

Migration `014-import-staging` adds source digests, quota reservations and durable mappings from import media to owned attachments. An import's source ZIP is written and flushed as `<job-id>.import.upload`, then renamed to `<job-id>.import`. Startup and the 15-second maintenance task recover a complete staged file using its recorded digest. Resubmitting the same owner, lineage, operation key and bytes returns the existing job. Changed bytes with the same key fail. A retained job from an earlier lineage needs an explicit retry decision.

Failed and cancelled jobs retain their source ZIP for seven days. Explicit retry extends this period. The source ZIP and all reserved attachments count toward the account quota. Success, expiry or Settings' discard-source action queues source deletion durably and removes unreferenced media staged by that import. Imported notes and their referenced media are preserved. File deletion failures stay queued for the next attempt. The import list remains available after reload, including its expiry and retry status.

Legacy retained ZIPs are inventoried when recovered; their seven-day period starts with migration. Purging an imported note scrubs its report and keeps a source-identity tombstone, so retry cannot recreate it. Operator backups and the user's original input ZIP have their own lifetime.

Inventorying existing ZIPs does not allocate more storage. An account already above quota can still start the service and discard or expire those sources. The recorded bytes count toward quota, and new archive/media reservations stay blocked until enough storage is released. Another account remains usable.

### Portable archive limits and fidelity

Writer and reader share these bounds: 2,000 notes, 12,001 files, 250 MiB of media, 80 MiB of canonical metadata, 96 MiB per file, 320 MiB expanded and 384 MiB compressed. All limits apply together. A large account that exceeds them needs a full operator backup; splitting portable exports is not implemented. JSON note files contain JSON objects. Every export also includes the canonical manifest, so derived Markdown, text and HTML files are not used as competing writable formats.

Canonical import remaps note/media IDs and preserves manual rank, color, checklist IDs and hierarchy, timestamps, fresh label metadata, reminder status and retained history. Label-only archives are supported, including labels that use astral Unicode characters. Existing labels with the same normalized name are reused with their existing metadata. Detached media is exported but omitted during import, with a preview warning for each file. OCR and transcript text must be regenerated from retained media. Preview reports unsupported fields before apply. Google Takeout supports HTML notes with adjacent JSON metadata and local images. Text stays literal, and a nested checkbox affects only its own item. JSON-only notes, remote/ambiguous or unsupported images and richer HTML features have explicit preview warnings or rejection. Supported image signatures, per-image sizes and total image bytes are checked before apply. Real Takeout fidelity remains provisional because only synthetic fixtures have been tested.

Canonical archives preserve historical stored label names, including whitespace and names longer than the current API limit. New Takeout label names must contain 1 to 80 Unicode code points, matching API create/rename validation. Preview rejects invalid names before staging. Takeout preview and apply count a resolved image path once within each note, even when several image elements reference it. References from separate notes each create an attachment and count toward the media limit.

Use canonical JSON to recover older schema-valid content that lies outside the current editor subset, such as an H4 heading or a merged table cell. Its JSON and retained history are preserved after reviewing and accepting the preview warnings. New note writes and Markdown conversion still enforce the editing subset; conversion failure leaves the original draft available rather than removing unsupported formatting.

Export snapshots metadata and media under the account's write lock, releases that lock, then compresses the ZIP in a child process. The response streams a temporary file. Disconnects terminate compression and release the snapshot; startup removes interrupted snapshots whose parent process no longer exists. Snapshot preparation still takes disk space and briefly holds that account's writes. Size and latency measurements are environment-specific and recorded with the R2 checks.
