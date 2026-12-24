#!/bin/sh
# Differential test. Records what the `cron` npm package answers for every case in diff/cases.ts,
# then builds this package's runner and checks it against those answers. The exit status is 1 when
# any case differs.
#
# Needs bun, and bot agent's node_modules (cron 4.4.0 with its luxon) at ../bot-agent, or wherever
# CRON_NODE_MODULES points.
set -eu
cd "$(dirname "$0")/.."
cases=${CRON_CASES:-diff/expected.tsv}
runtime=${CRON_RUNTIME:-bun}

"$runtime" diff/cases.ts "$cases"
blood build cron.diff.main -o diff/runner
if ./diff/runner "$cases" > diff/last-run.txt; then
    cat diff/last-run.txt
else
    rc=$?
    cat diff/last-run.txt
    exit "$rc"
fi
