#!/bin/sh
# CI 先检查 Node 版本，再按锁文件安装依赖并运行仓库完整检查。
set -eu
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || major >= 25 || (major === 22 && minor < 13)) { console.error("CI requires Node >=22.13 <25"); process.exit(1); }'
corepack pnpm install --frozen-lockfile
corepack pnpm check
