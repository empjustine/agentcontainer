#!/bin/sh
# managed-ingest-daemon.sh — the shell entry for the managed ingest route.
#
# WHY a shell entry and not a shell service (docs/d181): the route needs HTTP
# framing and an append-only write, which the pinned node already owns; the
# shell layer only execs that entry so the daemon starts the repo's way. The
# daemon body lives in the .mjs beside this file, including the self-send that
# folds the managed log through managed-warehouse-fold.sh when the env carries
# a MotherDuck token (docs/d217).
set -eu
unit=$(CDPATH='' cd "$(dirname "$0")" && pwd)
repo=$(dirname "$unit")
exec "$repo/node-run.sh" "$unit/managed-ingest-daemon.mjs" "$@"
