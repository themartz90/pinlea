# Development

## Application workspace

CP02 establishes the application workspace. Use Node.js 24.6.0 or later within Node 24 and pnpm 11.22.0. Dependencies are pinned in `pnpm-lock.yaml`; TypeScript stays at 5.9.3 because the selected OpenAPI and ESLint tooling does not support TypeScript 7 yet.

```sh
pnpm install
pnpm generate:api
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

The browser suite needs Chromium once:

```sh
pnpm --filter @openkeep/web exec playwright install chromium
pnpm --filter @openkeep/web test:browser
pnpm --filter @openkeep/web test:browser:offline
pnpm --filter @openkeep/web test:browser:clipper
```

The opt-in real Web Push check uses a persistent Chromium profile and the browser vendor's push service:

```sh
pnpm --filter @openkeep/web test:browser:push
```

The tests use synthetic accounts and temporary embedded PostgreSQL binaries. They do not need Docker, a system database, or a hosted service.

The optional real engine check downloads the pinned OCR language data, Whisper model, and public sample speech on first run:

```sh
pnpm --filter @openkeep/worker test:engines
```

It covers English/Czech OCR, a rotated image, clean/noisy English speech, and a synthetic Czech speech sample. Fixtures and model caches stay under the ignored `apps/worker/data` directory. See the operations guide for measured accuracy limits.

## R3 performance fixture

The fixture creates 10,000 synthetic notes, including checklists, Czech text, labels, reminders and shared image/audio files. It uses a temporary database and media directory. Build the web client before starting it:

```sh
pnpm build
pnpm --filter @openkeep/web exec tsx tests/performance-server.ts
```

In another terminal, run:

```sh
pnpm --filter @openkeep/web exec tsx tests/r3-performance.ts
```

The benchmark uses two isolated Chromium profiles, 25 samples by default, and both the native transport and a proxy that adds 50 ms per request and 50 ms per response chunk, including SSE. It records warm navigation, input-to-frame time, draft transaction completion, local search, search HTTP latency and second-client visibility. Service workers are disabled for this measurement; update behavior is checked separately in R5. Cold first downloads are reported separately from the warm-board target.

Set `OPENKEEP_PERFORMANCE_URL` for an isolated remote fixture, `OPENKEEP_PERFORMANCE_TRANSPORT` to describe its connection and `OPENKEEP_PERFORMANCE_OUTPUT` to choose the JSON result path. The default result is `apps/web/data/r3-performance.json`. The seed helper refuses an existing account and requires `OPENKEEP_PERFORMANCE_DISPOSABLE=1`, a database URL, media root and synthetic audio path. It is a test helper, not an operator import tool.

## Local development

### Open the development board

From the repository root, run:

```sh
pnpm dev:local
```

Open [the board](http://127.0.0.1:4317). Edits to the web client appear as you work. The launcher starts Vite, the application API (4318), and a local PostgreSQL database (4319). All three listen on loopback. The database and uploaded files survive a restart. On Windows they live under `%LOCALAPPDATA%\OpenKeep\dev-board`.

On the first visit, create your account in the browser. If you'd prefer to try a populated board, run this in a second terminal **before** creating an account:

```sh
node scripts/seed-local-board.mjs
```

The sample has ten notes, four labels, a photo, Markdown and checklists. Sign in with the credentials from `demo-login.json` in the local data folder. Running the seed again leaves your edits in place. It skips account creation on an instance that already has an owner.

Use Ctrl+C in the launch terminal, or run `pnpm dev:local:stop` from a second terminal, to stop the preview. Run `pnpm dev:local` again when you want to pick up where you left off. Restart the launcher after changing server code.

### Other development servers

For a disposable Windows-friendly server, start the test-backed server in one terminal:

```sh
pnpm --filter @openkeep/web exec tsx tests/server.ts
```

Start Vite in another:

```sh
pnpm --filter @openkeep/web dev
```

Open `http://127.0.0.1:5173`. The test-backed server removes its synthetic database when stopped. Do not use it for real notes.

For persistent development, set `DATABASE_URL` to a local PostgreSQL 18 database, run `pnpm --filter @openkeep/db migrate`, then run `pnpm dev`. Vite listens on port 5173 and proxies `/api` to Fastify on port 3000. The interactive API reference is at `http://127.0.0.1:3000/api/docs`. It requires an existing session cookie or a valid bearer token, including for `/api/docs/json`. Log in through the app on that same origin before opening it in a browser.

`pnpm generate:api` regenerates and validates `apps/server/openapi/openapi.json`, then regenerates the TypeScript client in `packages/contracts/src/generated/api.ts`. CI fails when the generated files drift from the route schemas.

## Local account administration

With `DATABASE_URL` set, use these commands from the repository root:

```sh
pnpm --filter @openkeep/server create-user
pnpm --filter @openkeep/server reset-password
```

The first command adds an isolated account while public registration remains closed. Password reset also revokes that account's sessions and personal tokens.

## Compose verification on Linux

Docker is not available on the current Windows development machine. Verify image and Compose changes on Linux in a separate project, port and volumes, using synthetic data. Record the source fingerprint and actual results with the repair or checkpoint.

```sh
cp .env.example .env
```

Set `POSTGRES_PASSWORD` and `PINLEA_TOKEN_SECRET` to independent random hex values, for example with `openssl rand -hex 32`. Use only URL-safe hex passwords because Compose inserts the database password into `DATABASE_URL`.

For an HTTP-only API/container test on a trusted local network, set:

```dotenv
PINLEA_BASE_URL=http://SERVER_IP:8080
PINLEA_COOKIE_SECURE=false
```

Service workers, installation and other browser capabilities require a secure origin: use HTTPS, or localhost on the browser's own machine. A remote HTTP IP address is not a PWA acceptance environment. Do not use insecure cookies for an Internet-facing installation. For HTTPS, set the real public URL, leave `PINLEA_COOKIE_SECURE=true`, and configure the proxy using `docs/proxy.conf.example` as a starting point. Set `PINLEA_TRUST_PROXY=true` only for a trusted proxy.

```sh
docker compose up --build -d
docker compose ps
curl --fail http://127.0.0.1:8080/ready
```

Open the configured URL and create the first owner. Restart with `docker compose restart app db`, then log in again and confirm the account still exists. The database has no published host port. Database and media files use named volumes.

Check the non-root user with `docker compose exec app id -u`; it should print `1000`. To race two migration commands without publishing another app port, run these in separate terminals while the database is up:

```sh
docker compose run --entrypoint node --rm --no-deps app packages/db/dist/migrate-cli.js
docker compose run --entrypoint node --rm --no-deps app packages/db/dist/migrate-cli.js
```

Both commands should complete without duplicate-schema errors.

## CP01 experiment commands

The experiments have separate dependencies and commands. From the repository root:

```sh
pnpm --dir experiments/editor install --frozen-lockfile
pnpm --dir experiments/editor test
pnpm --dir experiments/editor typecheck
pnpm --dir experiments/editor build
pnpm --dir experiments/editor test:browser
pnpm --dir experiments/sync install --frozen-lockfile
pnpm --dir experiments/sync test
pnpm --dir experiments/sync typecheck
```

The PostgreSQL fixtures allocate unique directories and ports. Their shared stop operation drains registered app work, closes the pool, stops PostgreSQL and retries temporary-directory removal. The tests do not install a database service. Allow shutdown to finish before terminating a runner.

## Scope and later checks

Physical Android/iOS installation, real vendor Web Push delivery and multi-architecture container runtime checks need their own real-host verification beyond automated CI builds.
