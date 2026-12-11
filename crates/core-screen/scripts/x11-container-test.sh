#!/usr/bin/env bash
# Proves the X11 backend against a real X server: builds the X11 tests and
# cogpit-core as static musl binaries (the shipped Linux core is one), then
# runs them in a small Alpine container with Xvfb. Rerunnable; removes its
# container, keeps the image (cogpit-screen-test/x11) for the next run.
#
#   crates/core-screen/scripts/x11-container-test.sh [OUT_DIR]
#
# OUT_DIR (default: a temporary directory) receives the status, screenshots
# and headers cogpit-core returned. CARGO overrides the cargo command.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
out=${1:-$(mktemp -d)}
mkdir -p "$out"
cargo=${CARGO:-cargo}
target=x86_64-unknown-linux-musl
image=cogpit-screen-test/x11

docker build -q -t "$image" -f "$here/x11.Dockerfile" "$here" >/dev/null

cd "$repo"
$cargo build --release --target "$target" -p cogpit-core
# The integration tests (tests/x11.rs) and the X11 tests inside the library.
binaries=$($cargo test --release --target "$target" -p core-screen --lib --test x11 --no-run --message-format=json \
  | python3 -c 'import json, sys
for line in sys.stdin:
    message = json.loads(line)
    if message.get("executable") and message.get("target", {}).get("name") in ("x11", "core_screen"):
        print(message["target"]["name"], message["executable"], sep="\t")')
tests=$(awk -F '\t' '$1 == "x11" {print $2}' <<<"$binaries")
library=$(awk -F '\t' '$1 == "core_screen" {print $2}' <<<"$binaries")
file "$tests" "$library" "target/$target/release/cogpit-core" | grep -c 'static' | grep -qx 3 \
  || { echo "the test binaries and cogpit-core must be static" >&2; exit 1; }

docker run --rm --name scr-core-x11 \
  -v "$tests:/work/x11-tests:ro" \
  -v "$library:/work/library-tests:ro" \
  -v "$repo/target/$target/release/cogpit-core:/work/cogpit-core:ro" \
  -v "$here/x11-in-container.sh:/work/run.sh:ro" \
  -v "$out:/out" \
  "$image" sh /work/run.sh
echo "Evidence in $out"
