# Security policy

## Reporting a vulnerability

Please do not open a public GitHub issue for a security vulnerability.

If the repository is hosted on GitHub with Private Vulnerability Reporting enabled, report the issue through the repository's **Security -> Advisories -> Report a vulnerability** form. Otherwise, contact the maintainer privately before disclosing details.

Include steps to reproduce, the affected route or component, the commit or image version, and any relevant error output. Do not send real user notes, session cookies, passwords, or personal API tokens.

## Security and privacy model

Pinlea is a self-hosted application where each note belongs to a single owner and accounts on the same instance are isolated from each other.

- **Trusted server operator:** Pinlea does not provide end-to-end encryption. The server operator controls the PostgreSQL database, media volume, and backups, and can inspect stored data outside the application.
- **Transport security:** Deploy behind HTTPS in production with `PINLEA_COOKIE_SECURE=true` and an explicit `PINLEA_BASE_URL`. Session cookies are `HttpOnly` and `SameSite=Strict`.
- **Browser storage:** Offline copies and pending edits are stored in account-scoped IndexedDB in the browser. Signing out clears local account data and offline shell caches, but an unlocked browser session remains readable by anyone with access to that device.
- **Outbound requests:** Link previews are disabled by default and require explicit per-account opt-in. When enabled, outbound preview fetches block private/loopback/link-local addresses and pin validated DNS results. Web Push is optional and sends generic payloads without note contents.
- **Supported versions:** Security fixes target the `main` branch during pre-release development and the latest release once v1.0 is tagged.
