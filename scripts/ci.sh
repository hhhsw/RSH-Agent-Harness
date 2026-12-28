#!/bin/sh
# Dedicated CI agent with Node 22.13+ (before 25) and Corepack.
set -eu
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || major >= 25 || (major === 22 && minor < 13)) { console.error("CI requires Node >=22.13 <25"); process.exit(1); }'
corepack pnpm install --frozen-lockfile
corepack pnpm check
