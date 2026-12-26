#!/bin/sh
# Assemble the GitHub Pages artifact: the site, the screenshots and overview video it shows and the demo.
# Used by .github/workflows/pages.yml and for a local preview:
#   sh scripts/build-pages.sh /tmp/pages && python3 -m http.server -d /tmp/pages 8099
set -eu
out=${1:-_site}
rm -rf "$out"
mkdir -p "$out/docs" "$out/demo"
cp -R site/. "$out/"
cp docs/*.png docs/*.mp4 "$out/docs/"
cp demo/index.html "$out/demo/index.html"
cp openapi.yaml "$out/openapi.yaml"   # linked from /api.html, and what an agent looks for
echo "built $out ($(find "$out" -type f | wc -l) files, $(du -sh "$out" | cut -f1))"
