#!/bin/bash
# Builds dist/webhid-for-search-<version>.zip: the universal, ad-hoc signed host and the extension folder.
# Publishes nothing. Run it from the repository root or anywhere else: scripts/release.sh 0.1.0
set -euo pipefail

version="${1:?usage: scripts/release.sh <version>}"
[[ "$version" =~ ^[0-9]+(\.[0-9]+){0,3}$ ]] || { echo "version must be dotted numbers (Chrome manifest rule), got: $version" >&2; exit 1; }

root="$(cd "$(dirname "$0")/.." && pwd)"
dist="$root/dist"
stage="$dist/stage"
zip="$dist/webhid-for-search-$version.zip"

swift build -c release --arch arm64 --arch x86_64 --package-path "$root/host"
built="$(swift build -c release --arch arm64 --arch x86_64 --package-path "$root/host" --show-bin-path)/webhid-for-search-host"

rm -rf "$stage" "$zip"
mkdir -p "$stage"
cp "$built" "$stage/webhid-for-search-host"
cp -R "$root/extension" "$stage/extension"
sed -i '' -E "s/(\"version\": *\")[^\"]*(\")/\1$version\2/" "$stage/extension/manifest.json"
grep -q "\"version\": \"$version\"" "$stage/extension/manifest.json" || { echo "could not stamp $version into manifest.json" >&2; exit 1; }

codesign --force --sign - --timestamp=none "$stage/webhid-for-search-host"
archs="$(lipo -archs "$stage/webhid-for-search-host")"
[[ "$archs" == *arm64* && "$archs" == *x86_64* ]] || { echo "host is not universal: $archs" >&2; exit 1; }

(cd "$stage" && zip -qr -X "$zip" webhid-for-search-host extension)
rm -rf "$stage"

echo "$zip"
shasum -a 256 "$zip"
