#!/usr/bin/env bash
# Build the macOS release DMG straight from a built .app.
#
# tauri-cli's bundler (--bundles dmg) creates the image with a vendored
# create-dmg, which attaches the writable image at /Volumes/dmg.XXXX and then
# has to detach it. On CI runners Spotlight (mds) keeps that volume busy and
# `hdiutil detach` fails with "Resource busy" after 3 attempts (EBUSY).
# This goes from folder to compressed image in one `hdiutil create`, so there
# is no long-lived mount to eject.
#
#   bash scripts/make-dmg.sh --app path/to/Novion.app --out path/to/Novion.dmg
#
# The volume keeps the layout the in-app updater expects (src-tauri/src/update.rs
# mounts the DMG and looks for *.app at the root) plus the /Applications link
# create-dmg used to add.
set -euo pipefail

app=""
out=""
volname="Novion"

usage() { echo "usage: $0 --app <X.app> --out <out.dmg> [--volname <name>]" >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --app)     [ $# -ge 2 ] || usage; app="$2";     shift 2 ;;
    --out)     [ $# -ge 2 ] || usage; out="$2";     shift 2 ;;
    --volname) [ $# -ge 2 ] || usage; volname="$2"; shift 2 ;;
    *) usage ;;
  esac
done

[ -n "$out" ] || usage
[ -d "$app" ] || { echo "error: --app '$app' is not a directory" >&2; exit 1; }
case "$app" in *.app) ;; *) echo "error: --app must be a .app bundle" >&2; exit 1 ;; esac

stage="$(mktemp -d "${TMPDIR:-/tmp}/novion-dmg.XXXXXX")"
trap 'rm -rf "$stage"' EXIT

# ditto (not cp -R) so the code signature and extended attributes survive.
ditto "$app" "$stage/$(basename "$app")"
ln -s /Applications "$stage/Applications"

mkdir -p "$(dirname "$out")"

# Nothing is left mounted afterwards; the loop only covers the rare EBUSY that
# hdiutil's own internal step can still hit.
for attempt in 1 2 3; do
  if hdiutil create -volname "$volname" -srcfolder "$stage" \
      -fs HFS+ -fsargs "-c c=64,a=16,e=16" -format UDZO -ov "$out"; then
    break
  fi
  [ "$attempt" -lt 3 ] || { echo "error: hdiutil create failed 3 times" >&2; exit 1; }
  echo "retrying hdiutil create (attempt $((attempt + 1))/3)..." >&2
  sleep 5
done

hdiutil verify "$out"
echo "Created $out"
