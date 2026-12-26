#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/leanrelay-install.XXXXXXXX")
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home" "$work/project" "$work/app" "$work/cache"
npm pack --pack-destination "$work" --silent >/dev/null
tarball=$(find "$work" -maxdepth 1 -name '*.tgz')
cd "$work/project"
run_private() {
  env -i PATH="$PATH" HOME="$work/home" npm_config_cache="$work/cache" "$@"
}
run_private npm install --offline --prefix "$work/app" --no-audit --no-fund --ignore-scripts "$tarball"
cli="$work/app/node_modules/.bin/leanrelay"
run_private "$cli" init
run_private "$cli" doctor --json
run_private "$cli" setup --agents claude,codex --dry-run
run_private "$cli" setup --agents claude,codex --apply
run_private "$cli" uninstall --apply
test ! -e .mcp.json
test ! -e .codex/config.toml
run_private npm uninstall --offline --prefix "$work/app" --no-audit --no-fund leanrelay
test ! -e "$cli"
