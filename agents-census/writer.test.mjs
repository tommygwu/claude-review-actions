import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { jobs, workflow } from "./census.mjs";

const agents = process.env.CENSUS_TEST_AGENTS;
const writer =
  agents &&
  (await import(pathToFileURL(resolve(agents, "packages/openclaw-host/src/ci-census.ts"))));
const enabled = {
  skip: agents ? false : "CENSUS_TEST_AGENTS requires an installed agents checkout",
};
const call = promisify(execFile);
const census = fileURLToPath(new URL("./census.mjs", import.meta.url));
const reportJob = "Declared Repository Gate";
const currentJob = "Toolkit census";
const head = "1".repeat(40);
const merge = "2".repeat(40);
const base = "a".repeat(40);
const runId = 1001;
const attempt = 2;
const slug = "declared-repository-gate";
const execution = {
  status: "completed",
  started_at: "2026-11-21T20:01:00Z",
  completed_at: "2026-11-21T20:02:00Z",
  steps: [{ name: "Record census units" }],
};
const unit = {
  id: "unit-tests:unit-tests",
  kind: "test",
  status: "fail",
  reason: "test",
  collection_complete: false,
  files: [
    {
      path: "test/selected.test.mjs",
      status: "fail",
      cases: [{ id: "case-sha256:0123456789abcdef", digest: "b".repeat(64) }],
    },
  ],
};
const pass = { id: unit.id, kind: "test", status: "pass", collection_complete: true };
const skipped = {
  id: "entity-registry",
  kind: "test",
  status: "not-run",
  reason: "skipped:no-matching-change",
  collection_complete: false,
};

const job = (id, name, conclusion, overrides) => ({
  ...execution,
  id,
  name,
  conclusion,
  head_sha: head,
  run_id: runId,
  run_attempt: attempt,
  ...overrides,
});

function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "census-writer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const event = join(root, "event.json");
  const reports = join(root, "reports");
  const output = join(root, "ci-census");
  const step = join(root, "step-output");
  const saved = (name, number = attempt) =>
    JSON.parse(readFileSync(join(output, `ci-census-${name}-${number}.json`), "utf8"));
  mkdirSync(reports);
  writeFileSync(event, JSON.stringify({ pull_request: { head: { sha: head } } }));
  const env = {
    CENSUS_AGENTS: agents,
    CENSUS_DIR: root,
    GITHUB_EVENT_PATH: event,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "example/consumer",
    GITHUB_WORKFLOW: "Tests",
    GITHUB_SHA: merge,
    GITHUB_RUN_ID: String(runId),
    GITHUB_RUN_ATTEMPT: String(attempt),
    GITHUB_OUTPUT: step,
    INPUT_CURRENT_JOB: currentJob,
    INPUT_REPORT_JOB: reportJob,
    INPUT_REPORT_ARTIFACT: `ci-units-${slug}-${attempt}`,
    ...overrides,
  };
  return {
    root,
    env,
    output,
    saved,
    stepOutput: () => readFileSync(step, "utf8"),
    record: (report, ...others) =>
      writeFileSync(
        join(root, "jobs.json"),
        JSON.stringify([report, job(12, currentJob, null), ...others])
      ),
    report: (units) =>
      writeFileSync(
        join(reports, `ci-units-${slug}.json`),
        JSON.stringify({ job: reportJob, units })
      ),
    legacyReport: (entry, run = `${runId}.${attempt}`) =>
      writeFileSync(
        join(reports, "node-census-unit-tests.json"),
        JSON.stringify({ run_id: run, head_sha: merge, unit: entry })
      ),
  };
}

const api = {
  get: async (path) => {
    assert.equal(path, `/commits/${merge}`);
    return { parents: [{ sha: base }, { sha: head }] };
  },
};

test(
  "legacy CLI keeps failed test evidence and truncates an incomplete selection",
  enabled,
  async (t) => {
    const f = fixture(t, {
      INPUT_REPORT_ARTIFACT: "legacy-test-results",
      INPUT_TESTED_BASE: base,
      INPUT_EXPECTED_UNITS: JSON.stringify([unit.id, skipped.id]),
    });
    f.record(job(11, reportJob, "failure"), job(13, "Disabled job", "skipped"));
    f.legacyReport(unit, `${runId}.1`);
    await assert.rejects(
      call(process.execPath, [census, "workflow"], { env: f.env }),
      (error) => error.code === 1 && /test report belongs to another invocation/.test(error.stderr)
    );
    f.legacyReport(unit);
    await call(process.execPath, [census, "workflow"], { env: f.env });
    const written = f.saved(slug);
    assert.deepEqual(written.units, [unit]);
    assert.equal(written.schema, "ci-census");
    assert.equal(written.truncated, true);
    assert.equal(written.run.tested_base, base);
    assert.equal(written.run.head_sha, merge);
    assert.deepEqual(readdirSync(f.output).sort(), [
      `ci-census-${slug}-2.json`,
      "ci-census-toolkit-census-2.json",
    ]);
  }
);

test("legacy success without the named artifact records the job conclusion", enabled, async (t) => {
  const f = fixture(t, {
    INPUT_REPORT_ARTIFACT: "legacy-test-results",
    INPUT_EXPECTED_UNITS: JSON.stringify([unit.id]),
  });
  f.record(job(11, reportJob, "success"));
  await workflow(f.env, {}, writer);
  const written = f.saved(slug);
  assert.deepEqual(written.units, [
    { id: "job", kind: "producer", status: "pass", collection_complete: true },
  ]);
  assert.equal(written.truncated, true);
});

test(
  "suite-plan keeps failed file evidence, explicit selection skips, and PR provenance",
  enabled,
  async (t) => {
    const f = fixture(t, { INPUT_EXPECTED_UNITS: JSON.stringify([unit.id, skipped.id]) });
    f.record(job(11, reportJob, "failure"), job(13, "Interrupted sibling", "action_required"));
    f.report([unit, skipped]);
    await workflow(f.env, api, writer);
    const written = f.saved(slug);
    assert.deepEqual(written.units, [unit, skipped]);
    assert.equal(written.truncated, false);
    assert.deepEqual(written.run, {
      repository: "example/consumer",
      workflow: "Tests",
      head_sha: merge,
      job: reportJob,
      source: "ci",
      run_id: runId,
      run_attempt: attempt,
      event: "pull_request",
      tested_base: base,
      started_at: execution.started_at,
      finished_at: execution.completed_at,
    });
    assert.deepEqual(f.saved("interrupted-sibling").units, [
      {
        id: "job",
        kind: "producer",
        status: "not-run",
        reason: "infrastructure",
        collection_complete: false,
      },
    ]);
  }
);

test(
  "failed-jobs rerun writes the carried job at its original attempt, or recognizes its validated prior census",
  enabled,
  async (t) => {
    const original = job(10, reportJob, "success", { run_attempt: 1 });
    const duplicate = job(11, reportJob, "success");
    const originalArtifact = { id: 108, name: `ci-units-${slug}-1`, expired: false };
    const priorArtifact = { id: 110, name: "ci-census-workflow-1", expired: false };
    const rerunApi = (artifacts) => ({
      ...api,
      async pages(path, field) {
        const replies = {
          [`/actions/runs/${runId}/attempts/1/jobs`]: ["jobs", [original]],
          [`/actions/runs/${runId}/attempts/2/jobs`]: [
            "jobs",
            [duplicate, job(12, currentJob, null)],
          ],
          [`/actions/runs/${runId}/artifacts`]: ["artifacts", artifacts],
        };
        assert.ok(replies[path], path);
        assert.equal(field, replies[path][0]);
        return [replies[path][1]];
      },
    });
    const first = fixture(t);
    first.report([pass]);
    await jobs(
      first.env,
      rerunApi([originalArtifact, { id: 109, name: `ci-units-${slug}-2` }]),
      writer
    );
    assert.equal(first.stepOutput(), "suite-plan-artifact-id=108\n");
    await workflow(first.env, api, writer);
    const carried = first.saved(slug, 1);
    assert.deepEqual(carried.units, [pass]);
    assert.equal(carried.run.run_attempt, 1);
    assert.equal(carried.run.started_at, execution.started_at);
    assert.equal(carried.run.tested_base, base);
    assert.equal(first.saved("toolkit-census").run.run_attempt, attempt);

    const next = fixture(t);
    await jobs(next.env, rerunApi([{ ...originalArtifact, expired: true }, priorArtifact]), writer);
    assert.equal(next.stepOutput(), "prior-census-ids=110\n");
    const prior = join(next.root, "prior-censuses", priorArtifact.name);
    mkdirSync(prior, { recursive: true });
    const priorFile = join(prior, `ci-census-${slug}-1.json`);
    writeFileSync(
      priorFile,
      JSON.stringify({ ...carried, run: { ...carried.run, tested_base: head } })
    );
    await assert.rejects(workflow(next.env, api, writer), /invalid prior census/);
    writeFileSync(
      priorFile,
      JSON.stringify({
        ...carried,
        units: [{ id: "job", kind: "producer", status: "pass", collection_complete: true }],
      })
    );
    next.report([pass]);
    await assert.rejects(
      workflow(next.env, api, writer),
      /prior census has only the producer result/
    );
    rmSync(join(next.root, "reports", `ci-units-${slug}.json`));
    writeFileSync(priorFile, JSON.stringify(carried));
    await workflow(next.env, api, writer);
    assert.deepEqual(readdirSync(next.output), ["ci-census-toolkit-census-2.json"]);
  }
);

test(
  "new push attempt trusts completed final steps without an exact reread or old artifact",
  enabled,
  async (t) => {
    const f = fixture(t, { GITHUB_EVENT_NAME: "push" });
    f.report([pass]);
    const actions = "https://api.github.com/repos/example/consumer/actions";
    const currentReport = job(11, reportJob, null, {
      head_sha: merge,
      workflow_name: "Tests",
      run_url: `${actions}/runs/${runId}`,
      url: `${actions}/jobs/11`,
      html_url: `https://github.com/example/consumer/actions/runs/${runId}/job/11`,
      status: "in_progress",
      completed_at: null,
      steps: [
        {
          name: "Complete job",
          number: 13,
          status: "completed",
          conclusion: "success",
          started_at: execution.completed_at,
          completed_at: execution.completed_at,
        },
      ],
    });
    const runs = `/actions/runs/${runId}`;
    await jobs(
      f.env,
      {
        async get(path) {
          assert.fail(`unexpected exact read: ${path}`);
        },
        async pages(path, field) {
          if (path === `${runs}/artifacts`) {
            assert.equal(field, "artifacts");
            return [
              [
                { id: 109, name: `ci-units-${slug}-2` },
                { id: 108, name: `ci-units-${slug}-1` },
              ],
            ];
          }
          assert.equal(field, "jobs");
          if (path === `${runs}/attempts/2/jobs`)
            return [[currentReport, job(12, currentJob, null, { head_sha: merge })]];
          assert.equal(path, `${runs}/attempts/1/jobs`);
          return [
            [
              job(10, reportJob, "success", {
                run_attempt: 1,
                head_sha: merge,
                started_at: "2026-11-21T19:00:00Z",
              }),
            ],
          ];
        },
      },
      writer
    );
    assert.equal(f.stepOutput(), "suite-plan-artifact-id=109\n");
    await workflow(f.env, {}, writer);
    const written = f.saved(slug);
    assert.deepEqual(written.units, [pass]);
    assert.equal(written.run.run_attempt, attempt);
    assert.equal(written.run.head_sha, merge);
    assert.equal(written.run.finished_at, execution.completed_at);
    assert.equal(Object.hasOwn(written.run, "tested_base"), false);
  }
);

test(
  "a skipped PR report preserves the failed sibling and redacts its failed step",
  enabled,
  async (t) => {
    const f = fixture(t);
    f.record(
      job(11, reportJob, "skipped"),
      job(13, "Shared toolkit", "failure", {
        steps: [{ name: "Set up toolkit token=synthetic-value", conclusion: "failure" }],
      })
    );
    await workflow(f.env, api, writer);
    assert.deepEqual(readdirSync(f.output).sort(), [
      "ci-census-shared-toolkit-2.json",
      "ci-census-toolkit-census-2.json",
    ]);
    const sibling = f.saved("shared-toolkit");
    assert.equal(sibling.run.tested_base, base);
    assert.deepEqual(sibling.units, [
      {
        id: "job",
        kind: "producer",
        status: "fail",
        reason: "test",
        collection_complete: true,
        message: "failed step: Set up toolkit [REDACTED]",
      },
    ]);
  }
);

test(
  "interrupted suite-plan report preserves result evidence and adds a producer without overwriting it",
  enabled,
  async (t) => {
    const f = fixture(t);
    const evidence = { ...unit, id: "job" };
    f.record(job(11, reportJob, "cancelled"));
    f.report([evidence]);
    await workflow(f.env, api, writer);
    const [testResult, producer] = f.saved(slug).units;
    assert.deepEqual(testResult, evidence);
    assert.notEqual(producer.id, evidence.id);
    assert.deepEqual(
      { ...producer, id: "job" },
      {
        id: "job",
        kind: "producer",
        status: "not-run",
        reason: "cancelled",
        collection_complete: false,
      }
    );
  }
);
