# Changelog

All notable changes to Pinlea are documented here.

## Unreleased

### Added
- **Sliding session renewal and `PINLEA_SESSION_DAYS`:** Active browser sessions now automatically extend their expiration window and cookie once per day (up to half the configured session lifetime) while keeping idle expiration and instant revocation intact. Session length is configurable via `PINLEA_SESSION_DAYS` (1 to 365 days, default `30`).

### Fixed
- **VAPID key generation command:** Fixed the `docker compose exec` working directory (`-w /app/apps/server`) in `docs/operations.md` and added a short Web Push VAPID setup snippet to `README.md`.

## v0.1.0 (2026-12-20)

### Added
- **Brand and identity:** Renamed the app to **Pinlea** with an original Forest Mint Pinned Note Leaf SVG logo, harmonized light/dark Forest Mint accent palette, updated web favicon, PWA icons (including maskable), and browser clipper extension branding.
- **Link handling:** Added `Ctrl+Click` / `Cmd+Click` / middle-click and a floating "Open link" pill inside the rich editor, enabled link previews for notes containing surrounding text, and moved preview banners below card action buttons and into the open note editor.
- **Editor and checklist ergonomics:** Rich-text toolbar controls for strikethrough, bullet lists, numbered lists, and blockquotes; direct text-to-checklist conversion from rich text mode; checklist-to-text conversion (`POST /api/v1/notes/:id/convert-to-text`); checklist "Uncheck all items" and "Delete checked items" actions; `Backspace` to remove empty checklist items and `Tab`/`Shift+Tab` to indent or outdent.
- **Quick actions and media:** "Make a copy", "Copy as Markdown", and "Copy plain text" in the note menu; clipboard image paste (`Ctrl+V`) and drag-and-drop image upload in the editor; explicit "Close drawing" and "Remove drawing" controls; readable filenames in the drawing background selector.
- **Reminders and account settings:** One-click reminder presets ("Later today", "Tomorrow 9:00", "Next week") and searchable IANA timezone picker; Account profile display name update (`PATCH /api/v1/me`), password change (`POST /api/v1/auth/password`), and Active Sessions listing/revocation in Settings.
- **Navigation and shortcuts:** Browser History routing (`/`, `/archive`, `/trash`, `/reminders`, `/settings`, `/label/:id`), global keyboard shortcuts (`/`, `c`, `l`, `Esc`, `?`) with a shortcuts dialog, inline label renaming without native browser prompts, and tooltips on the collapsed desktop sidebar.
- **Security and compliance:** HTTP security headers (CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`), constant-time token hash comparison, `THIRD_PARTY_NOTICES.md`, `SECURITY.md`, `CONTRIBUTING.md`, GitHub issue/PR templates, and multi-arch (`linux/amd64`, `linux/arm64`) release-build CI workflow using Debian's packaged `ffmpeg`.

### Changed
- Split the web client bundle into lazy-loaded route/modal and vendor chunks (initial entry reduced from ~1.2 MiB to ~17 kB, with all chunks under 500 kB and precached by the service worker).
- Captured `beforeinstallprompt` at app startup so the PWA install prompt is no longer missed before opening Settings.
- Raised `docs/proxy.conf.example` `client_max_body_size` from `25m` to `390m` to support 50 MiB audio uploads and 384 MiB ZIP imports.
- Switched Docker runtime audio probing/decoding to Debian Bookworm's `/usr/bin/ffmpeg` and `/usr/bin/ffprobe` via `PINLEA_FFMPEG_PATH` / `PINLEA_FFPROBE_PATH` and pruned bundled npm FFmpeg binaries from the image.

### Fixed
- **Offline and editor traps:** Prevented failed/offline drawing preview uploads from trapping the user inside the editor by adding a local-save escape hatch; fixed replacing an audio recording leaving the previous audio ID as a broken image/OCR target; attached recovery actions to stale-base preserved drafts; cleared stuck SW update guards after opening drawing or audio; guarded Trash/Restore/Purge buttons with `busy`; pruned deleted labels from open editors; auto-applied the active label when creating a note inside a label view; fixed `ReminderControls` attempting to patch closed reminders.
- **Backend and sync hardening:** Exempted `POST /share` from Origin rejection and fixed `$`-pattern replacement injection in share handoff HTML; returned `415` instead of `500` on missing `Content-Type` for binary upload/import routes and allowed `?accountId=` on upload content; returned `422` instead of `500` on corrupt images with valid magic bytes; bounded JSON document recursion depth; allowed Markdown export to fall back to plain text for preserved historical notes; kept `purgeExpiredNotes` running if one note changes concurrently; rejected converting trashed notes and out-of-range future sync cursors; fixed off-by-one push retry attempt counts and moved DNS lookup outside the `owner_streams` lock; fixed `readArchive` hanging on synchronous parse errors.
- **Worker, clipper, and scripts:** Added exponential backoff and error handling around the worker claim/failure loop; applied `limitInputPixels` and EXIF auto-orient on OCR pass 1; enforced a hard 128 MiB streaming PCM cap and `allowRemoteModels` offline guard for audio transcription; requested optional host permissions for clipped image origins in the browser clipper and hardened filename/size/content-type handling; fixed private lock directory permissions in `scripts/portable-backup.py`; made `pnpm dev:local:stop` wait for clean shutdown.

### Remaining before public v1.0 tag
- Physical Android and iOS PWA installation and share-target testing.
- Real vendor Web Push delivery check with live VAPID credentials.
- Multi-architecture (`linux/amd64` and `linux/arm64`) image runtime verification on real hosts.
- Final load/performance report and security review sign-off.
