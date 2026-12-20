<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.png">
    <img src="docs/assets/banner-light.png" alt="Pinlea" width="440">
  </picture>
</p>

<p align="center">
  A self-hosted notes app inspired by Google Keep. Capture quick thoughts, checklists, drawings, voice memos, and web clips on your own server, with offline editing and no cloud lock-in.
</p>

---

## What is Pinlea?

I wanted Google Keep's fast capture and familiar note board, without handing my notes over to Google or a hosted sync service. Pinlea runs in Docker on your own server with PostgreSQL and local media storage.

Notes save locally in your browser as you type and sync across devices when you are online. If you edit the same note in two places while offline, Pinlea keeps both versions so you can compare them instead of silently overwriting one.

Each account on a Pinlea server has its own private notes, labels, media, and reminders. It is built for personal and household self-hosting, not team collaboration or shared live editing.

## Screenshots

All notes shown below are synthetic examples.

| Dark theme (masonry board) | Light theme (masonry board) |
| --- | --- |
| ![Pinlea masonry board in dark theme](docs/assets/board-dark.png) | ![Pinlea masonry board in light theme](docs/assets/board-light.png) |

| Note editor with link preview and floating Open link pill | Aligned equal-height grid |
| --- | --- |
| ![Pinlea note editor in dark theme](docs/assets/editor-dark.png) | ![Pinlea aligned grid view in dark theme](docs/assets/grid-dark.png) |

<p align="center">
  <img src="docs/assets/mobile-dark.png" width="270" alt="Pinlea on a phone in dark theme">
  &nbsp;&nbsp;
  <img src="docs/assets/mobile-light.png" width="270" alt="Pinlea on a phone in light theme">
</p>
<p align="center">
  <sub>Pinlea on a phone in dark and light themes</sub>
</p>

## Features

- **Quick capture and rich editing.** Autosaving rich text and Markdown source mode, headings (H1-H3), bold/italic/underline/strikethrough, bullet and numbered lists, quotes, code blocks, and simple tables. Links autolink on paste and open with `Ctrl+Click` (`Cmd+Click`) or a floating **Open link** pill.
- **Checklists.** Check off items directly on the board, indent subtasks with `Tab` / `Shift+Tab`, group completed items at the bottom, and convert notes between text and checklists in either direction.
- **Three board layouts.** Switch between Keep-style masonry, an aligned grid of equal-height cards, and a single-column list, with comfortable or compact density and drag-and-drop manual ordering.
- **Colors and original backgrounds.** 25 WCAG-checked colors (including Forest Mint to match the logo) across light, dark, and system themes, plus 13 offline vector backgrounds (botanical leaves, cooking, groceries, travel, music, reading, celebration, waves, corner rings, aurora glow, dots, grid, and diagonal lines).
- **Offline-first sync.** Account-scoped IndexedDB caching keeps your board usable offline, tracks pending edits, checks revisions on save, and preserves conflicting drafts for side-by-side recovery.
- **Images, drawings, and audio.** Paste or drag-and-drop images, sketch editable vector drawings (including annotating over an image), record voice memos, and optionally enable the local worker profile for offline Tesseract OCR and Whisper speech transcription.
- **Opt-in link previews.** Disabled by default. Turn it on in Settings to let your server fetch titles and cached thumbnails for notes containing web URLs, with private-network/SSRF blocking and DNS pinning.
- **Reminders and notifications.** Set one-time or repeating reminders with quick presets and timezone support. Reminders show in the in-app inbox, as foreground browser notifications, or via optional Web Push.
- **Import, export, and revision history.** Browse and restore note revisions, import Google Takeout or portable Pinlea ZIP archives, and export your data as JSON, Markdown, plain text, or HTML with media.
- **Browser clipper and public API.** Every durable action goes through a documented OpenAPI 3.1 API at `/api/docs` with scoped personal access tokens. A Manifest V3 browser clipper lives in `apps/clipper`.

## Installation

Pinlea runs with Docker Compose using the prebuilt multi-architecture image (`linux/amd64` and `linux/arm64`) published to GitHub Container Registry.

```bash
mkdir pinlea && cd pinlea
curl -L -o compose.yaml https://raw.githubusercontent.com/themartz90/pinlea/main/compose.yaml
curl -L -o .env https://raw.githubusercontent.com/themartz90/pinlea/main/.env.example
```

Edit `.env` before starting:

1. Set `POSTGRES_PASSWORD` and `PINLEA_TOKEN_SECRET` to strong random values (for example with `openssl rand -hex 32`).
2. Set `PINLEA_BASE_URL` to the exact URL you will open in your browser.
3. For local HTTP testing on `localhost`, set `PINLEA_COOKIE_SECURE=false`. For Internet-facing deployments, put Pinlea behind HTTPS (see [docs/proxy.conf.example](docs/proxy.conf.example)), set `PINLEA_TRUST_PROXY=true`, and leave `PINLEA_COOKIE_SECURE=true`.

Start PostgreSQL and Pinlea:

```bash
docker compose up -d
```

Open your configured URL (default `http://localhost:8080`) and create the first owner account. Public registration closes automatically afterward. You can add isolated accounts for family or friends using the CLI (see [docs/development.md](docs/development.md#local-account-administration)).

### Optional background push reminders

In-app and open-tab reminders work out of the box. For background Web Push notifications on Android, iOS (installed to the home screen), and desktop when Pinlea is closed, generate a VAPID key pair, add `PINLEA_VAPID_PUBLIC_KEY`, `PINLEA_VAPID_PRIVATE_KEY`, and `PINLEA_VAPID_SUBJECT` to `.env`, and recreate the app container:

```bash
docker compose exec -w /app/apps/server app node --input-type=module -e "import { generateVAPIDKeys } from 'web-push'; console.log(JSON.stringify(generateVAPIDKeys()))"
docker compose up -d app
```

### Optional local OCR and speech transcription

To extract text from images (Tesseract) and transcribe voice recordings (Whisper) locally on your server with no cloud AI dependency, start the optional `processing` profile:

```bash
docker compose --profile processing up -d
```

### Updating

```bash
docker compose pull
docker compose up -d
```

Database migrations run automatically when the app container starts.

### Building from source

If you cloned the repository and want to build the Docker image locally instead of pulling from GHCR:

```bash
docker compose -f compose.yaml -f compose.build.yaml up --build -d
```

## Good to know

- **Privacy model:** Pinlea does not use end-to-end encryption. It is a trusted-server self-hosted app, meaning whoever operates the server has access to the PostgreSQL database, media volume, and backups.
- **Link previews are off by default:** Pinlea never contacts external websites from your server until you turn link previews on in **Settings**. Turning them off clears the server preview cache.
- **PWA and Web Push quirks:** iOS only supports Web Push for apps installed to the home screen (iOS 16.4+). Brave blocks Web Push unless you enable "Use Google services for push messaging" in privacy settings, and Edge hides permission prompts behind the quiet bell icon in the address bar.
- **Reverse proxy upload size:** If you run Nginx in front of Pinlea, raise `client_max_body_size` to `390m` (included in [docs/proxy.conf.example](docs/proxy.conf.example)) so 50 MiB audio recordings and 384 MiB Takeout/backup ZIP imports are not rejected.
- **Keyboard shortcuts:** Press `?` anywhere on the board to see shortcuts (`/`, `c`, `l`, `Alt+Up/Down`, `Tab`/`Shift+Tab`, `Ctrl+Click` on links, and `Esc`).

## Documentation

| Document | Purpose |
| --- | --- |
| [API design](docs/api.md) | Public `/api/v1` contract, token scopes, and clipper setup. |
| [Development](docs/development.md) | Local dev board (`pnpm dev:local`), account CLI, and test suites. |
| [Operations](docs/operations.md) | Backups, clean restores, reminders, and link-preview limits. |
| [Contributing](CONTRIBUTING.md) | How to run checks and contribute within project boundaries. |
| [Security policy](SECURITY.md) | Vulnerability reporting and trusted-server security model. |
| [Changelog](CHANGELOG.md) | Release notes and change history. |
| [Third-party notices](THIRD_PARTY_NOTICES.md) | Licenses for dependencies, icons, fonts, and container FFmpeg. |

## Support Pinlea

Pinlea is free and open source, and always will be. If you find it useful and want to support its development, you can buy me a coffee.

[![Buy me a coffee](https://img.shields.io/badge/Buy_me_a_coffee-FFDD00?logo=buy-me-a-coffee&logoColor=000000)](https://www.buymeacoffee.com/themartz90)

## Credits

Interface icons come from [Tabler Icons](https://tabler.io/icons) (MIT License). The interface uses [DM Sans](https://fonts.google.com/specimen/DM+Sans), bundled locally under the SIL Open Font License 1.1. The Pinlea Pinned Note Leaf logo and card background illustrations are original assets created for this project.

## License

Licensed under [MIT](LICENSE). Third-party libraries, icons, fonts, and container binaries keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Pinlea is an independent project and is not affiliated with Google.
