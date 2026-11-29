#!/usr/bin/env bash
# Build the release assets for one tag: the source archive, the image digests and a SHA256SUMS over both.
#
#   scripts/release-checksums.sh v0.24.1 [outdir]
#
# Attach them afterwards with:
#   gh release upload vX.Y.Z <outdir>/* --clobber
#
# The release workflow (.github/workflows/release.yml) runs this on a tag, signs SHA256SUMS and publishes the
# release; run it by hand only to reproduce assets for a tag. The image digests come from the registry, and the
# tag's image job runs at the same time, so the fetch below waits for it.
# A multi-arch image is an index: its digest is not the digest of either platform, so both are recorded.
set -euo pipefail

tag=${1:?usage: release-checksums.sh vX.Y.Z [outdir]}
out=${2:-dist/release}
ver=${tag#v}
image=ghcr.io/sourish4c/container-manager
registry=https://ghcr.io/v2/sourish4c/container-manager

cd "$(git rev-parse --show-toplevel)"
git rev-parse -q --verify "refs/tags/$tag" >/dev/null || { echo "no such tag: $tag" >&2; exit 1; }
echo "tag $tag -> $(git rev-list -n1 "$tag")"

mkdir -p "$out"
src="$out/container-manager-$ver-source.tar.gz"
git archive --format=tar.gz --prefix="container-manager-$ver/" -o "$src" "$tag"

accept='application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json'
headers=$(mktemp)
body=$(mktemp)
auth=$(mktemp)
trap 'rm -f "$headers" "$body" "$auth"' EXIT
# Downloaded to a file and parsed from it: a downloaded document piped straight into an interpreter is what
# Scorecard's Pinned-Dependencies check flags as "downloadThenRun", and it is the same reason this repository
# never documents `curl | bash`.
curl -fsS -o "$auth" "https://ghcr.io/token?scope=repository:sourish4c/container-manager:pull&service=ghcr.io"
token=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$auth")
# The tag's image job may still be running: wait for the manifest instead of failing the release.
for attempt in $(seq 1 40); do
  if curl -fsS -D "$headers" -o "$body" -H "Authorization: Bearer $token" -H "Accept: $accept" "$registry/manifests/$ver"; then
    break
  fi
  [ "$attempt" = 40 ] && { echo "$image:$ver is not in the registry after 10 minutes" >&2; exit 1; }
  echo "waiting for $image:$ver ($attempt/40)" >&2
  sleep 15
done

index_digest=$(tr -d '\r' < "$headers" | awk 'tolower($1)=="docker-content-digest:" {print $2}')
[ -n "$index_digest" ] || { echo "the registry returned no digest for $image:$ver" >&2; exit 1; }

digests="$out/container-manager-$ver-image-digests.txt"
{
  echo "# $image:$ver"
  echo "#"
  echo "# The 'index' line is what a multi-arch pull resolves to; compare it with"
  echo "#   docker buildx imagetools inspect $image:$ver"
  echo "# The platform lines let a single-architecture pull be checked as well."
  echo
  echo "index             $index_digest"
  python3 - "$body" <<'PY'
import json, sys
with open(sys.argv[1]) as fh:
    index = json.load(fh)
for manifest in index.get("manifests", []):
    platform = manifest.get("platform") or {}
    if platform.get("os") in (None, "", "unknown") or not platform.get("architecture"):
        continue          # buildkit's attestation manifests have no platform, or "unknown/unknown"
    variant = f' (variant {platform["variant"]})' if platform.get("variant") else ""
    print(f'{platform["os"]}/{platform["architecture"]}  {manifest["digest"]}{variant}')
PY
} > "$digests"

( cd "$out" && sha256sum ./*-source.tar.gz ./*-image-digests.txt > SHA256SUMS )

echo
echo "wrote in $out:"
( cd "$out" && ls -1 | sed 's/^/  /' )
echo
cat "$digests"
echo
cat "$out/SHA256SUMS"
