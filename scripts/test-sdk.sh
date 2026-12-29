#!/bin/sh
set -eu
reports=$(mktemp -d)
trap 'rm -rf "$reports"' EXIT

vitest run --project unit --coverage --coverage.reporter=text-summary \
    --coverage.thresholds.lines=0 --coverage.thresholds.branches=0 \
    --reporter=default --reporter=blob --outputFile.blob="$reports/unit.json"
vitest run --project e2e --coverage --coverage.reporter=text-summary \
    --coverage.thresholds.lines=73 --coverage.thresholds.branches=63 \
    --reporter=default --reporter=blob --outputFile.blob="$reports/e2e.json"
vitest --merge-reports="$reports" --coverage
