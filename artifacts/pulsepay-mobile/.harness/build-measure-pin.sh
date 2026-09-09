#!/usr/bin/env bash
# Build the Playwright measurement snippet with the rendered page inlined as a gzip+base64 payload.
#
# See the docblock in measure-pin.head.mjs for why the page has to be inlined rather than fetched:
# the snippet runner has no filesystem and the browser cannot reach the sandbox's network namespace.
#
# Usage, from artifacts/pulsepay-mobile:
#   ../pulsepay-web/node_modules/.bin/vite build --config .harness/vite.config.ts
#   HARNESS_SCENE=pin-compare HARNESS_WIDTH=800 node .harness/dist/ssr.mjs
#   bash .harness/build-measure-pin.sh
# then run .harness/dist/measure-pin.mjs through the Playwright snippet runner's `filename` option.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
render="$here/dist/render.html"
out="$here/dist/measure-pin.mjs"

[ -f "$render" ] || { echo "no $render — run the ssr step first" >&2; exit 1; }

payload="$(node -e "
const {gzipSync} = require('node:zlib');
const {readFileSync} = require('node:fs');
process.stdout.write(gzipSync(readFileSync(process.argv[1]), {level: 9}).toString('base64'));
" "$render")"

# The payload is a base64 alphabet only, so a plain single-quoted JS literal is safe.
python3 - "$here/measure-pin.head.mjs" "$out" "$payload" <<'PY'
import sys
head, out, payload = sys.argv[1], sys.argv[2], sys.argv[3]
src = open(head).read().replace('PAYLOAD_GOES_HERE', "'" + payload + "'")
open(out, 'w').write(src)
print(f'wrote {out} — {len(src)} bytes ({len(payload)} of payload)')
PY
