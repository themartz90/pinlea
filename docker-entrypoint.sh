#!/bin/sh
set -eu
node packages/db/dist/migrate-cli.js
if [ "$#" -eq 0 ]; then
  set -- node apps/server/dist/index.js
fi
exec "$@"
