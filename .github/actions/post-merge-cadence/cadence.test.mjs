import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execute } from "./cadence.mjs";
import { GitHub } from "./github.mjs";

const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/recorded-history.json", import.meta.url))
);
const origin = "https://api.github.com";
const root = "/repos/owner/repo";
const now = Date.parse("2000-01-02T12:00:00Z");
const hour = 3_600_000;
const clock = (age) => new Date(now - age * hour).toISOString();
const run = (id, age, changes) => ({
  id,
  head_sha: id.toString(16).padStart(40, "0"),
  created_at: clock(age),
  run_started_at: clock(age),
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
  workflow_id: 1,
  event: "push",
  head_branch: "main",
  check_suite_node_id: "CS_" + id,
  ...changes,
});
const runList = (workflow = 1, size = 100) =>
  `/actions/workflows/${workflow}/runs?event=push&branch=main&per_page=${size}`;
const workflowList = "/actions/workflows?per_page=100";
const runPath = (id) => "/actions/runs/" + id;
const attemptPath = (row, number = row.run_attempt) => `${runPath(row.id)}/attempts/${number}`;
const exactJobs = (row, number = row.run_attempt) =>
  attemptPath(row, number) + "/jobs?per_page=100";
const list = (field, rows, count = rows.length) => ({ total_count: count, [field]: rows });

function job(row, name = "tests", id = row.id, changes) {
  return {
    name,
    status: "COMPLETED",
    conclusion: "SUCCESS",
    startedAt: row.run_started_at,
    detailsUrl: `https://github.com/owner/repo/actions/runs/${row.id}/job/${id}`,
    ...changes,
  };
}

function suite(
  row,
  jobs = [],
  pageInfo = { hasNextPage: false, endCursor: null },
  totalCount = jobs.length
) {
  return {
    id: row.check_suite_node_id,
    workflowRun: { databaseId: row.id, runAttempt: row.run_attempt },
    status: row.status.toUpperCase(),
    conclusion: row.conclusion?.toUpperCase() ?? null,
    checkRuns: { nodes: jobs, pageInfo, totalCount },
  };
}

const gql = (nodes) => ({ data: { nodes } });
const response = (data, init) => Response.json(data, init);
const relative = (path) =>
  path === "/graphql" || path.startsWith("/repositories/") ? path : root + path;

class ScriptedGitHub extends GitHub {
  requests = [];
  routes = new Map();
  pauses = [];

  constructor() {
    super(origin, "owner/repo", "test-placeholder");
  }

  route(path, ...replies) {
    this.routes.set(relative(path), replies);
    return this;
  }

  pause(seconds) {
    this.pauses.push(seconds);
  }

  transport(url, options) {
    const address = new URL(url);
    assert.equal(address.origin, origin);
    const path = address.pathname + address.search;
    this.requests.push([options.method, path]);
    const replies = this.routes.get(path);
    assert.ok(replies?.length, `Unexpected ${options.method} ${path}`);
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply instanceof Error) throw reply;
    const data = typeof reply === "function" ? reply(options) : reply;
    return data instanceof Response ? data : response(data);
  }

  reruns() {
    return this.requests
      .filter(([method, path]) => method === "POST" && path.endsWith("/rerun"))
      .map(([, path]) => path.slice(root.length));
  }
}

function scenario(rows, workflow = 1) {
  return new ScriptedGitHub()
    .route(workflowList, list("workflows", [{ id: workflow, name: "Tests" }]))
    .route(runList(workflow, 1), list("workflow_runs", rows.slice(0, 1), rows.length))
    .route(runList(workflow), list("workflow_runs", rows));
}

function apply(api, { inputs, env, current, summary = [], time = now } = {}) {
  return execute(
    {
      operation: "check",
      "post-merge-ci": "true",
      cadence: "interval",
      "interval-hours": "4",
      "test-workflows": "Tests",
      ...inputs,
    },
    {
      GITHUB_EVENT_NAME: "push",
      GITHUB_WORKFLOW: "Tests",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_RUN_ID: String(current?.id ?? 3),
      GITHUB_SHA: current?.head_sha,
      ...env,
    },
    { repository: { default_branch: "main" } },
    api,
    time,
    (message) => summary.push(message)
  );
}

test("non-interval pushes follow the CI switch without reading GitHub history", async () => {
  const api = new ScriptedGitHub();
  for (const cadence of ["every-merge", "newest-merge"]) {
    for (const [setting, expected] of [
      ["TrUe", true],
      ["FaLsE", false],
    ]) {
      const inputs = { operation: "decide", cadence, "post-merge-ci": setting };
      assert.equal(await apply(api, { inputs }), expected, `${cadence} with ${setting}`);
    }
  }
  assert.deepEqual(api.requests, []);
});

test("recorded pending and queued push history waits without checking jobs or requesting a rerun", async () => {
  const rows = recorded.runs.workflow_runs.map((row) => ({
    event: "push",
    head_branch: "main",
    ...row,
  }));
  const api = scenario(rows, rows[0].workflow_id);
  const summary = [];
  assert.equal(await apply(api, { summary }), null);
  assert.equal(summary.length, 1);
  assert.match(summary[0], /still in progress or queued/);
  assert.deepEqual(
    api.requests,
    [workflowList, runList(10002, 1), runList(10002)].map((path) => ["GET", root + path])
  );
});

test("recorded all-check connection preserves identities from both attempts", async () => {
  const { jobs, suite: recordedSuite } = recorded.all_checks;
  const id = jobs[0].run_id;
  const row = run(id, 1, { check_suite_node_id: recordedSuite.id, run_attempt: 2 });
  const api = new ScriptedGitHub().route("/graphql", (options) => {
    assert.equal(options.method, "POST");
    const { query } = JSON.parse(options.body);
    assert.match(query, /checkType:\s*ALL/);
    assert.ok(query.includes(`nodes(ids:["${row.check_suite_node_id}"])`));
    return gql([
      {
        ...recordedSuite,
        status: "COMPLETED",
        conclusion: "FAILURE",
        workflowRun: { databaseId: id, runAttempt: 2 },
      },
    ]);
  });
  const record = (await api.checks([row])).get(id);
  assert.deepEqual(record.snapshot, [2, "completed", "failure"]);
  assert.deepEqual(
    [...record.jobs].sort(),
    jobs
      .map(({ id, name, status, conclusion, started_at }) => [
        String(id),
        { name, status, conclusion, started_at },
      ])
      .sort()
  );
});

for (const drift of ["attempt", "cursor", "count"]) {
  test(`GraphQL ${drift} drift cannot complete check pagination or authorize a rerun`, async () => {
    const row = run(3, 1, { conclusion: "cancelled" });
    const more = { hasNextPage: true, endCursor: "page-2" };
    const first = suite(row, [job(row, "post-merge-config")], more, 2);
    const next = suite(row, [job(row, "tests", 2)], undefined, 2);
    if (drift === "attempt") next.workflowRun.runAttempt++;
    if (drift === "cursor") next.checkRuns.pageInfo = more;
    if (drift === "count") next.checkRuns.totalCount++;
    const api = scenario([row]).route("/graphql", gql([first]), (options) => {
      const { query } = JSON.parse(options.body);
      assert.match(query, /after:"page-2"/);
      return { data: { s0: next } };
    });
    const error = {
      attempt: /attempt changed/,
      cursor: /pagination made no progress/,
      count: /count changed/,
    }[drift];
    await assert.rejects(apply(api), error);
    assert.deepEqual(api.reruns(), []);
  });
}

test("stopped check uses the first uncovered arrival and a strict three-interval cutoff", async () => {
  const oldest = run(1, 12);
  const duplicate = run(2, 1, { head_sha: oldest.head_sha });
  const current = run(3, 0, { head_sha: oldest.head_sha });
  const options = { current, inputs: { operation: "decide" } };
  for (const time of [now, now + 1]) {
    const rows = [current, duplicate, oldest];
    const api = scenario(rows).route("/graphql", gql(rows.map((row) => suite(row))));
    if (time === now) assert.equal(await apply(api, { ...options, time }), false);
    else
      await assert.rejects(
        apply(api, { ...options, time }),
        new RegExp("earlier commit " + oldest.head_sha)
      );
    assert.deepEqual(api.reruns(), []);
  }
});

test("omitted current push uses verified creation time, not its later attempt start", async () => {
  const current = run(3, 20, { run_started_at: clock(0) });
  const later = run(2, 13);
  const make = (row) =>
    scenario([later])
      .route(runPath(3), row)
      .route("/graphql", gql([suite(later)]));
  const options = { current, inputs: { operation: "decide" } };
  assert.equal(await apply(make(current), options), false);
  await assert.rejects(
    apply(make({ ...current, head_sha: later.head_sha }), options),
    /mismatched current push/
  );
});

test("a covered newest push is reconfirmed without older history or attempt reads", async () => {
  const row = run(3, 7);
  const api = scenario([row])
    .route(runPath(3), row)
    .route("/graphql", gql([suite(row, [job(row)])]));
  const summary = [];
  await apply(api, { summary });
  assert.deepEqual(api.requests, [
    ["GET", relative(workflowList)],
    ["GET", relative(runList(1, 1))],
    ["POST", "/graphql"],
    ["GET", relative(runPath(3))],
    ["GET", relative(runList(1, 1))],
  ]);
  assert.match(summary[0], /already has test coverage/);
});

test("covered candidate replaced during its final probe reruns only the replacement", async () => {
  const covered = run(2, 6);
  const newest = run(3, 0);
  const api = scenario([newest, covered])
    .route(runList(1, 1), list("workflow_runs", [covered]), list("workflow_runs", [newest]))
    .route(runPath(2), covered)
    .route(
      "/graphql",
      gql([suite(covered, [job(covered)])]),
      gql([suite(newest), suite(covered, [job(covered)])])
    )
    .route(runPath(3) + "/rerun", {});
  api.coverage = (tips) => new Set(tips);
  await apply(api);
  assert.deepEqual(api.reruns(), [runPath(3) + "/rerun"]);
});

test("an older active push blocks a rerun even when the newest is complete", async () => {
  const newest = run(3, 0);
  const active = run(1, 8, { status: "in_progress", conclusion: null });
  const api = scenario([newest, active]).route("/graphql", gql([suite(newest)]));
  const summary = [];
  await apply(api, { summary });
  assert.match(summary[0], /still in progress or queued/);
  assert.deepEqual(api.reruns(), []);
});

for (const [outcome, age, shouldRerun] of [
  ["failure", 1, true],
  ["success", 1, false],
  ["success", 4, true],
]) {
  test(`last test ${outcome} at ${age}h ${shouldRerun ? "reruns only the newest push" : "waits"}`, async () => {
    const newest = run(3, 0);
    const middle = run(2, 0.5);
    const tested = run(1, age, { conclusion: outcome });
    const api = scenario([newest, middle, tested])
      .route(
        "/graphql",
        gql([suite(newest)]),
        gql([
          suite(newest),
          suite(middle),
          suite(tested, [job(tested, "tests", tested.id, { conclusion: outcome.toUpperCase() })]),
        ])
      )
      .route(runPath(3) + "/rerun", {});
    api.coverage = (tips) => new Set(tips);
    await apply(api);
    assert.deepEqual(api.reruns(), shouldRerun ? [runPath(3) + "/rerun"] : []);
  });
}

test("shifted run pages are discarded and restarted from the first page", async () => {
  const first = runList();
  const next = first + "&page=2";
  const [three, two, one] = [run(3, 0), run(2, 1), run(1, 2)];
  const page = (rows) =>
    response(list("workflow_runs", rows, 3), {
      headers: { Link: `<${origin}${root}${next}>; rel="next"` },
    });
  const api = new ScriptedGitHub()
    .route(first, page([two]), page([three, two]))
    .route(next, list("workflow_runs", [two, one], 3), list("workflow_runs", [one], 3));
  assert.deepEqual(
    (await api.runs(1, "main")).map((row) => row.id),
    [3, 2, 1]
  );
  assert.deepEqual(
    api.requests.map(([, path]) => path),
    [first, next, first, next].map(relative)
  );
});

test("dropped response bodies and HTTP 503 retry a read; an unknown rerun write is not repeated", async () => {
  const cutBody = new ReadableStream({
    start(controller) {
      controller.error(new TypeError("body cut"));
    },
  });
  const row = run(3, 0);
  const rerun = runPath(row.id) + "/rerun";
  const api = new ScriptedGitHub()
    .route(
      workflowList,
      new Response(cutBody),
      new Response(null, { status: 503 }),
      list("workflows", [{ id: 1, name: "Tests" }])
    )
    .route(rerun, new TypeError("connection dropped after delivery"), {});
  assert.deepEqual(await api.workflows(), [{ id: 1, name: "Tests" }]);
  assert.deepEqual(api.pauses, [1, 2]);
  await assert.rejects(api.rerun(row), /outcome is unknown/);
  assert.deepEqual(api.reruns(), [rerun]);
});

test("runner writes the machine-readable PR decision without GitHub credentials", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cadence-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const event = join(directory, "event.json");
  const output = join(directory, "github-output");
  writeFileSync(
    event,
    JSON.stringify({
      action: "synchronize",
      pull_request: { labels: [{ name: "Run-CI-Tests" }], user: { login: "contributor" } },
    })
  );
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./cadence.mjs", import.meta.url))],
    {
      env: {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_STEP_SUMMARY: join(directory, "summary"),
        INPUT_OPERATION: "decide",
        INPUT_POST_MERGE_CI: "invalid-push-only-setting",
      },
      encoding: "utf8",
    }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, "utf8"), "run_ci=true\n");
});

test("a failed rerun of the covered head uses exact attempt evidence and does not read full history", async () => {
  const row = run(3, 6, { run_attempt: 2, conclusion: "failure" });
  const api = scenario([row])
    .route(runPath(3), row)
    .route("/graphql", gql([suite(row, [job(row, "tests", 31, { conclusion: "FAILURE" })])]))
    .route(attemptPath(row), row)
    .route(
      exactJobs(row),
      list("jobs", [
        {
          id: 31,
          name: "tests",
          status: "completed",
          conclusion: "failure",
          started_at: row.run_started_at,
        },
      ])
    );
  const summary = [];
  await apply(api, { summary });
  assert.match(summary[0], /already has test coverage/);
  assert.ok(api.requests.some(([, path]) => path === relative(exactJobs(row))));
  assert.ok(!api.requests.some(([, path]) => path === relative(runList())));
  assert.deepEqual(api.reruns(), []);
});

test("new attempt discovered after the list refresh cannot inherit tests from cancelled attempts", async () => {
  const listed = run(3, 20);
  const refreshed = {
    ...listed,
    run_attempt: 2,
    conclusion: "cancelled",
    run_started_at: clock(1),
  };
  const api = scenario([listed])
    .route(runPath(3), refreshed)
    .route("/graphql", gql([suite(refreshed, [job(listed)])]))
    .route(attemptPath(refreshed), refreshed)
    .route(attemptPath(refreshed, 1), { ...listed, conclusion: "cancelled" })
    .route(runPath(3) + "/rerun", {});
  await apply(api);
  for (const number of [1, 2]) {
    assert.ok(api.requests.some(([, path]) => path === relative(attemptPath(refreshed, number))));
  }
  assert.deepEqual(api.reruns(), [runPath(3) + "/rerun"]);
});

test("exact attempt becoming active blocks a rerun despite completed list and suite records", async () => {
  const newest = run(3, 0);
  const tested = run(1, 8, { run_attempt: 2, conclusion: "failure" });
  const active = { ...tested, status: "in_progress", conclusion: null, run_started_at: clock(1) };
  const api = scenario([newest, tested])
    .route("/graphql", gql([suite(newest)]), gql([suite(newest), suite(tested, [job(tested)])]))
    .route(attemptPath(tested), active)
    .route(
      exactJobs(tested),
      list("jobs", [
        {
          id: 11,
          name: "tests",
          started_at: active.run_started_at,
          status: "in_progress",
          conclusion: null,
        },
      ])
    );
  const summary = [];
  await apply(api, { summary });
  assert.match(summary[0], /became active during history discovery/);
  assert.deepEqual(api.reruns(), []);
});

test("passing test on the second check page survives a cancelled rerun", async () => {
  const row = run(3, 20, { run_attempt: 2, conclusion: "cancelled" });
  const past = { ...row, run_attempt: 1, conclusion: "success", run_started_at: clock(5) };
  const first = suite(
    row,
    Array.from({ length: 100 }, (_, index) =>
      job(row, "tests", 100 + index, { conclusion: "SKIPPED" })
    ),
    { hasNextPage: true, endCursor: "page-2" },
    101
  );
  const second = suite(row, [job(past, "tests", 200)], undefined, 101);
  const api = scenario([row])
    .route("/graphql", gql([first]), (options) => {
      assert.match(JSON.parse(options.body).query, /after:"page-2"/);
      return { data: { s0: second } };
    })
    .route(attemptPath(row), row)
    .route(attemptPath(row, 1), past)
    .route(
      exactJobs(row, 1),
      list("jobs", [
        {
          id: 200,
          name: "tests",
          status: "completed",
          conclusion: "success",
          started_at: past.run_started_at,
        },
      ])
    );
  const summary = [];
  await apply(api, { summary });
  assert.match(summary[0], /already has test coverage/);
  assert.deepEqual(api.reruns(), []);
});

test("rerun conflicts defer only after a read confirms progress on the same run", async () => {
  const row = run(3, 1, { run_attempt: 2 });
  const rerun = runPath(3) + "/rerun";
  for (const [status, current, deferred] of [
    [409, { ...row, status: "in_progress" }, true],
    [422, { ...row, run_attempt: 3 }, true],
    [409, { ...row, id: 4, status: "in_progress" }, false],
    [422, row, false],
  ]) {
    const api = new ScriptedGitHub()
      .route(rerun, new Response(null, { status }))
      .route(runPath(3), current);
    if (deferred) assert.equal(await api.rerun(row), false);
    else await assert.rejects(api.rerun(row), { code: status });
    assert.deepEqual(api.requests, [
      ["POST", relative(rerun)],
      ["GET", relative(runPath(3))],
    ]);
  }
});

test("canonical pagination accepts the repository ID only after verifying it", async () => {
  for (const canonicalId of [123, 456]) {
    const next = `/repositories/${canonicalId}/actions/workflows?per_page=100&page=2`;
    const first = response(list("workflows", [{ id: 1 }], 2), {
      headers: { Link: `<${origin}${next}>; rel="next"` },
    });
    const api = new ScriptedGitHub()
      .route(workflowList, first)
      .route("", { id: 123 })
      .route(next, list("workflows", [{ id: 2 }], 2));
    if (canonicalId === 123) assert.deepEqual(await api.workflows(), [{ id: 1 }, { id: 2 }]);
    else await assert.rejects(api.workflows(), /left the repository API/);
    assert.deepEqual(
      api.requests.map(([, path]) => path),
      [relative(workflowList), root, ...(canonicalId === 123 ? [next] : [])]
    );
  }
});

test("the 1,000-result cap keeps equal-timestamp boundary runs and proceeds into older history", async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => run(i + 1, i / 10));
  const boundary = rows.at(-1).created_at;
  const tied = run(1001, 99.9);
  const older = run(1002, 101);
  const api = new ScriptedGitHub();
  for (let page = 1; page <= 10; page++) {
    const path = runList() + (page === 1 ? "" : "&page=" + page);
    const headers =
      page < 10 ? { Link: `<${origin}${root}${runList()}&page=${page + 1}>; rel="next"` } : {};
    api.route(
      path,
      response(list("workflow_runs", rows.slice((page - 1) * 100, page * 100), 1002), { headers })
    );
  }
  for (const [created, extras] of [
    [boundary, [rows.at(-1), tied]],
    ["<" + boundary, [older]],
  ]) {
    const params = new URLSearchParams({ event: "push", branch: "main", created, per_page: "100" });
    api.route("/actions/workflows/1/runs?" + params, list("workflow_runs", extras));
  }
  const actual = await api.runs(1, "main");
  assert.equal(actual.length, 1002);
  assert.deepEqual(
    actual.slice(-3).map((row) => row.id),
    [1001, 1000, 1002]
  );
});

test("one local Git snapshot proves ancestry but not a newer divergent push", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cadence-history-"));
  const git = (args, input) => {
    const result = spawnSync("git", ["-C", directory, ...args], {
      input,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  git(["init", "--bare"]);
  git(["config", "uploadpack.allowFilter", "true"]);
  const marks = join(directory, "marks");
  const commit = (branch, mark, message, rest) =>
    [
      "commit refs/heads/" + branch,
      "mark :" + mark,
      "committer Cadence Fixture <cadence@example.invalid> 946771200 +0000",
      "data " + message.length,
      message,
      ...rest,
      "",
    ].join("\n") + "\n";
  git(
    ["fast-import", "--quiet", "--export-marks=" + marks],
    [
      commit("tested", 1, "parent", ["M 100644 inline fixture", "data 7", "fixture"]),
      commit("tested", 2, "tested", []),
      commit("divergent", 3, "divergent", ["M 100644 inline fixture", "data 7", "fixture"]),
    ].join("")
  );
  const [parent, tested, divergent] = readFileSync(marks, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(" ")[1]);

  const api = new ScriptedGitHub();
  api.gitUrl = pathToFileURL(directory).href;
  t.after(() => api.close());
  const commits = api.coverage([tested]);
  assert.deepEqual(commits, new Set([tested, parent]));
  assert.ok(!commits.has(divergent));
  api.close();
  assert.ok(!existsSync(api.gitDirectory));
});

test("PR admission uses the author, not the event sender, and ignores unrelated labels", async (t) => {
  t.mock.method(console, "log", () => {});
  const actor = { login: "approved" };
  const settings = { "review-exempt-authors": "approved" };
  const pull = {
    action: "synchronize",
    sender: actor,
    pull_request: { labels: [], user: { login: "other" } },
  };
  const pr = async (event) => {
    const summary = [];
    const result = await execute(
      settings,
      { GITHUB_EVENT_NAME: "pull_request" },
      event,
      {},
      now,
      (line) => summary.push(line)
    );
    return [result, summary.length];
  };
  assert.deepEqual(await pr(pull), [false, 1]);
  assert.deepEqual(await pr({ ...pull, pull_request: { ...pull.pull_request, user: actor } }), [
    true,
    0,
  ]);
  assert.deepEqual(
    await pr({
      ...pull,
      action: "labeled",
      label: { name: "unrelated" },
      pull_request: { ...pull.pull_request, labels: [{ name: "run-ci-tests" }] },
    }),
    [false, 0]
  );
});

test("push reruns in interval mode start jobs without fetching history", async () => {
  const api = new ScriptedGitHub();
  assert.equal(
    await apply(api, { inputs: { operation: "decide" }, env: { GITHUB_RUN_ATTEMPT: "2" } }),
    true
  );
  assert.deepEqual(api.requests, []);
  await assert.rejects(
    apply(api, { inputs: { operation: "check", "test-workflows": "  \n " } }),
    /explicitly list/
  );
  assert.deepEqual(api.requests, []);
});

test("workflow coverage stays separate and skipped, unstarted, and excluded jobs do not count", async () => {
  const first = run(3, 0);
  const second = run(4, 0, { head_sha: first.head_sha, workflow_id: 2 });
  const noTests = suite(first, [
    job(first, "post-merge-config", 31),
    job(first, "lint", 32),
    job(first, "skipped test", 33, { conclusion: "SKIPPED" }),
    job(first, "unstarted test", 34, { status: "QUEUED", conclusion: null, startedAt: null }),
  ]);
  const api = scenario([first])
    .route(
      workflowList,
      list("workflows", [
        { id: 1, name: "Tests" },
        { id: 2, name: "Other" },
      ])
    )
    .route(runList(2, 1), list("workflow_runs", [second]))
    .route(runPath(4), second)
    .route("/graphql", gql([noTests]), gql([noTests]), gql([suite(second, [job(second)])]))
    .route(runPath(3) + "/rerun", {});
  const summary = [];
  await apply(api, {
    summary,
    inputs: { "test-workflows": "Tests\nOther\nTests", "non-test-jobs": "lint" },
  });
  assert.deepEqual(api.reruns(), [runPath(3) + "/rerun"]);
  assert.equal(summary.length, 2);
  assert.match(summary[0], /^Tests:.*no tested attempt exists/);
  assert.match(summary[1], /^Other:.*already has test coverage/);
});

test("refreshed attempt start takes priority over an earlier failing test", async () => {
  const newest = run(3, 0);
  const failing = run(2, 5, { conclusion: "failure" });
  const stale = run(1, 20);
  const fresh = { ...stale, run_attempt: 2, run_started_at: clock(1) };
  const api = scenario([newest, failing, stale])
    .route(
      "/graphql",
      gql([suite(newest)]),
      gql([suite(newest), suite(failing, [job(failing)]), suite(fresh, [job(fresh)])])
    )
    .route(runPath(1), fresh)
    .route(attemptPath(fresh), fresh)
    .route(
      exactJobs(fresh),
      list("jobs", [
        {
          id: 11,
          name: "tests",
          status: "completed",
          conclusion: "success",
          started_at: fresh.run_started_at,
        },
      ])
    );
  api.coverage = (tips) => new Set(tips);
  const summary = [];
  await apply(api, { summary });
  assert.match(summary[0], /interval has not passed/);
  assert.deepEqual(api.reruns(), []);
});

test("partial GraphQL results and a suite for a different run fail closed", async () => {
  const row = run(3, 1, { conclusion: "cancelled" });
  const next = suite(row);
  next.workflowRun.databaseId = 4;
  for (const [reply, error] of [
    [{ ...gql([suite(row)]), errors: [{ message: "unknown field" }] }, /incomplete check history/],
    [gql([next]), /another workflow run/],
  ]) {
    const api = scenario([row]).route("/graphql", reply);
    await assert.rejects(apply(api), error);
    assert.deepEqual(api.reruns(), []);
  }
});

test("permanent incomplete history and read faults stop after bounded retry attempts", async () => {
  const shifted = new ScriptedGitHub().route(workflowList, list("workflows", [{ id: 1 }], 2));
  await assert.rejects(shifted.workflows(), /ended before all records arrived/);
  assert.equal(shifted.requests.length, 3);

  const down = new ScriptedGitHub().route(workflowList, new TypeError("upstream debug text"));
  await assert.rejects(
    down.workflows(),
    (error) =>
      /failed 3 times \(TypeError\)/.test(error.message) &&
      !error.message.includes("upstream debug text")
  );
  assert.equal(down.requests.length, 3);
  assert.deepEqual(down.pauses, [1, 2]);
});

test("large skipped-only history batches checks and avoids one REST attempt read per run", async () => {
  const rows = Array.from({ length: 1923 }, (_, i) => run(1923 - i, i / 100));
  const bySuite = new Map(rows.map((row) => [row.check_suite_node_id, row]));
  const api = scenario(rows)
    .route(runPath(1923) + "/rerun", {})
    .route("/graphql", (options) => {
      const query = JSON.parse(options.body).query;
      const batch = JSON.parse(query.match(/nodes\(ids:(\[[^\]]+\])/)[1]);
      return gql(batch.map((key) => suite(bySuite.get(key))));
    });
  const boundary = rows[999].created_at;
  function routeWindow(base, window, total) {
    for (let i = 0; i < window.length; i += 100) {
      const page = i / 100 + 1;
      const path = base + (page > 1 ? "&page=" + page : "");
      const headers =
        i + 100 < window.length
          ? { Link: `<${origin}${root}${base}&page=${page + 1}>; rel="next"` }
          : {};
      api.route(path, () =>
        response(list("workflow_runs", window.slice(i, i + 100), total), { headers })
      );
    }
  }
  function windowPath(created) {
    return (
      "/actions/workflows/1/runs?" +
      new URLSearchParams({ event: "push", branch: "main", created, per_page: "100" })
    );
  }
  routeWindow(runList(), rows.slice(0, 1000), 1923);
  routeWindow(windowPath(boundary), [rows[999]], 1);
  routeWindow(windowPath("<" + boundary), rows.slice(1000), 923);
  await apply(api);
  assert.deepEqual(api.reruns(), [runPath(1923) + "/rerun"]);
  assert.ok(!api.requests.some(([, path]) => path.includes("/attempts/")));
  assert.ok(api.requests.filter(([, path]) => path === "/graphql").length <= 100);
});
