import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { GitHub, isObject, positiveId } from "../lib/github-api.mjs";
import {
  CensusError,
  jsonFile,
  priorCensus,
  reportSlug,
  suitePlanUnits,
  writeSuitePlanRecords,
} from "./suite-plan.mjs";

class Client extends GitHub {
  label = "agents-census";
}

function environment(env, name) {
  if (!env[name]) throw new CensusError(`${name} is not set`);
  return env[name];
}

function runIdentity(env) {
  return ["GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"].map((name) => {
    const value = Number(environment(env, name));
    if (!positiveId(value)) throw new CensusError(`${name} is not a positive whole number`);
    return value;
  });
}

function jsonInput(env, name, kind, fallback) {
  const label = name.slice("INPUT_".length).toLowerCase().replaceAll("_", "-");
  let value;
  try {
    value = JSON.parse(env[name]?.trim() || fallback);
  } catch {
    throw new CensusError(`${label} is not valid JSON`);
  }
  if (!(kind === "array" ? Array.isArray(value) : isObject(value))) {
    throw new CensusError(`${label} must be a JSON ${kind}`);
  }
  return value;
}

function headSha(env) {
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    const head = jsonFile(environment(env, "GITHUB_EVENT_PATH"))?.pull_request?.head?.sha;
    if (typeof head !== "string" || !head)
      throw new CensusError("the pull_request event has no head SHA");
    return head;
  }
  return environment(env, "GITHUB_SHA");
}

function matchesIdentity(job, runId, attempt, head) {
  return (
    job.run_id === runId &&
    job.head_sha === head &&
    positiveId(job.run_attempt) &&
    job.run_attempt <= attempt
  );
}

function attemptJobs(rows, { runId, attempt, head, needs, jobIds, currentJob, reportJob }) {
  if (!rows.some((job) => job.name === reportJob)) {
    throw new CensusError(
      `report-job ${JSON.stringify(reportJob)} matches no job of this run; name the job's display name exactly`
    );
  }
  const jobs = [];
  for (let job of rows) {
    if (!matchesIdentity(job, runId, attempt, head))
      throw new CensusError("job identity differs from this run");
    if (job.run_attempt !== attempt) continue;
    if (typeof job.name !== "string") throw new CensusError("job display name is missing");
    const match = Object.entries(jobIds).find(
      ([key]) => job.name === key || (job.name.startsWith(key + " (") && job.name.endsWith(")"))
    );
    if (match && job.conclusion == null) {
      const [, id] = match;
      const need = Object.hasOwn(needs, id) ? needs[id] : null;
      if (!isObject(need) || typeof need.result !== "string") {
        throw new CensusError(
          `job-ids maps ${JSON.stringify(job.name)} to ${JSON.stringify(id)}, which needs does not list`
        );
      }
      job = { ...job, conclusion: need.result };
    }
    jobs.push(job);
  }
  if (!jobs.some((job) => job.name === currentJob)) {
    throw new CensusError(
      `current census job ${JSON.stringify(currentJob)} is missing from this attempt`
    );
  }
  return jobs;
}

async function refreshIncompleteJob(api, job, terminalJob, env) {
  try {
    const listed = terminalJob(job, env);
    if (listed.conclusion) return listed;
  } catch {
    // GitHub's exact job record can be newer than the attempt list.
  }
  const exact = await api.get(`/actions/jobs/${job.id}`);
  const identity = [
    "id",
    "name",
    "run_id",
    "run_attempt",
    "head_sha",
    "workflow_name",
    "run_url",
    "url",
    "html_url",
  ];
  if (!isObject(exact) || identity.some((key) => exact[key] !== job[key])) {
    throw new CensusError(`conflicting exact job identity: ${job.name}`);
  }
  const terminal = terminalJob(exact, env);
  if (!terminal.conclusion) throw new CensusError(`exact job has no completed result: ${job.name}`);
  return terminal;
}

async function suitePlanJobs(
  api,
  rows,
  current,
  { runId, attempt, head, currentJob, env, terminalJob }
) {
  const currentNames = new Set(current.map((job) => job.name));
  const earlier = new Map(
    rows
      .toSorted((a, b) => a.run_attempt - b.run_attempt)
      .filter((job) => !currentNames.has(job.name))
      .map((job) => [job.name, job])
  );
  const refresh = (job) => refreshIncompleteJob(api, job, terminalJob, env);
  const restored = [];
  for (const job of [...current, ...earlier.values()])
    restored.push(job.name === currentJob ? job : await refresh(job));
  const execution = ["name", "status", "conclusion", "started_at", "completed_at", "steps"];
  const pending = new Map(
    restored
      .slice(0, current.length)
      .map((job, index) => [index, job])
      .filter(
        ([, job]) =>
          job.status === "completed" &&
          job.conclusion === "success" &&
          execution.every((key) => job[key] && (!Array.isArray(job[key]) || job[key].length))
      )
  );

  // GitHub can give a copied successful execution a new job ID on a failed-jobs rerun.
  for (let older = 1; older < attempt && pending.size; older++) {
    const [previous] = await api.pages(`/actions/runs/${runId}/attempts/${older}/jobs`, "jobs");
    const candidates = [];
    for (const job of previous) {
      if (
        matchesIdentity(job, runId, older, head) &&
        [...pending.values()].some(
          (row) => row.name === job.name && row.started_at === job.started_at
        )
      ) {
        candidates.push(await refresh(job));
      }
    }
    for (const [index, job] of pending) {
      const matching = candidates.filter((row) =>
        execution.every((key) => isDeepStrictEqual(row[key], job[key]))
      );
      if (matching.length > 1)
        throw new CensusError(`ambiguous carried execution for ${JSON.stringify(job.name)}`);
      if (matching.length) {
        restored[index] = matching[0];
        pending.delete(index);
      }
    }
  }
  return restored;
}

async function suitePlanDownloads(api, runId, artifact, carried) {
  const [artifacts] = await api.pages(`/actions/runs/${runId}/artifacts`, "artifacts");
  const active = artifacts.filter((row) => !row.expired);
  const reports = active.filter((row) => artifact && row.name === artifact);
  if (reports.length > 1)
    throw new CensusError(`multiple artifacts named ${JSON.stringify(artifact)}`);
  const outputs = reports.length ? { "suite-plan-artifact-id": reports[0].id } : {};
  if (carried) {
    const prior = active
      .filter((row) => String(row.name ?? "").startsWith("ci-census-"))
      .map((row) => row.id);
    if (prior.length) outputs["prior-census-ids"] = prior.join(",");
  }
  return outputs;
}

export async function jobs(env, api, { terminalJob }) {
  const [runId, attempt] = runIdentity(env);
  const jobIds = jsonInput(env, "INPUT_JOB_IDS", "object", "{}");
  if (Object.values(jobIds).some((value) => typeof value !== "string")) {
    throw new CensusError("job-ids must map job display names to job ids");
  }
  const needs = jsonInput(env, "INPUT_NEEDS", "object", "{}");
  const [rows] = await api.pages(`/actions/runs/${runId}/attempts/${attempt}/jobs`, "jobs");
  const head = headSha(env);
  const reportJob = environment(env, "INPUT_REPORT_JOB");
  const currentJob = env.INPUT_CURRENT_JOB || "CI census";
  const artifact = env.INPUT_REPORT_ARTIFACT ?? "";
  const suitePlan = artifact.startsWith("ci-units-");
  let result = attemptJobs(rows, {
    runId,
    attempt,
    head,
    needs,
    jobIds: suitePlan ? {} : jobIds,
    currentJob,
    reportJob,
  });
  let outputs = {};
  if (suitePlan) {
    result = await suitePlanJobs(api, rows, result, {
      runId,
      attempt,
      head,
      currentJob,
      env,
      terminalJob,
    });
    const reports = result.filter((job) => job.name === reportJob);
    if (reports.length !== 1)
      throw new CensusError(`expected one job named ${JSON.stringify(reportJob)}`);
    const [report] = reports;
    const prefix = `ci-units-${reportSlug(reportJob)}-`;
    const original = prefix + report.run_attempt;
    if (![prefix + attempt, original].includes(artifact)) {
      throw new CensusError(
        `report-artifact must name the ci-units artifact for ${JSON.stringify(reportJob)}`
      );
    }
    const carried = result.some((job) => job.run_attempt < attempt && job.conclusion !== "skipped");
    const required = report.conclusion !== "skipped" ? original : null;
    if (required || carried) outputs = await suitePlanDownloads(api, runId, required, carried);
  } else if (artifact) {
    outputs["legacy-report"] = "true";
  }
  const directory = environment(env, "CENSUS_DIR");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "jobs.json"), JSON.stringify(result, null, 2) + "\n");
  const entries = Object.entries(outputs);
  if (entries.length) {
    appendFileSync(
      environment(env, "GITHUB_OUTPUT"),
      entries.map(([key, value]) => `${key}=${value}\n`).join("")
    );
  }
  console.log(`Recorded ${result.length} jobs for attempt ${attempt}`);
}

async function testedMergeBase(env, api) {
  const merge = environment(env, "GITHUB_SHA");
  const commit = await api.get(`/commits/${merge}`);
  const parents = commit?.parents;
  const base = parents?.[0]?.sha;
  if (
    !Array.isArray(parents) ||
    parents.length !== 2 ||
    parents[1]?.sha !== headSha(env) ||
    typeof base !== "string" ||
    !/^[0-9a-f]{40}$(?![\s\S])/.test(base)
  ) {
    throw new CensusError(`pull request commit ${merge} does not identify the tested base`);
  }
  return base;
}

export async function workflow(input, api, writer) {
  const env = { ...input };
  delete env.OPENCLAW_CI_TESTED_BASE;
  const [runId, attempt] = runIdentity(env);
  const directory = environment(env, "CENSUS_DIR");
  const jobsPath = join(directory, "jobs.json");
  const reports = join(directory, "reports");
  const output = join(directory, "ci-census");
  const recorded = jsonFile(jobsPath);
  const head = headSha(env);
  if (
    !Array.isArray(recorded) ||
    recorded.some((job) => !isObject(job) || !matchesIdentity(job, runId, attempt, head))
  ) {
    throw new CensusError("job identity differs from this run");
  }
  const reportJob = environment(env, "INPUT_REPORT_JOB");
  const currentJob = env.INPUT_CURRENT_JOB || "CI census";
  const selections = jsonInput(env, "INPUT_EXPECTED_UNITS", "array", "[]");
  if (selections.some((value) => typeof value !== "string" || !value)) {
    throw new CensusError("expected-units must be a JSON array of unit names");
  }
  const requireSelection = (env.INPUT_REQUIRE_SELECTION || "false").trim().toLowerCase();
  if (!["true", "false"].includes(requireSelection)) {
    throw new CensusError(
      `require-selection must be true or false, not ${JSON.stringify(requireSelection)}`
    );
  }
  const report = recorded.find((job) => job.name === reportJob);
  const suitePlan = (env.INPUT_REPORT_ARTIFACT ?? "").startsWith("ci-units-");
  if (
    (suitePlan && !report) ||
    !recorded.some((job) => job.name === currentJob && job.run_attempt === attempt)
  ) {
    throw new CensusError("required job is missing from the recorded jobs");
  }
  if (
    requireSelection === "true" &&
    env.GITHUB_EVENT_NAME === "pull_request" &&
    !env.INPUT_EXPECTED_UNITS?.trim() &&
    report?.conclusion === "success"
  ) {
    throw new CensusError(`successful ${reportJob} has no census selection`);
  }
  if (env.INPUT_TESTED_BASE?.trim() && report && report.conclusion !== "skipped")
    env.OPENCLAW_CI_TESTED_BASE = env.INPUT_TESTED_BASE.trim();
  if (suitePlan) {
    if (env.GITHUB_EVENT_NAME === "pull_request" && !env.OPENCLAW_CI_TESTED_BASE) {
      env.OPENCLAW_CI_TESTED_BASE = await testedMergeBase(env, api);
    }
    const pending = recorded.filter(
      (job) =>
        job.run_attempt === attempt ||
        job.conclusion === "skipped" ||
        !priorCensus(directory, job, env, report)
    );
    const units = pending.includes(report)
      ? suitePlanUnits(reports, report, env.REPORT_DOWNLOAD_OUTCOME)
      : [];
    writeSuitePlanRecords(
      pending,
      report,
      units,
      selections,
      currentJob,
      env,
      output,
      writer.writeCiCensus
    );
  } else {
    const code = writer.main(
      [
        "workflow",
        "--jobs-file",
        jobsPath,
        "--report-dir",
        reports,
        "--report-job",
        reportJob,
        "--current-job",
        currentJob,
        "--output-dir",
        output,
        ...selections.flatMap((unit) => ["--expected-unit", unit]),
      ],
      env
    );
    if (code !== 0) throw new CensusError(`ci-census workflow exited ${code}`);
  }
}

async function main(argv, env) {
  const commands = new Map([
    ["jobs", jobs],
    ["workflow", workflow],
  ]);
  if (argv.length !== 1 || !commands.has(argv[0])) {
    console.error("usage: census.mjs {jobs|workflow}");
    return 2;
  }
  const api = new Client(
    env.GITHUB_API_URL ?? "https://api.github.com",
    environment(env, "GITHUB_REPOSITORY"),
    env.INPUT_GITHUB_TOKEN ?? ""
  );
  const writer = await import(
    pathToFileURL(
      resolve(environment(env, "CENSUS_AGENTS"), "packages/openclaw-host/src/ci-census.ts")
    )
  );
  await commands.get(argv[0])(env, api, writer);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error("::error title=agents-census::" + error.message.trim().replace(/\s+/g, " "));
    process.exitCode = 1;
  }
}
