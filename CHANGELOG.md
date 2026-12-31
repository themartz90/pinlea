# Changelog

All notable changes to Pinlea are documented here.

## v0.1.1 (2026-12-31)

### Added
- Open **Checklist settings** directly in a checklist or go to **Settings → Checklists**. You can also change where new items go and whether checked items move down in **View options**.
- Active browser sessions now renew automatically. Use `PINLEA_SESSION_DAYS` to set the session lifetime to 1 through 365 days. The default is 30 days.

### Changed
- Settings now starts with a section menu that stays in view as you scroll. On narrow screens, use **Go to** to jump to a section.
- Closing a new note asks Pinlea to sync it straight away. While you type, edits still save locally and sync in batches.
- On large boards, Pinlea reads cards in smaller batches so a long search or filter doesn't hold up saves for the entire scan.

### Fixed
- Checking an item in a long checklist no longer scrolls the editor to the bottom or expands a collapsed group of completed items. Long items wrap on small screens.
- Typing in long checklists no longer redraws every row. At 1,000 items, the editor asks you to remove one before adding another.
- If a title or checklist item is too long to save, the editor marks the field and keeps your full text for correction.
- Long titles no longer push the editor or the restore button off screen on phones.
- Titles with emoji now use the same character limit in the editor and on the server.
- Adding a photo or editing a new note as its first save completes no longer creates a false conflict.
- Fixed clipped card actions and checklist previews in the aligned grid on phones.
- Fixed sideways scrolling caused by the image picker in WebKit on narrow screens.
- Screen readers can now tell a label named Archive from the Archive button. Label headings also show a tag icon.
- A new import stays in **Previous imports** even if loading its progress fails. You can retry the progress check without uploading the archive again.
- Settings and reminders now show loading errors where they happen. Refreshing checklist settings after a conflict leaves an unsaved display name alone.
- If another tab saves new work during logout, Pinlea keeps it on the device and asks you to sign back in to the same account to sync it.
- Fixed an account mix-up when the browser couldn't cache the signed-in profile. Finishing logout in one tab no longer clears a newer login in another.
- Live updates resume after a failed **Retry sync**. Late responses from a previous session no longer interfere with the next login.
- Pinlea now tells you when it runs out of browser storage while sending a queued change or can't read the sync queue.
- Fixed the working directory in the VAPID key generation command and added Web Push setup instructions to the README.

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
