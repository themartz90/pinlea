# Contributing to Pinlea

Thanks for taking an interest in Pinlea. Before opening a large pull request, check the [product scope](docs/product.md) and [architecture decisions](docs/architecture.md) so your work lines up with the project's boundaries.

## Scope boundaries

A few product choices are deliberate and fixed for v1:

- **Single-owner notes only.** Pinlea supports multiple isolated accounts on one server, not shared notes, invitations, live co-editing, or collaborator UI.
- **Local-first and self-hosted.** Core features must not depend on Google services, hosted sync, paid editor packages, analytics, or cloud AI.
- **One supported API.** Every durable user-facing action goes through `/api/v1` with TypeBox schemas and generated OpenAPI artifacts.
- **MIT license and original assets.** Keep new dependencies compatible with MIT and avoid copying Google's branding or artwork.

## Local setup

Use Node.js 24.6+ (within Node 24) and pnpm 11.22.0.

```sh
pnpm install
pnpm dev:local
```

Open `http://127.0.0.1:4317` for the persistent local board, or run `node scripts/seed-local-board.mjs` in a second terminal before creating an account to load sample notes. Stop it with `pnpm dev:local:stop`. See [docs/development.md](docs/development.md) for all development and Playwright commands.

## Checks to run before opening a PR

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

If you change any route or request/response schema under `packages/contracts` or `apps/server`, regenerate the OpenAPI document and TypeScript client and commit the updated output:

```sh
pnpm generate:api
```

For UI, offline, or sync changes, run the relevant Playwright browser tests under `apps/web`:

```sh
pnpm --filter @openkeep/web test:browser
pnpm --filter @openkeep/web test:browser:offline
pnpm --filter @openkeep/web test:browser:clipper
```

## Hygiene

Never commit personal notes, Google Takeout exports containing private data, real backups, `.env` files, tokens, or credentials. Use synthetic fixtures for all tests.
