#!/usr/bin/env bash
# Builds Bloodshot's project renderer from source and keeps only the program.
# Released Bloodshot command-line builds can edit projects but not render them:
# they start this program, which they do not include.
set -euo pipefail

version="${1:-v0.1.1}"
destination="${XDG_DATA_HOME:-$HOME/.local/share}/pi-ui-tour"
checkout="$(mktemp -d "${TMPDIR:-/tmp}/bloodshot-build.XXXXXX")"
trap 'rm -rf "$checkout"' EXIT

git clone --quiet --depth 1 --branch "$version" \
  https://github.com/anomalyco/bloodshot "$checkout"

"$checkout/scripts/install-toolchain.sh"

if [[ "$(uname -s)" == Darwin ]]; then
  # The build needs C23 #embed, which older Homebrew clang versions lack.
  export PATH="/usr/bin:$PATH"
fi

"$checkout/scripts/bloodshot" warmup

mkdir -p "$destination"
install -m 755 "$checkout/target/project_render" "$destination/project_render"
echo "Installed $destination/project_render"
