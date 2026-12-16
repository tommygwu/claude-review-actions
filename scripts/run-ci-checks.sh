#!/usr/bin/env bash
set -uo pipefail
status=0
bash scripts/run-node-tests.sh || status=1
node --test .github/actions/ci-run-context/run-context.test.mjs .github/actions/ci-run-context/schema.test.mjs .github/actions/post-merge-cadence/cadence.test.mjs agents-census/census.test.mjs || status=1
node --test agents-toolkit-fetch/fetch.test.mjs agents-toolkit/restore.test.mjs || status=1
exit "$status"
