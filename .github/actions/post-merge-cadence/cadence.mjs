import { appendFileSync, readFileSync } from "node:fs";
import { isObject, positiveId } from "../../../lib/github-api.mjs";
import { CHECK_SUITE_BATCH_SIZE, checkState, GitHub, timestamp } from "./github.mjs";

const CADENCES = ["every-merge", "newest-merge", "interval"];
const RUN_CI_TESTS_LABEL = "run-ci-tests";
const HOUR = 60 * 60 * 1000;

// oxlint-disable-next-line no-control-regex -- FS, GS, and RS are Unicode line breaks.
const LINE_BREAK = /\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/;

function names(value = "") {
  return [
    ...new Set(
      value
        .split(LINE_BREAK)
        .map((line) => line.trim())
        .filter(Boolean)
    ),
  ];
}

const byStart = (a, b) => timestamp(b.run_started_at) - timestamp(a.run_started_at);

class History {
  checks = new Map();
  changedAttempts = new Set();
  testedCache = new Map();
  tips = new Set();
  testedShas = new Set();
  ancestry = new Set();
  loadedTipCount = 0;
  coverageComplete = false;

  constructor(api, runs, excluded) {
    this.api = api;
    this.runs = runs;
    this.excluded = new Set(["post-merge-config", ...excluded]);
  }

  active() {
    return this.runs.some((run) => run.status !== "completed");
  }

  async loadChecks(target) {
    const ordered = this.runs.toSorted(byStart);
    const start = ordered.findIndex((row) => row.id === target.id);
    const batch = ordered
      .slice(start)
      .filter(
        (row) =>
          !this.checks.has(row.id) &&
          (row.id === target.id ||
            (!this.testedShas.has(row.head_sha) && !this.ancestry.has(row.head_sha)))
      )
      .slice(0, CHECK_SUITE_BATCH_SIZE);
    for (const [id, record] of await this.api.checks(batch)) this.checks.set(id, record);
    for (const run of batch) {
      const record = this.checks.get(run.id);
      const [attempt, status, conclusion] = record.snapshot;
      if (attempt !== Number(run.run_attempt)) {
        const current = await this.api.run(run.id);
        if (
          current.id !== run.id ||
          current.check_suite_node_id !== run.check_suite_node_id ||
          current.head_sha !== run.head_sha ||
          !positiveId(Number(current.run_attempt)) ||
          Number(current.run_attempt) < attempt
        ) {
          throw new Error("GitHub run changed identity during check discovery");
        }
        Object.assign(run, current);
        this.changedAttempts.add(run.id);
      } else if (attempt === 1) {
        Object.assign(run, { status, conclusion });
      }
      if (this.changedAttempts.has(run.id)) continue;
      const positive = [...record.jobs.values()].some((job) => this.testJob(job));
      if (!positive || Number(run.run_attempt) === 1) {
        const tested = positive && run.conclusion !== "cancelled" ? run : null;
        this.testedCache.set(run.id, tested);
        if (tested) this.testedShas.add(run.head_sha);
      }
    }
  }

  async tested(run) {
    if (!this.checks.has(run.id)) await this.loadChecks(run);
    if (!this.testedCache.has(run.id)) {
      let tested = null;
      const latestAttempt = Number(run.run_attempt);
      if (!positiveId(latestAttempt))
        throw new Error("GitHub returned an invalid workflow attempt number");
      for (let number = latestAttempt; number > 0; number--) {
        const attempt = await this.api.attempt(run.id, number);
        if (!isObject(attempt) || attempt.id !== run.id || attempt.run_attempt !== number) {
          throw new Error("GitHub returned a mismatched workflow attempt");
        }
        const [status, conclusion] = checkState(attempt);
        Object.assign(attempt, { status, conclusion });
        if (number === latestAttempt) {
          timestamp(attempt.run_started_at);
          Object.assign(run, { status, conclusion, run_started_at: attempt.run_started_at });
        }
        if (conclusion === "cancelled") continue;
        if ((await this.api.jobs(run.id, number)).some((job) => this.testJob(job))) {
          tested = attempt;
          break;
        }
      }
      this.testedCache.set(run.id, tested);
    }
    const tested = this.testedCache.get(run.id);
    if (tested) this.addCoverage(run.head_sha);
    return tested;
  }

  testJob(job) {
    return (
      !this.excluded.has(job.name) &&
      job.conclusion !== "skipped" &&
      job.started_at &&
      ["in_progress", "completed"].includes(job.status)
    );
  }

  async isCovered(sha) {
    if (this.testedShas.has(sha) || this.ancestry.has(sha)) return true;
    await this.loadAncestry();
    if (this.ancestry.has(sha)) return true;
    if (!this.coverageComplete) {
      for (const run of this.runs) {
        if (!this.ancestry.has(run.head_sha) && (await this.tested(run))) await this.loadAncestry();
      }
      this.coverageComplete = true;
    }
    return this.testedShas.has(sha) || this.ancestry.has(sha);
  }

  addCoverage(sha) {
    this.tips.add(sha);
    this.testedShas.add(sha);
  }

  async loadAncestry() {
    if (this.tips.size !== this.loadedTipCount) {
      this.ancestry = this.ancestry.union(await this.api.coverage(this.tips));
      this.loadedTipCount = this.tips.size;
    }
  }

  async latestTested() {
    while (true) {
      let latest = null;
      let reordered = false;
      for (const run of this.runs.toSorted(byStart)) {
        if (latest && byStart(run, latest) > 0) return latest;
        if (!this.checks.has(run.id)) {
          await this.loadChecks(run);
          reordered = true;
          break;
        }
        const tested = await this.tested(run);
        if (tested && (!latest || byStart(tested, latest) < 0)) latest = tested;
      }
      if (!reordered) return latest;
    }
  }

  async uncovered(currentId, currentCreated) {
    await this.latestTested();
    const arrivals = new Map();
    for (const run of this.runs) {
      const created = timestamp(run.created_at);
      if (run.id !== currentId && created <= currentCreated) {
        arrivals.set(run.head_sha, Math.min(arrivals.get(run.head_sha) ?? created, created));
      }
    }
    const uncovered = new Map();
    for (const [sha, created] of arrivals) {
      if (!(await this.isCovered(sha))) uncovered.set(sha, created);
    }
    return uncovered;
  }
}

async function newestCovered(api, workflowId, branch, excluded) {
  try {
    const newest = await api.newestRun(workflowId, branch);
    if (!newest || newest.status !== "completed" || newest.conclusion === "cancelled") return false;
    const identity = [
      "id",
      "workflow_id",
      "event",
      "head_branch",
      "head_sha",
      "check_suite_node_id",
      "run_attempt",
      "status",
      "conclusion",
      "created_at",
      "run_started_at",
    ];
    const agrees = (candidate) =>
      candidate &&
      identity.every((key) => Object.hasOwn(newest, key) && candidate[key] === newest[key]);
    const history = new History(api, [{ ...newest }], excluded);
    if (
      !(await history.tested(history.runs[0])) ||
      history.changedAttempts.size ||
      !agrees(history.runs[0])
    )
      return false;
    const current = await api.run(newest.id);
    const latest = await api.newestRun(workflowId, branch);
    return Boolean(agrees(current) && agrees(latest));
  } catch (error) {
    console.error(
      `::warning::post-merge-cadence: covered-head check fell back to full history (${error.name}: ${error.message})`
    );
    return false;
  }
}

async function currentPushCreated(api, currentId, workflowId, branch, sha, attempt) {
  const run = await api.run(currentId);
  const expected = {
    id: currentId,
    workflow_id: workflowId,
    event: "push",
    head_branch: branch,
    head_sha: sha,
    run_attempt: attempt,
  };
  if (!isObject(run) || Object.entries(expected).some(([key, value]) => run[key] !== value)) {
    throw new Error("GitHub returned a mismatched current push run");
  }
  if (typeof run.created_at !== "string")
    throw new Error("GitHub returned an invalid current push creation time");
  return timestamp(run.created_at);
}

function decidePullRequest(inputs, event, summary) {
  if (event.action === "closed") return false;
  if (event.action === "labeled" && event.label.name.toLowerCase() !== RUN_CI_TESTS_LABEL)
    return false;
  if (event.action === "edited" && !Object.hasOwn(event.changes?.base ?? {}, "ref")) return false;
  const pr = event.pull_request;
  if (pr.labels.some((label) => label.name.toLowerCase() === RUN_CI_TESTS_LABEL)) return true;
  if (names(inputs["review-exempt-authors"]).includes(pr.user.login)) return true;
  console.log(
    `::notice title=Heavy gates deferred::Checks are waiting for the ${RUN_CI_TESTS_LABEL} label.`
  );
  summary(`Checks are waiting for the \`${RUN_CI_TESTS_LABEL}\` label.`);
  return false;
}

function inputId(env, field) {
  const id = Number(env[field]);
  if (!positiveId(id)) throw new Error(`${field} must be a positive whole number`);
  return id;
}

export async function execute(inputs, env, event, api, now, summary) {
  const operation = inputs.operation ?? "decide";
  if (!["decide", "check"].includes(operation))
    throw new Error("operation must be decide or check");
  if (operation === "decide") {
    if (!env.GITHUB_EVENT_NAME) throw new Error("GITHUB_EVENT_NAME is missing");
    if (env.GITHUB_EVENT_NAME === "pull_request") return decidePullRequest(inputs, event, summary);
    if (env.GITHUB_EVENT_NAME !== "push") return true;
  }
  const ci = (inputs["post-merge-ci"] ?? "").trim().toLowerCase();
  if (!["true", "false"].includes(ci)) throw new Error("POST_MERGE_CI must be true or false");
  const requested = names(inputs["test-workflows"]);
  let workflows = requested.length ? requested : [env.GITHUB_WORKFLOW];
  if (operation === "check" && ci === "false") {
    for (const workflow of workflows) summary(`${workflow}: no tests; POST_MERGE_CI=false.`);
    return null;
  }
  const cadence = inputs.cadence;
  if (!CADENCES.includes(cadence))
    throw new Error("POST_MERGE_CADENCE must be " + CADENCES.join(", "));
  let interval;
  if (cadence === "interval") {
    const hours = inputs["interval-hours"] ?? "";
    if (
      !/^[0-9]+$(?![\s\S])/.test(hours) ||
      !positiveId(Number(hours)) ||
      Number(hours) >= 24_000_000_000
    ) {
      throw new Error("POST_MERGE_INTERVAL_HOURS must be a positive whole number");
    }
    interval = Number(hours) * HOUR;
  }
  if (ci === "false") {
    summary(`${env.GITHUB_WORKFLOW}: no tests; POST_MERGE_CI=false.`);
    return false;
  }
  if (cadence !== "interval") {
    if (operation === "check") {
      for (const workflow of workflows) summary(`${workflow}: no rerun; cadence is ${cadence}.`);
      return null;
    }
    return true;
  }
  const attempt = operation === "decide" ? inputId(env, "GITHUB_RUN_ATTEMPT") : null;
  if (attempt > 1) return true;
  if (operation === "check" && !requested.length) {
    throw new Error("test-workflows must explicitly list the test workflows for interval check");
  }
  const branch = event.repository.default_branch;
  const excluded = names(inputs["non-test-jobs"]);
  const catalog = await api.workflows();
  if (operation === "decide") {
    workflows = [env.GITHUB_WORKFLOW];
    summary(
      `${workflows[0]}: commit ${env.GITHUB_SHA} is not yet tested; interval attempt 1 skips tests.`
    );
  }
  for (const workflow of workflows) {
    const matches = catalog.filter((row) => row.name === workflow);
    if (matches.length !== 1)
      throw new Error(`Test workflow must match exactly one workflow: ${workflow}`);
    const [{ id: workflowId }] = matches;
    if (operation === "check" && (await newestCovered(api, workflowId, branch, excluded))) {
      summary(`${workflow}: no rerun; newest commit already has test coverage.`);
      continue;
    }
    const history = new History(api, await api.runs(workflowId, branch), excluded);
    if (operation === "decide") {
      const currentId = inputId(env, "GITHUB_RUN_ID");
      const current = history.runs.find((row) => row.id === currentId);
      const created = current
        ? timestamp(current.created_at)
        : await currentPushCreated(api, currentId, workflowId, branch, env.GITHUB_SHA, attempt);
      const arrivals = await history.uncovered(currentId, created);
      if (arrivals.size) {
        const [oldest, arrived] = [...arrivals].sort((a, b) => a[1] - b[1])[0];
        if (now - arrived > interval * 3) {
          const since = new Date(arrived).toISOString().replace(/(?:\.000)?Z$/, "+00:00");
          throw new Error(
            `${workflow}: stopped-test check failed; earlier commit ${oldest} has no test coverage since ${since} (more than three intervals)`
          );
        }
      }
      return false;
    }
    if (!history.runs.length) {
      summary(`${workflow}: no rerun; no default-branch push runs.`);
      continue;
    }
    const [newest] = history.runs;
    if (history.active()) {
      summary(`${workflow}: no rerun; a push run is still in progress or queued.`);
      continue;
    }
    const latest = await history.latestTested();
    if (history.active()) {
      summary(`${workflow}: no rerun; a push run became active during history discovery.`);
      continue;
    }
    if (await history.tested(newest)) history.addCoverage(newest.head_sha);
    const covered = await history.isCovered(newest.head_sha);
    if (history.active()) {
      summary(`${workflow}: no rerun; a push run became active during coverage discovery.`);
      continue;
    }
    if (covered) {
      summary(`${workflow}: no rerun; newest commit already has test coverage.`);
      continue;
    }
    const failed =
      latest &&
      ["failure", "timed_out", "startup_failure", "action_required"].includes(latest.conclusion);
    if (latest && !failed && now - timestamp(latest.run_started_at) < interval) {
      summary(`${workflow}: no rerun; interval has not passed since the last tested attempt.`);
      continue;
    }
    const reason = failed
      ? "last tested attempt failed"
      : latest
        ? "interval is due"
        : "no tested attempt exists";
    if (await api.rerun(newest)) {
      summary(`${workflow}: requested rerun of push run ${newest.id}; ${reason}.`);
    } else {
      summary(
        `${workflow}: deferred rerun; the run became active or its attempt changed; the next check will reevaluate.`
      );
    }
  }
  return operation === "decide" ? false : null;
}

async function main(env) {
  const keys = [
    "operation",
    "post-merge-ci",
    "cadence",
    "interval-hours",
    "test-workflows",
    "non-test-jobs",
    "review-exempt-authors",
  ];
  const inputs = Object.fromEntries(
    keys.map((key) => [key, env["INPUT_" + key.toUpperCase().replaceAll("-", "_")] ?? ""])
  );
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const summary = (message) => {
    console.log(message);
    appendFileSync(env.GITHUB_STEP_SUMMARY, message + "\n");
  };
  const api = new GitHub(
    env.GITHUB_API_URL ?? "https://api.github.com",
    env.GITHUB_REPOSITORY,
    env.INPUT_GITHUB_TOKEN ?? "",
    env.GITHUB_GRAPHQL_URL,
    env.GITHUB_SERVER_URL
  );
  try {
    const result = await execute(inputs, env, event, api, Date.now(), summary);
    if (result !== null) appendFileSync(env.GITHUB_OUTPUT, `run_ci=${result}\n`);
  } finally {
    api.close();
  }
}

if (import.meta.main) {
  try {
    await main(process.env);
  } catch (error) {
    console.error("post-merge-cadence: " + error.message);
    process.exitCode = 1;
  }
}
