#!/usr/bin/env bash
set -euo pipefail
exec python3 "$(dirname "$0")/portable-backup.py" restore "$@"
