import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitHub } from "../lib/github-api.mjs";
import { jobs, workflow } from "./census.mjs";

const repository = "example/consumer";
const url = "https://api.github.test";
const repoUrl = `${url}/repos/${repository}`;
const runId = 1001;
const attempt = 2;
const head = "1".repeat(40);
const merge = "2".repeat(40);
const report = "Declared Repository Gate";
const current = "Toolkit census";
const slug = "declared-repository-gate";
const runs = `/actions/runs/${runId}`;
const listing = (number) => `${runs}/attempts/${number}/jobs?per_page=100`;
const firstPage = repoUrl + listing(attempt);
const job = (id, name, conclusion, overrides) => ({
  id,
  name,
  conclusion,
  head_sha: head,
  run_id: runId,
  run_attempt: attempt,
  ...overrides,
});
const currentJob = job(12, current, null);
const reportJob = job(11, report, "success");
const unit = { id: "test:unit", kind: "test", status: "pass", collection_complete: true };
const body = { job: report, units: [unit] };
const gitHubPage = (field, rows, total = rows.length) => ({ [field]: rows, total_count: total });
const jobsPage = (rows) => gitHubPage("jobs", rows);
const suiteMode = { INPUT_REPORT_ARTIFACT: `ci-units-${slug}-${attempt}` };
const noWriter = {
  main() {
    assert.fail("legacy writer called before validation");
  },
  ciFileName() {
    assert.fail("suite-plan writer called before validation");
  },
  writeCensus() {
    assert.fail("suite-plan writer called before validation");
  },
};

function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "agents-census-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = {
    CENSUS_DIR: directory,
    GITHUB_OUTPUT: join(directory, "step-output"),
    GITHUB_REPOSITORY: repository,
    GITHUB_RUN_ID: String(runId),
    GITHUB_RUN_ATTEMPT: String(attempt),
    GITHUB_WORKFLOW: "Tests",
    GITHUB_SHA: merge,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: join(directory, "event.json"),
    INPUT_REPORT_JOB: report,
    INPUT_CURRENT_JOB: current,
    ...overrides,
  };
  const path = join(directory, "jobs.json");
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ pull_request: { head: { sha: head } } }));
  return {
    env,
    path,
    output: join(directory, "ci-census"),
    recorded: () => JSON.parse(readFileSync(path, "utf8")),
    stepOutput: () => readFileSync(env.GITHUB_OUTPUT, "utf8"),
    record: (rows) => writeFileSync(path, JSON.stringify(rows)),
    writeReport(content, filename = `ci-units-${slug}.json`) {
      const reports = join(directory, "reports", "download");
      mkdirSync(reports, { recursive: true });
      writeFileSync(join(reports, filename), content);
    },
  };
}

function api(routes) {
  const requests = [];
  const client = new GitHub(url, repository, "test-only");
  client.transport = async (resource) => {
    requests.push(resource);
    assert.ok(Object.hasOwn(routes, resource), `unexpected request to ${resource}`);
    const [payload, link] = routes[resource];
    return Response.json(payload, link ? { headers: { Link: link } } : {});
  };
  return { client, requests };
}

function terminalJob(row) {
  if (row.status !== "completed") throw new Error("unconfirmed terminal job");
  return row;
}

test("legacy lists numeric repository pages, fills only lagging matrix rows, and excludes earlier attempts", async (t) => {
  const matrix = job(13, "Toolkit end to end (ubuntu-latest, default)", null);
  const completedMatrix = job(14, "Toolkit end to end (macos-latest, default)", "failure");
  const previous = job(9, report, "failure", { run_attempt: 1 });
  const secondPage = `${url}/repositories/4242${listing(attempt)}&page=2`;
  const { client, requests } = api({
    [firstPage]: [gitHubPage("jobs", [reportJob, matrix], 5), `<${secondPage}>; rel="next"`],
    [repoUrl]: [{ id: 4242 }],
    [secondPage]: [gitHubPage("jobs", [completedMatrix, previous, currentJob], 5)],
  });
  const f = fixture(t, {
    INPUT_JOB_IDS: JSON.stringify({ "Toolkit end to end": "e2e" }),
    INPUT_NEEDS: '{"e2e":{"result":"success"}}',
    INPUT_REPORT_ARTIFACT: "CI-UNITS-legacy",
  });
  await jobs(f.env, client, {});
  assert.deepEqual(requests, [firstPage, repoUrl, secondPage]);
  assert.deepEqual(f.recorded(), [
    reportJob,
    { ...matrix, conclusion: "success" },
    completedMatrix,
    currentJob,
  ]);
  assert.equal(f.stepOutput(), "legacy-report=true\n");
});

test("push without a report artifact validates against the pushed SHA without requesting artifacts", async (t) => {
  const f = fixture(t, { GITHUB_EVENT_NAME: "push" });
  const rows = [reportJob, currentJob].map((row) => ({ ...row, head_sha: merge }));
  const { client, requests } = api({ [firstPage]: [jobsPage(rows)] });
  await jobs(f.env, client, {});
  assert.deepEqual(f.recorded(), rows);
  assert.deepEqual(requests, [firstPage]);
  assert.equal(existsSync(f.env.GITHUB_OUTPUT), false);
});

for (const [name, rows, overrides, message] of [
  ["other run", [{ ...reportJob, run_id: runId + 1 }, currentJob], {}, /job identity/],
  [
    "PR merge commit as job head",
    [{ ...reportJob, head_sha: merge }, currentJob],
    {},
    /job identity/,
  ],
  ...[0, "2", 3].map((value) => [
    `invalid attempt ${JSON.stringify(value)}`,
    [{ ...reportJob, run_attempt: value }, currentJob],
    {},
    /job identity/,
  ]),
  ["missing report job", [currentJob], {}, /matches no job/],
  ["missing current job", [reportJob], {}, /missing from this attempt/],
  [
    "current job belongs to an earlier attempt",
    [reportJob, { ...currentJob, run_attempt: 1 }],
    {},
    /missing from this attempt/,
  ],
  [
    "missing mapped dependency",
    [{ ...reportJob, conclusion: null }, currentJob],
    { INPUT_JOB_IDS: JSON.stringify({ [report]: "missing" }) },
    /needs does not list/,
  ],
]) {
  test(`job collection rejects ${name} before writing`, async (t) => {
    const f = fixture(t, overrides);
    const { client } = api({ [firstPage]: [jobsPage(rows)] });
    await assert.rejects(jobs(f.env, client, {}), message);
    assert.equal(existsSync(f.path), false);
  });
}

test("suite-plan refreshes stale executions before finding the carried job and its live artifact", async (t) => {
  const f = fixture(t, {
    ...suiteMode,
    INPUT_JOB_IDS: JSON.stringify({ [report]: "test" }),
    INPUT_NEEDS: '{"test":{"result":"failure"}}',
  });
  const stale = { status: "in_progress", started_at: "2026-11-21T20:01:00Z" };
  const completed = {
    ...stale,
    status: "completed",
    completed_at: "2026-11-21T20:02:00Z",
    steps: [{ name: "Complete job" }],
  };
  const copy = { ...reportJob, ...stale, conclusion: null };
  const original = job(10, report, null, { ...stale, run_attempt: 1 });
  const recovered = { ...original, ...completed, conclusion: "success" };
  const { client, requests } = api({
    [firstPage]: [jobsPage([copy, currentJob])],
    [repoUrl + listing(1)]: [jobsPage([original])],
    [repoUrl + "/actions/jobs/11"]: [{ ...copy, ...completed, conclusion: "success" }],
    [repoUrl + "/actions/jobs/10"]: [recovered],
    [repoUrl + runs + "/artifacts?per_page=100"]: [
      gitHubPage("artifacts", [
        { id: 108, name: `ci-units-${slug}-1` },
        { id: 109, name: `ci-units-${slug}-2` },
        { id: 110, name: "ci-census-workflow-1" },
        { id: 111, name: "ci-census-workflow-2", expired: true },
      ]),
    ],
  });
  await jobs(f.env, client, { terminalJob });
  assert.deepEqual(f.recorded(), [recovered, currentJob]);
  assert.equal(f.stepOutput(), "suite-plan-artifact-id=108\nprior-census-ids=110\n");
  for (const id of [10, 11])
    assert.equal(requests.filter((path) => path.endsWith(`/actions/jobs/${id}`)).length, 1);
});

for (const [name, overrides, message] of [
  ["changes attempt", { run_attempt: 1, status: "completed" }, /conflicting exact job identity/],
  ["is still running", { status: "in_progress" }, /unconfirmed terminal job/],
  ["has no conclusion", { status: "completed", conclusion: null }, /no completed result/],
]) {
  test(`suite-plan rejects an exact job that ${name}`, async (t) => {
    const f = fixture(t, suiteMode);
    const incomplete = { ...reportJob, conclusion: null, status: "in_progress" };
    const { client } = api({
      [firstPage]: [jobsPage([incomplete, currentJob])],
      [repoUrl + "/actions/jobs/11"]: [{ ...reportJob, ...overrides }],
    });
    await assert.rejects(jobs(f.env, client, { terminalJob }), message);
    assert.equal(existsSync(f.path), false);
    assert.equal(existsSync(f.env.GITHUB_OUTPUT), false);
  });
}

for (const [name, content] of [
  ["absent"],
  ["invalid JSON", "{"],
  ["for another job", { ...body, job: "Different job" }],
  ["empty", { ...body, units: [] }],
  ["ambiguous", { ...body, units: [unit, unit] }],
  ["malformed collection flag", { ...body, units: [{ ...unit, collection_complete: "true" }] }],
  ["malformed file evidence", { ...body, units: [{ ...unit, files: [{ path: "test/missing" }] }] }],
]) {
  test(`successful suite-plan job rejects a report that is ${name} before writing`, async (t) => {
    const f = fixture(t, { ...suiteMode, GITHUB_EVENT_NAME: "push" });
    f.record([reportJob, currentJob].map((row) => ({ ...row, head_sha: merge })));
    if (content !== undefined)
      f.writeReport(typeof content === "string" ? content : JSON.stringify(content));
    await assert.rejects(workflow(f.env, {}, noWriter), /ci-units report/);
    assert.equal(existsSync(f.output), false);
  });
}

test("failed suite-plan job rejects a known artifact that could not be downloaded", async (t) => {
  const f = fixture(t, {
    ...suiteMode,
    GITHUB_EVENT_NAME: "push",
    REPORT_DOWNLOAD_OUTCOME: "failure",
  });
  f.record(
    [{ ...reportJob, conclusion: "failure" }, currentJob].map((row) => ({
      ...row,
      head_sha: merge,
    }))
  );
  await assert.rejects(workflow(f.env, {}, noWriter), /ci-units artifact download failed/);
});

test("suite-plan rejects a tested merge commit for a different PR head", async (t) => {
  const f = fixture(t, suiteMode);
  f.record([reportJob, currentJob]);
  f.writeReport(JSON.stringify(body));
  const { client } = api({
    [repoUrl + `/commits/${merge}`]: [
      { parents: [{ sha: "a".repeat(40) }, { sha: "f".repeat(40) }] },
    ],
  });
  await assert.rejects(workflow(f.env, client, noWriter), /does not identify the tested base/);
});

test("legacy rejects a missing census job and distinguishes absent selection from an explicitly empty one", async (t) => {
  const f = fixture(t, { INPUT_REQUIRE_SELECTION: "true" });
  f.record([reportJob]);
  await assert.rejects(workflow(f.env, {}, noWriter), /required job is missing/);
  f.record([reportJob, currentJob]);
  await assert.rejects(workflow(f.env, {}, noWriter), /has no census selection/);
  let calls = 0;
  await workflow(
    { ...f.env, INPUT_EXPECTED_UNITS: "[]" },
    {},
    {
      main() {
        calls++;
        return 0;
      },
    }
  );
  assert.equal(calls, 1);
});

test("legacy forwards each selected unit and surfaces writer failure", async (t) => {
  const f = fixture(t, {
    INPUT_EXPECTED_UNITS: '["unit-a","unit-b"]',
    INPUT_TESTED_BASE: "b".repeat(40),
  });
  f.record([reportJob, currentJob]);
  await assert.rejects(
    workflow(
      f.env,
      {},
      {
        main(argv, env) {
          assert.deepEqual(
            argv.filter((_, i) => argv[i - 1] === "--expected-unit"),
            ["unit-a", "unit-b"]
          );
          assert.equal(env.OPENCLAW_CI_TESTED_BASE, f.env.INPUT_TESTED_BASE);
          return 3;
        },
      }
    ),
    /ci-census workflow exited 3/
  );
});

test("legacy removes an inherited tested base when the report job was skipped or is absent", async (t) => {
  const f = fixture(t, {
    INPUT_TESTED_BASE: "b".repeat(40),
    OPENCLAW_CI_TESTED_BASE: "c".repeat(40),
  });
  for (const rows of [[{ ...reportJob, conclusion: "skipped" }, currentJob], [currentJob]]) {
    f.record(rows);
    let writerEnv;
    await workflow(
      f.env,
      {},
      {
        main(_, env) {
          writerEnv = env;
          return 0;
        },
      }
    );
    assert.ok(writerEnv);
    assert.equal(Object.hasOwn(writerEnv, "OPENCLAW_CI_TESTED_BASE"), false);
  }
});
