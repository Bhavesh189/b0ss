#!/bin/sh
# fetch-tool.sh — download one official release binary and verify it.
#
# Usage: fetch-tool.sh <repo> <version> <archive> <checksums-file> [dest-dir]
#   repo           e.g. projectdiscovery/httpx
#   version        e.g. 1.12.0  (no leading "v")
#   archive        e.g. httpx_1.12.0_linux_amd64.zip
#   checksums-file e.g. httpx_1.12.0_checksums.txt
#   dest-dir       default /usr/local/bin
#
# The archive is NEVER used without verification: the release's own
# checksums file is downloaded from the same official GitHub release and
# `sha256sum -c` must pass, or the build fails here. No tool is installed
# from an unverified download.
set -eu

REPO="$1"
VERSION="$2"
ARCHIVE="$3"
SUMS="$4"
DEST="${5:-/usr/local/bin}"

BASE="https://github.com/${REPO}/releases/download/v${VERSION}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

cd "$TMP"
echo "== ${REPO} v${VERSION}: ${ARCHIVE}"
wget -q "${BASE}/${SUMS}"
wget -q "${BASE}/${ARCHIVE}"
grep -F "  ${ARCHIVE}" "${SUMS}" | sha256sum -c -
case "$ARCHIVE" in
  *.zip) unzip -q -o "$ARCHIVE" ;;
  *.tar.gz) tar -xzf "$ARCHIVE" ;;
  *) echo "unknown archive type: $ARCHIVE" >&2; exit 1 ;;
esac
# The archive holds one binary (plus licence/readme): install the binary
# whose name matches the tool (first path segment of the repo).
TOOL="$(basename "$REPO")"
BIN="$(find . -maxdepth 2 -type f -name "$TOOL" -print -quit)"
if [ -z "$BIN" ]; then
  echo "binary $TOOL not found in $ARCHIVE" >&2
  exit 1
fi
install -m 0755 "$BIN" "${DEST}/${TOOL}"
echo "installed ${DEST}/${TOOL}"
