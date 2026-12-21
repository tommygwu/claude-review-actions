import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isObject } from "../lib/github-api.mjs";

export class CensusError extends Error {}

export function jsonFile(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function reportSlug(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function matchingFiles(directory, matches) {
  try {
    return readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && matches(entry.name))
      .map((entry) => join(entry.parentPath, entry.name));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

const fullMatch = (pattern, value) => typeof value === "string" && pattern.test(value);
const reportPath = (value) =>
  fullMatch(/^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[^\\]+$(?![\s\S])/s, value);
const matchesArray = (value, validator) => Array.isArray(value) && value.every(validator);
const includesOnly = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));
const distinct = (values) => new Set(values).size === values.length;

function validCase(value) {
  return (
    isObject(value) &&
    Object.keys(value).length === 2 &&
    fullMatch(/^case-sha256:[0-9a-f]{16}$(?![\s\S])/, value.id) &&
    fullMatch(/^[0-9a-f]{64}$(?![\s\S])/, value.digest)
  );
}

function validFile(file) {
  return (
    isObject(file) &&
    includesOnly(file, ["path", "status", "cases"]) &&
    reportPath(file.path) &&
    ["pass", "fail"].includes(file.status) &&
    matchesArray(Object.hasOwn(file, "cases") ? file.cases : [], validCase)
  );
}

function validUnit(unit) {
  if (
    !isObject(unit) ||
    typeof unit.id !== "string" ||
    !unit.id.trim() ||
    !["test", "producer"].includes(unit.kind) ||
    typeof unit.collection_complete !== "boolean" ||
    !includesOnly(unit, [
      "id",
      "kind",
      "status",
      "collection_complete",
      "reason",
      "covers",
      "files",
      "message",
      "runner",
    ]) ||
    (unit.kind === "producer" &&
      ["covers", "files", "runner"].some((key) => Object.hasOwn(unit, key))) ||
    (Object.hasOwn(unit, "runner") &&
      !fullMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$(?![\s\S])/, unit.runner))
  )
    return false;
  const { covers = [], files = [], message = "", reason } = unit;
  if (
    !matchesArray(covers, reportPath) ||
    !matchesArray(files, validFile) ||
    typeof message !== "string" ||
    [...message].length > 500 ||
    (Object.hasOwn(unit, "covers") && !covers.length) ||
    !distinct(covers) ||
    !distinct(files.map((file) => file.path))
  )
    return false;
  switch (unit.status) {
    case "pass":
      return !Object.hasOwn(unit, "reason") && files.every((file) => file.status === "pass");
    case "fail":
      return ["test", "timeout", "infrastructure"].includes(reason);
    case "not-run":
      return (
        !files.length &&
        fullMatch(
          /^(?:timeout|cancelled|infrastructure|skipped:[a-z0-9]+(?:-[a-z0-9]+)*)$(?![\s\S])/,
          reason
        )
      );
    default:
      return false;
  }
}

function validUnits(units) {
  return (
    matchesArray(units, validUnit) && units.length > 0 && distinct(units.map((unit) => unit.id))
  );
}

export function suitePlanUnits(directory, report, outcome) {
  if (report.conclusion === "skipped") return [];
  const files = matchingFiles(
    directory,
    (name) => name.startsWith("ci-units-") && name.endsWith(".json")
  );
  if (outcome === "failure") throw new CensusError("the ci-units artifact download failed");
  if (!files.length && outcome !== "success" && report.conclusion !== "success") return [];
  if (files.length !== 1 || basename(files[0]) !== `ci-units-${reportSlug(report.name)}.json`) {
    throw new CensusError(
      `expected one ci-units report from ${JSON.stringify(report.name)} attempt ${report.run_attempt}`
    );
  }
  let body;
  try {
    body = jsonFile(files[0]);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new CensusError(`malformed ci-units report: ${basename(files[0])}`);
  }
  if (!isObject(body) || !validUnits(body.units) || body.job !== report.name) {
    throw new CensusError(`malformed ci-units report: ${basename(files[0])}`);
  }
  return body.units;
}

function validTimestamp(value) {
  return (
    fullMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$(?![\s\S])/, value) &&
    Number.isFinite(Date.parse(value)) &&
    Number(value.slice(0, 4)) > 0 &&
    new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

export function priorCensus(directory, job, env, report) {
  const filename = `ci-census-${reportSlug(job.name)}-${job.run_attempt}.json`;
  const files = matchingFiles(join(directory, "prior-censuses"), (name) => name === filename);
  if (!files.length) return false;
  if (files.length !== 1) {
    throw new CensusError(
      `multiple prior census files for ${JSON.stringify(job.name)} attempt ${job.run_attempt}`
    );
  }
  const body = jsonFile(files[0]);
  const run = body?.run;
  const identity = {
    repository: env.GITHUB_REPOSITORY,
    run_id: Number(env.GITHUB_RUN_ID),
    run_attempt: job.run_attempt,
    head_sha: env.GITHUB_SHA,
    job: job.name,
    workflow: env.GITHUB_WORKFLOW,
    event: env.GITHUB_EVENT_NAME,
    source: "ci",
  };
  if (env.OPENCLAW_CI_TESTED_BASE) identity.tested_base = env.OPENCLAW_CI_TESTED_BASE;
  if (
    !isObject(run) ||
    Object.entries(identity).some(
      ([key, value]) => !Object.hasOwn(run, key) || run[key] !== value
    ) ||
    !validTimestamp(run.started_at) ||
    !validTimestamp(run.finished_at) ||
    body.schema !== "ci-census" ||
    typeof body.truncated !== "boolean" ||
    !validUnits(body.units)
  ) {
    throw new CensusError(`invalid prior census: ${filename}`);
  }
  const producer = producerUnit(job);
  if (
    job === report &&
    job.conclusion === "success" &&
    producerOnly(body.units, producer) &&
    !producerOnly(
      suitePlanUnits(join(directory, "reports"), job, env.REPORT_DOWNLOAD_OUTCOME),
      producer
    )
  ) {
    throw new CensusError(
      `prior census has only the producer result for ${JSON.stringify(job.name)}`
    );
  }
  return true;
}

function producerOnly(units, producer) {
  return (
    units.length === 1 &&
    Object.keys(units[0]).length === Object.keys(producer).length &&
    Object.entries(producer).every(([key, value]) => units[0][key] === value)
  );
}

// oxlint-disable-next-line no-control-regex -- FS, GS, and RS are Unicode line breaks.
const LINE_BREAK = /\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/;
// oxlint-disable-next-line no-control-regex -- strips terminal escapes and control characters from log text.
const TERMINAL_CONTROL = /\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f\x7f]/g;

function sanitize(text) {
  const kept = text
    .split(LINE_BREAK)
    .map((line) => line.replace(TERMINAL_CONTROL, ""))
    .filter((line) => line.trim() && !/^\s*(?:at\s|File ")/.test(line))
    .slice(0, 3)
    .map((line) => line.trim());
  const cleaned = kept
    .join(" ")
    .replace(
      /(?<![\p{L}\p{N}_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|(?:secret|token|password|api[_-]?key)\s*[=:]\s*\S+)/giu,
      "[REDACTED]"
    )
    .replace(/[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu, "[REDACTED_EMAIL]")
    .replace(/(?<![\p{L}\p{N}_.<])(?:\/[\p{L}\p{N}_.@+-]+){2,}\/?/gu, "<path>");
  return [...cleaned].slice(0, 500).join("");
}

function producerUnit(job) {
  const identity = { id: "job", kind: "producer" };
  if (job.conclusion === "success")
    return { ...identity, status: "pass", collection_complete: true };
  if (["failure", "timed_out"].includes(job.conclusion)) {
    const failed = job.steps?.find((step) =>
      ["failure", "timed_out"].includes(step.conclusion)
    )?.name;
    const message = sanitize(failed ? `failed step: ${failed}` : `job concluded ${job.conclusion}`);
    return {
      ...identity,
      status: "fail",
      reason: job.conclusion === "timed_out" ? "timeout" : "test",
      collection_complete: true,
      message,
    };
  }
  return {
    ...identity,
    status: "not-run",
    reason: job.conclusion === "cancelled" ? "cancelled" : "infrastructure",
    collection_complete: false,
  };
}

function suitePlanJobUnits(units, producer) {
  if (!units.length) return [producer];
  if (
    producer.status === "pass" ||
    (producer.status === "fail" && units.some((unit) => unit.status === "fail"))
  )
    return units;
  const used = new Set(units.map((unit) => unit.id));
  let id = producer.id;
  for (let index = 1; used.has(id); index++) id = `${producer.id}:${index}`;
  return [...units, { ...producer, id }];
}

function timestamp(value) {
  return new Date(value || Date.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function censusFor(job, units, env) {
  const run = {
    repository: env.GITHUB_REPOSITORY,
    workflow: env.GITHUB_WORKFLOW,
    head_sha: env.GITHUB_SHA,
    source: "ci",
    job: job.name,
    started_at: timestamp(job.started_at || job.created_at),
    finished_at: timestamp(job.completed_at),
    run_id: Number(env.GITHUB_RUN_ID),
    run_attempt: job.run_attempt,
    event: env.GITHUB_EVENT_NAME,
  };
  if (env.OPENCLAW_CI_TESTED_BASE) run.tested_base = env.OPENCLAW_CI_TESTED_BASE;
  return { schema: "ci-census", run, units, truncated: false };
}

export function writeSuitePlanRecords(
  jobs,
  report,
  units,
  expected,
  currentJob,
  env,
  output,
  { ciFileName, writeCensus }
) {
  const selected = jobs.filter((job) => job.conclusion !== "skipped");
  const names = selected.map((job) => `${reportSlug(job.name)}:${job.run_attempt}`);
  if (selected.some((job) => !reportSlug(job.name)) || !distinct(names)) {
    throw new CensusError("jobs have invalid or colliding census output identities");
  }
  for (const job of selected) {
    const producer = producerUnit(
      job.name === currentJob ? { ...job, conclusion: "success" } : job
    );
    const census = censusFor(
      job,
      job === report ? suitePlanJobUnits(units, producer) : [producer],
      env
    );
    if (job === report) {
      const expectedIds = new Set(expected);
      census.truncated =
        expectedIds.size > 0 &&
        (units.length !== expectedIds.size || units.some((unit) => !expectedIds.has(unit.id)));
    }
    console.log(writeCensus(census, join(output, ciFileName(job.name, job.run_attempt))));
  }
}
