#!/bin/sh
# Runs when the container starts.
#
# The data volume is mounted owned by root, but the server should not run as
# root: if anything in it were ever exploited, root could do far more damage.
# So, as root, hand the data folder to the unprivileged "node" user that the
# Node.js image provides, then start the server as that user. `exec` replaces
# this script with the server, so shutdown signals reach the server directly
# and it can save open documents before stopping.
set -e
mkdir -p "$DATA_DIR"
chown node:node "$DATA_DIR"
exec setpriv --reuid=node --regid=node --init-groups node /app/server/src/index.ts
