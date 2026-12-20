FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS base
RUN corepack enable && corepack prepare pnpm@11.22.0 --activate
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json eslint.config.js ./
COPY apps/clipper/package.json apps/clipper/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/content/package.json packages/content/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/processing/package.json packages/processing/package.json
COPY packages/reminders/package.json packages/reminders/package.json
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm build

FROM base AS production-dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/clipper/package.json apps/clipper/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/content/package.json packages/content/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/processing/package.json packages/processing/package.json
COPY packages/reminders/package.json packages/reminders/package.json
RUN pnpm install --prod --frozen-lockfile

FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS runtime
ENV NODE_ENV=production
ENV PINLEA_FFMPEG_PATH=/usr/bin/ffmpeg
ENV PINLEA_FFPROBE_PATH=/usr/bin/ffprobe
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
COPY --from=production-dependencies /app/node_modules node_modules
COPY --from=production-dependencies /app/apps/server/node_modules apps/server/node_modules
COPY --from=production-dependencies /app/apps/worker/node_modules apps/worker/node_modules
COPY --from=production-dependencies /app/packages/db/node_modules packages/db/node_modules
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=build /app/apps/worker/dist apps/worker/dist
COPY --from=build /app/packages/db/dist packages/db/dist
COPY LICENSE THIRD_PARTY_NOTICES.md package.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/processing/package.json packages/processing/package.json
COPY docker-entrypoint.sh /usr/local/bin/pinlea-entrypoint
RUN find /app/node_modules/.pnpm -type f \( -name ffmpeg -o -name ffprobe \) -delete && chmod 555 /usr/local/bin/pinlea-entrypoint && mkdir -p /app/media /app/models && chown -R node:node /app/media /app/models
USER node
EXPOSE 3000
ENTRYPOINT ["pinlea-entrypoint"]
