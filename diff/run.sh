#!/bin/sh
# Differential test. Records what the `cron` npm package answers for every case in diff/cases.ts,
# then builds this package's runner and checks it against those answers. The exit status is 1 when
# any case differs.
#
# Needs bun, and bot agent's node_modules (cron 4.4.0 with its luxon) at ../bot-agent, or wherever
# CRON_NODE_MODULES points.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
cases=${CRON_CASES:-diff/expected.tsv}
runtime=${CRON_RUNTIME:-bun}

"$runtime" diff/cases.ts "$cases"

# diff/runner.blood is unloaded from the published package because it is a development tool that
# needs Stdio. Build it from a temporary copy without that line.
tmp=$(mktemp -d "${TMPDIR:-/tmp}/blood-lib-cron-diff.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
cp package.blood package.lock "$tmp/"
cp ./*.blood "$tmp/"
cp -R cron "$tmp/cron"
mkdir -p "$tmp/diff"
cp diff/runner.blood "$tmp/diff/runner.blood"
awk '!/^[[:space:]]*unloaded:/' "$tmp/package.blood" > "$tmp/package.blood.tmp"
mv "$tmp/package.blood.tmp" "$tmp/package.blood"
(cd "$tmp" && blood build cron.diff.main -o "$root/diff/runner")
if ./diff/runner "$cases" > diff/last-run.txt; then
    cat diff/last-run.txt
else
    rc=$?
    cat diff/last-run.txt
    exit "$rc"
fi
