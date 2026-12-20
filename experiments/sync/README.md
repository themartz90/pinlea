# Sync feasibility experiment

This is a disposable CP01 protocol harness, not an API server. It uses a real temporary PostgreSQL instance and two in-memory replay clients to check the transaction boundaries proposed in the architecture.

## Run locally

Tested on Windows with Node.js 24.6.0, pnpm 11.22.0, and PostgreSQL 18.6 supplied by `embedded-postgres` 18.6.0-beta.19. Docker and a system PostgreSQL installation are not needed for this experiment.

```sh
pnpm install
pnpm test
pnpm typecheck
```

The tests start PostgreSQL on local port 55432 and remove their synthetic database files afterward. Only loopback connections are used. The pnpm configuration permits the post-install script for embedded PostgreSQL's platform packages; that script creates symlinks required by the database binaries.

## Transaction contract

A note mutation carries an owner-scoped operation ID, payload fingerprint, sync epoch, note ID, expected revision, operation kind, and content where applicable.

One transaction performs these steps:

1. Lock the owner's stream row and reject a stale epoch.
2. Look up the operation receipt. Return its original result for an identical retry, or reject changed reuse of the operation ID.
3. Check the note revision and deletion state.
4. Write the note, allocate the next per-owner cursor, append the event, and store the receipt.
5. Commit. Only then may the caller receive a successful acknowledgement.

The owner row lock makes cursor allocation and commit order agree. The experiment does not use a global sequence or timestamp as a replay cursor. Events can be replayed more than once, so clients ignore cursors they have already applied.

A bootstrap runs in a repeatable-read read-only transaction. Its note rows and watermark come from the same database snapshot. A client that bootstraps at cursor `n` next requests events after `n`, including a write that committed while the snapshot was being assembled.

## Protocol examples

A successful create or edit returns the committed revision and cursor:

```json
{
  "epoch": 1,
  "operationId": "01J...",
  "noteId": "01J...",
  "expectedRevision": 2,
  "kind": "upsert",
  "content": "Second version"
}
```

```json
{
  "epoch": 1,
  "cursor": 42,
  "revision": 3,
  "noteId": "01J...",
  "kind": "upsert",
  "duplicate": false
}
```

After an acknowledgement is lost, the client retries the identical operation. The stored receipt returns the original revision and cursor with `duplicate: true`; no second event or note write occurs. Reusing the ID with another payload returns `409 OPERATION_CONFLICT`.

A stale edit returns `412 STALE_REVISION` and preserves both the committed note and the local draft. The client can compare them, keep the server version, or create a separate conflict copy. An edit targeting a deleted note returns `409 NOTE_DELETED`; restoring content as a new note requires an explicit user action and a new ID.

Replay uses the epoch and last applied cursor:

```http
GET /api/v1/sync/changes?epoch=1&after=42&limit=1000
```

Events arrive in ascending cursor order. A deletion event is a tombstone, not an empty editable note. A client persists its applied note changes and new cursor atomically in CP04's IndexedDB implementation.

If the requested cursor is no longer in the replay window, the server returns `410 RESYNC_REQUIRED`. The client obtains a consistent bootstrap while retaining its dirty drafts and outbox, then reconciles them against the new base. It never clears pending work as part of re-bootstrap.

If an operation is older than the supported receipt window, the server returns `409 OPERATION_RECONCILIATION_REQUIRED` instead of executing it blindly. The client bootstraps or reads current state, determines whether the effect is already present, and creates a new operation only after reconciliation. CP04 must define receipt and event retention, retired-ID lookup, and the exact reconciliation implementation together.

A restore rotates the sync epoch. Old-epoch writes and replay requests return `409 STALE_EPOCH` before receipt lookup. The client bootstraps the new epoch, preserves pending work, and reconciles it explicitly. The experiment verifies this ordering with a retry whose old receipt still exists.

## Dependencies and licenses

The experiment pins `pg` 8.23.1 and `embedded-postgres` 18.6.0-beta.19. Their package code is MIT-licensed. Embedded PostgreSQL's wrapper binaries are Apache-2.0, and PostgreSQL itself uses the PostgreSQL License. `pnpm licenses list` also reports BSD, ISC, MPL-2.0, and Apache-2.0 transitive licenses. These are development/test dependencies, not selected production packaging.
