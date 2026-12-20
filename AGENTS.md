# Pinlea project instructions

## Project and current stage

Pinlea is an MIT-licensed, self-hosted notes app inspired by Google Keep. Docker Compose is the intended deployment method.

Core features, offline-first sync, media/drawing/audio support, opt-in link previews, Forest Mint branding, brightened 25-color palette, and 13 card backgrounds are implemented and covered by unit, PostgreSQL integration, and Chromium browser suites. Use the [persistent dev preview](docs/development.md#open-the-development-board) for design feedback and the disposable test servers for regression checks. Preserve local-first writes, ownership and failure recovery.

Read the [README](README.md), [product scope](docs/product.md), [architecture](docs/architecture.md), and [API design](docs/api.md) before substantial work.

Current user instructions take priority. Prefer current code and observed behavior for implementation facts; when they diverge from the intended design, document the difference and resolve it deliberately. Do not silently treat drift as a new requirement.

## Product boundaries

- Preserve fast capture, a familiar note board, labels, checklists and recoverable editing.
- Support masonry, aligned rows of equal-height cards, and list view. The aligned grid is a confirmed requirement.
- Include Markdown, an expanded named color palette, and light/dark themes.
- Every note has one owner. Do not add collaboration, invitations, shared links, memberships, presence or multi-owner editing.
- Several isolated accounts may share a server. This is not permission to expose one account's notes to another.
- Every durable user-facing operation must be available through the supported API.
- Use original branding/assets and suitable dependency licenses. Keep the project MIT; preserve third-party notices. Tabler Icons are the intended icon set.
- Core use must not depend on Google, hosted sync, paid editor services, analytics, or cloud AI. Optional outbound services require explicit settings and documentation.
- The proposed privacy model trusts the server operator. Never claim end-to-end encryption or guarantees that the implementation does not provide.

## Architecture rules

The current recommendation is React/TypeScript/Vite, Tiptap, Dexie/IndexedDB, Node.js/Fastify, schema-defined REST/OpenAPI, PostgreSQL with Kysely, and HTTP mutations plus SSE/replay. Keep database/media storage local in the default Compose deployment. Heavy processing uses optional workers.

Use the architecture decisions rather than introducing another framework, database or queue without evidence. CP01 validates the risky editor/sync choices. Runtime versions must be selected and pinned during implementation, not guessed from old documentation.

- Keep content transforms, contracts, domain services and infrastructure separate. The client does not import database/server internals.
- Keep one authoritative versioned content format. Markdown/HTML/plain text are adapters or derived representations, not competing writable stores.
- Commit state, operation receipts and ordered sync events atomically. A notification is not a durable log.
- A save acknowledgement must reflect the promised persistence level. Distinguish local persistence from server commit.
- Use revision preconditions and preserve conflicting drafts. Never implement silent last-write-wins for note content.
- Reconnect, expired cursors, purge, old operations, sign-out and restore epochs must preserve or explicitly reconcile pending work.
- Enforce ownership at service/query boundaries, including labels, media, jobs, history and sync.
- Add API schemas, errors, examples and tests with the feature. Do not leave the API as a final wrapper around private UI routes.

## Working through checkpoints

Follow the current authorized phase. A planning request does not start implementation. Expand only the next checkpoint into concrete tasks, using current evidence and existing decisions. Make small reviewable changes, preserve others' edits, and avoid unrelated rewrites.

Keep a concise checkpoint record with the tested commit/environment, actual checks, results, migrations and limitations. Do not mark a checkpoint complete because a build passes while its behavioral exit checks remain open. Preserve valid results; rerun when changes or failures invalidate them.

CP02 application commands are documented in [docs/development.md](docs/development.md). Use the root package scripts for install, lint, typecheck, tests, API generation, builds, and browser checks. The CP01 experiments retain their separate commands.

For docs-only work, check local links, structure, factual consistency and the staged diff. For implementation, test meaningful changed behavior. Sync/auth/import/retention/migration work needs failure and data-isolation tests. Use real PostgreSQL integration tests for transaction guarantees. Inspect substantial UI changes rendered in both themes and relevant screen sizes, with keyboard/touch and error states.

## Models and delegation

Preserve Martin's selected root model and reasoning effort. Do not switch or spawn a suggested model automatically.

Prioritize lower total usage over speed. Handle work directly by default; use scripts for deterministic checks. Automatic execution delegation is limited to suitable bounded Luna work when the handoff and review are expected to save total effort. Check current model IDs and preset overrides rather than pinning an older family member.

Preserve independent Astra review for substantial or risky changes, including final review of Sol's work. This review is authorized by the project instructions; it does not authorize other Sol/Terra/Astra execution children. Reuse an existing suitable reviewer and avoid duplicate reviews. Other execution delegation needs Martin's request or a specific applicable project instruction.

Give a delegated task a bounded scope and, for edits, file ownership. Tell the worker it is not alone and must preserve others' changes. The root owns integration, decisions and verification. Children should report blockers before spawning further agents.

## Writing, data and repository hygiene

Use plain, direct, friendly prose, with precise technical documentation. Treat public-facing writing as Martin's writing; use first-person singular where ownership matters. Follow `martin-public-writing` and the detect-only `avoid-ai-writing` check for substantial public text when those skills are available. Never use an em dash. Avoid hype, invented claims, fake team voice or repeated AI-style conclusions.

Never commit real notes, Takeout archives containing personal data, media uploads, backups, tokens, credentials or full environment dumps. Use synthetic/redacted fixtures. Log request IDs and safe metadata, not note bodies or authorization headers. Inspect the staged diff before committing.

Keep the repository private until publication is explicitly requested. The initial repository setup/push is authorized by Martin's request. Future commit/push/deployment/release actions follow the current request and applicable standing instructions; this file does not grant blanket production or publishing permission.
