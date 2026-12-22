# Maintenance

[README.md](README.md) is the caller contract, and each `action.yml` owns its inputs and outputs.
Change them in the same commit as the behavior they describe; add no per-action README.

| Task | Read |
|---|---|
| Change reviewer defaults, permissions, or skip detection | The README `review` section, [action.yml](review/action.yml), and the affected `review/*.mjs` files and tests. |
| Change objective extraction | The README `objective-context` section, its [action.yml](objective-context/action.yml), module, and tests. |
| Change comment verification or the failure marker | The README `verify-claude-review` section, its [action.yml](verify-claude-review/action.yml), script, and tests. |
| Change classification or diagnostics | The README failure-classes section, the [vocabulary](classify-claude-review/failure-classes.json), module, and tests, plus the `verify-claude-review` annotations. |
| Change run context capture | The README `ci-run-context` section, its [action.yml](.github/actions/ci-run-context/action.yml), capture and extraction modules, schema, fixtures, and tests. |
| Change the Notion CI status jobs | The README `notion-ci-status-writer` section, the [writer](.github/workflows/notion-ci-status-writer.yml), and its local [caller](.github/workflows/notion-ci-status.yml). |
| Change post-merge test cadence | The README `post-merge-cadence` section, its [action.yml](.github/actions/post-merge-cadence/action.yml), Node modules, recorded fixtures, and tests, plus validation wiring. |
| Change the toolkit fetch | The README `agents-toolkit-fetch` section, its [action.yml](agents-toolkit-fetch/action.yml), `fetch.mjs`, and tests, plus the `toolkit-e2e` job. |
| Change the toolkit restore | The README `agents-toolkit` section, its [action.yml](agents-toolkit/action.yml), `restore.mjs`, and tests, plus the `toolkit-e2e` job. |
| Change the CI census | The README `agents-census` section, its [action.yml](agents-census/action.yml), `census.mjs`, suite-plan module, and tests, plus the `toolkit-census` job. |
| Change a GitHub client | [lib/github-api.mjs](lib/github-api.mjs) serves cadence, census, and toolkit fetch. Read the affected callers and tests. |
| Change lint rules or exceptions | [.lint.json](.lint.json) holds only local settings; the agents `lint` skill owns the shared rules, style, and tool versions. |
| Change complexity exclusions | [.complexity.json](.complexity.json) holds only local exclusions; the agents `complexity` skill owns the shared scorer and limits. |
| Change validation or runtime | [.repository.json](.repository.json), [.node-version](.node-version), [suite plan](.repository-suite-plan.json), and [CI](.github/workflows/test.yml). |

The README's [best-effort review policy](README.md#best-effort-review-policy) is the only statement of success and red; link to it instead of restating it.
Classification supplies diagnostics; `verify-claude-review` owns comment verification.

Use the Node version in `.node-version`.
Cadence, run context, census, toolkit fetch, and toolkit restore provision their pinned Node in the runner's temporary directory without changing the caller's `PATH`.
Run `bash "$HOME/.agents/skills/repository/action.sh" run --repo "$PWD" --scope changed` through the shared repository tools.
Run full validation through the same shared command with `--scope full`.
For standalone checks with the pinned Node, run `bash scripts/run-ci-checks.sh`.
Use `--only node-test`, `--only ci-run-context`, `--only ci-run-context-schema`, `--only post-merge-cadence`, `--only agents-census`, `--only toolkit-actions`, `--only lint`, or `--only complexity` for focused reruns.
Changed validation selects units from the gate patterns in `.repository.json`; shared tooling changes select all units.
Public CI runs the test unit commands without access to the private toolkit; plan units stay keyless.
The `lint` and `complexity` units run their shared checks directly from the selected agents toolkit.
Only the `lint`, `toolkit-e2e`, `toolkit-census`, and Notion CI status jobs hold the agents read key.
The `lint` job, the toolkit jobs, and the Notion initialize job run on same-repository pull requests, and all but the Notion job also run on pushes to `main`; the Notion complete job runs from `main`.
After toolkit restore, the `lint` job runs the `lint` and `complexity` suite units independently. The job keeps the existing fork, Dependabot, and test-cadence restrictions.
This repository is public, so no workflow here uploads agents content: anyone signed in to GitHub can download its artifacts.
The shared repository command owns toolkit selection.
The plan declares available units, filters selected units, and controls pass replay. The public test suites use the pinned Node without installing dependencies.

Each push to `main` runs the full [Test workflow](.github/workflows/test.yml) independently. Only the `release-v1` jobs queue together. A job advances the tag only after every other job passes and does nothing if the current release already covers that commit.
A failed run does not move `v1`; rerun it, or merge a fix.
A breaking change needs a new major tag instead, so judge compatibility against the README during review.
