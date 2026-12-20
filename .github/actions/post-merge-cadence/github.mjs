import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApiError,
  GitHub as RestClient,
  isObject,
  positiveId,
  query,
} from "../../../lib/github-api.mjs";

const CHECK_STATUSES = new Set([
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
]);
const CHECK_CONCLUSIONS = new Set([
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "success",
  "timed_out",
]);
export const CHECK_SUITE_BATCH_SIZE = 20;

export function timestamp(value) {
  if (typeof value !== "string" || !/(?:[zZ]|[+-]\d{2}:?\d{2})$(?![\s\S])/.test(value)) {
    throw new Error("GitHub timestamp has no timezone");
  }
  const result = Date.parse(value);
  if (!Number.isFinite(result)) throw new Error("GitHub returned an invalid timestamp");
  return result;
}

export function checkState(record) {
  const status = typeof record.status === "string" ? record.status.toLowerCase() : null;
  const conclusion =
    typeof record.conclusion === "string" ? record.conclusion.toLowerCase() : record.conclusion;
  if (
    !CHECK_STATUSES.has(status) ||
    (conclusion !== null && !CHECK_CONCLUSIONS.has(conclusion)) ||
    (status === "completed" && !conclusion)
  ) {
    throw new Error("GitHub returned an invalid check lifecycle");
  }
  return [status, conclusion];
}

function checkSelection(cursor) {
  return (
    "{ ... on CheckSuite { id status conclusion workflowRun { databaseId runAttempt } " +
    `checkRuns(first:100, after:${JSON.stringify(cursor)}, filterBy:{checkType:ALL}) { ` +
    "nodes { name status conclusion startedAt detailsUrl } pageInfo { hasNextPage endCursor } totalCount } } }"
  );
}

export class GitHub extends RestClient {
  label = "post-merge-cadence";
  fetchedTips = new Set();

  constructor(apiUrl, repository, token, graphqlUrl, serverUrl = "https://github.com") {
    super(apiUrl, repository, token, graphqlUrl);
    this.serverUrl = serverUrl.replace(/\/+$/, "");
    this.jobPrefix = `${this.serverUrl}/${repository}/actions/runs/`;
    this.gitUrl = `${this.serverUrl}/${repository}.git`;
  }

  close() {
    if (this.gitDirectory) rmSync(this.gitDirectory, { recursive: true, force: true });
  }

  async workflows() {
    return (await this.pages("/actions/workflows", "workflows"))[0];
  }

  async runs(workflowId, branch) {
    const resource = query(`/actions/workflows/${workflowId}/runs`, { event: "push", branch });
    const result = new Map();
    let bound;
    while (true) {
      const window = bound ? query(resource, { created: `<${bound}` }) : resource;
      const [rows, total] = await this.pages(window, "workflow_runs", { cap: 1000 });
      for (const row of rows) result.set(row.id, row);
      if (total <= 1000) break;
      const oldest = rows.map((row) => row.created_at).sort()[0];
      const [boundary] = await this.pages(query(resource, { created: oldest }), "workflow_runs");
      for (const row of boundary) result.set(row.id, row);
      if (bound && timestamp(oldest) >= timestamp(bound))
        throw new Error("GitHub run history window made no progress");
      bound = oldest;
    }
    return [...result.values()].sort(
      (a, b) => timestamp(b.created_at) - timestamp(a.created_at) || b.id - a.id
    );
  }

  async newestRun(workflowId, branch) {
    const resource = query(`/actions/workflows/${workflowId}/runs`, {
      event: "push",
      branch,
      per_page: 1,
    });
    const data = await this.get(resource);
    if (
      !isObject(data) ||
      !Number.isSafeInteger(data.total_count) ||
      data.total_count < 0 ||
      !Array.isArray(data.workflow_runs) ||
      data.workflow_runs.length !== Math.min(data.total_count, 1)
    ) {
      throw new Error("GitHub returned an invalid newest-run response");
    }
    if (!data.workflow_runs.length) return null;
    const [run] = data.workflow_runs;
    if (
      !isObject(run) ||
      !positiveId(run.id) ||
      run.workflow_id !== workflowId ||
      run.event !== "push" ||
      run.head_branch !== branch ||
      !positiveId(run.run_attempt) ||
      typeof run.check_suite_node_id !== "string" ||
      !run.check_suite_node_id ||
      typeof run.head_sha !== "string" ||
      !/^[0-9a-f]{40}$(?![\s\S])/.test(run.head_sha) ||
      typeof run.created_at !== "string" ||
      typeof run.run_started_at !== "string"
    ) {
      throw new Error("GitHub returned a mismatched newest push run");
    }
    checkState(run);
    timestamp(run.created_at);
    timestamp(run.run_started_at);
    return run;
  }

  attempt(runId, number) {
    return this.get(`/actions/runs/${runId}/attempts/${number}`);
  }

  async jobs(runId, number) {
    return (await this.pages(`/actions/runs/${runId}/attempts/${number}/jobs`, "jobs"))[0];
  }

  run(runId) {
    return this.get(`/actions/runs/${runId}`);
  }

  async checks(runs) {
    const bySuite = new Map(runs.map((run) => [run.check_suite_node_id, run]));
    if (
      bySuite.size !== runs.length ||
      [...bySuite.keys()].some((key) => typeof key !== "string" || !key)
    ) {
      throw new Error("GitHub returned invalid workflow check-suite identities");
    }
    const pending = new Map([...bySuite.keys()].map((key) => [key, null]));
    const cursors = new Map([...bySuite.keys()].map((key) => [key, new Set()]));
    const result = new Map(
      runs.map((run) => [run.id, { jobs: new Map(), snapshot: null, total: null }])
    );
    while (pending.size) {
      const batch = [...pending.keys()].slice(0, CHECK_SUITE_BATCH_SIZE);
      const firstPages = batch.every((key) => pending.get(key) === null);
      const queryText = firstPages
        ? `{ nodes(ids:${JSON.stringify(batch)}) ${checkSelection(null)} }`
        : `{ ${batch.map((key, index) => `s${index}: node(id:${JSON.stringify(key)}) ${checkSelection(pending.get(key))}`).join(" ")} }`;
      const [payload] = await this.request("POST", this.graphqlUrl, { query: queryText });
      if (
        !isObject(payload) ||
        (Array.isArray(payload.errors) ? payload.errors.length : payload.errors) ||
        !isObject(payload.data)
      ) {
        throw new Error("GitHub GraphQL returned incomplete check history");
      }
      const nodes = firstPages
        ? payload.data.nodes
        : batch.map((_key, index) => payload.data[`s${index}`]);
      if (!Array.isArray(nodes) || nodes.length !== batch.length)
        throw new Error("GitHub GraphQL returned incomplete check suites");
      for (const [index, key] of batch.entries()) {
        const node = nodes[index];
        const run = bySuite.get(key);
        if (!isObject(node) || node.id !== key)
          throw new Error("GitHub GraphQL returned a missing or mismatched check suite");
        if (!isObject(node.workflowRun) || node.workflowRun.databaseId !== run.id) {
          throw new Error("GitHub GraphQL check suite belongs to another workflow run");
        }
        const attempt = node.workflowRun.runAttempt;
        if (!positiveId(attempt))
          throw new Error("GitHub GraphQL returned an invalid attempt snapshot");
        const snapshot = [attempt, ...checkState(node)];
        const record = result.get(run.id);
        if (record.snapshot?.some((value, i) => value !== snapshot[i])) {
          throw new Error("GitHub check-suite attempt changed during pagination");
        }
        record.snapshot = snapshot;
        const connection = node.checkRuns;
        if (!isObject(connection) || !Array.isArray(connection.nodes)) {
          throw new Error("GitHub GraphQL returned incomplete check jobs");
        }
        const total = connection.totalCount;
        if (
          !Number.isSafeInteger(total) ||
          total < 0 ||
          (record.total !== null && record.total !== total)
        ) {
          throw new Error("GitHub check-job count changed during pagination");
        }
        record.total = total;
        for (const check of connection.nodes) {
          if (
            !isObject(check) ||
            typeof check.name !== "string" ||
            !["status", "conclusion", "startedAt", "detailsUrl"].every((key) =>
              Object.hasOwn(check, key)
            )
          ) {
            throw new Error("GitHub GraphQL returned an invalid check job");
          }
          const [status, conclusion] = checkState(check);
          if (check.startedAt !== null) {
            if (typeof check.startedAt !== "string")
              throw new Error("GitHub GraphQL returned an invalid check start time");
            timestamp(check.startedAt);
          }
          const prefix = `${this.jobPrefix}${run.id}/job/`;
          if (typeof check.detailsUrl !== "string" || !check.detailsUrl.startsWith(prefix)) {
            throw new Error("GitHub check job belongs to another workflow run");
          }
          const id = check.detailsUrl.slice(prefix.length);
          if (!/^[0-9]+$(?![\s\S])/.test(id))
            throw new Error("GitHub GraphQL returned an invalid check-job identity");
          record.jobs.set(id, {
            name: check.name,
            status,
            conclusion,
            started_at: check.startedAt,
          });
        }
        const page = connection.pageInfo;
        if (!isObject(page) || typeof page.hasNextPage !== "boolean") {
          throw new Error("GitHub GraphQL returned incomplete check pagination");
        }
        if (page.hasNextPage) {
          if (
            typeof page.endCursor !== "string" ||
            !page.endCursor ||
            cursors.get(key).has(page.endCursor)
          ) {
            throw new Error("GitHub check pagination made no progress");
          }
          cursors.get(key).add(page.endCursor);
          pending.set(key, page.endCursor);
        } else {
          if (record.jobs.size !== total)
            throw new Error("GitHub check pagination ended before all jobs arrived");
          pending.delete(key);
        }
      }
    }
    return result;
  }

  git(args, input = "") {
    const authorization = Buffer.from(`x-access-token:${this.token}`).toString("base64");
    const result = spawnSync("git", ["-C", this.gitDirectory, ...args], {
      input,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 128 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${this.serverUrl}/.extraheader`,
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${authorization}`,
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
      },
    });
    if (result.error?.code === "ENOENT")
      throw new Error("Git is required to prove GitHub commit ancestry");
    if (result.error?.code === "ETIMEDOUT")
      throw new Error(`GitHub commit ancestry ${args[0]} timed out`);
    if (result.error)
      throw new Error(
        `GitHub commit ancestry ${args[0]} failed (${result.error.code ?? "process error"})`
      );
    if (result.status !== 0) {
      throw new Error(
        `GitHub commit ancestry ${args[0]} failed (exit ${result.status}); verify contents read and repository access`
      );
    }
    return result.stdout;
  }

  coverage(tips) {
    tips = new Set(tips);
    if (!tips.size) return new Set();
    if ([...tips].some((tip) => typeof tip !== "string" || !/^[0-9a-f]{40}$(?![\s\S])/.test(tip))) {
      throw new Error("GitHub returned an invalid tested commit SHA");
    }
    if (!this.gitDirectory) {
      this.gitDirectory = mkdtempSync(
        join(process.env.RUNNER_TEMP ?? tmpdir(), "post-merge-cadence-")
      );
      this.git(["init", "--bare"]);
    }
    const stdin = (shas) => [...shas].sort().join("\n") + "\n";
    const missing = tips.difference(this.fetchedTips);
    if (missing.size) {
      this.git(["fetch", "--filter=tree:0", "--no-tags", "--stdin", this.gitUrl], stdin(missing));
      if (this.git(["rev-parse", "--is-shallow-repository"]).trim() !== "false") {
        throw new Error("GitHub commit ancestry is shallow and cannot prove coverage");
      }
      if (
        this.git(["cat-file", "--batch-all-objects", "--batch-check=%(objecttype)"])
          .trim()
          .split("\n")
          .some((type) => type !== "commit")
      ) {
        throw new Error("GitHub commit snapshot contains objects other than commits");
      }
      this.fetchedTips = this.fetchedTips.union(missing);
    }
    const commits = new Set(this.git(["rev-list", "--stdin"], stdin(tips)).trimEnd().split("\n"));
    if (!tips.isSubsetOf(commits)) throw new Error("GitHub commit ancestry omitted a tested tip");
    return commits;
  }

  async rerun(run) {
    try {
      await this.request("POST", `/actions/runs/${run.id}/rerun`);
    } catch (error) {
      if (!(error instanceof ApiError) || ![409, 422].includes(error.code)) throw error;
      const current = await this.run(run.id);
      if (
        !isObject(current) ||
        current.id !== run.id ||
        !CHECK_STATUSES.has(current.status) ||
        !Number.isSafeInteger(current.run_attempt) ||
        current.run_attempt < run.run_attempt
      )
        throw error;
      if (current.status !== "completed" || current.run_attempt > run.run_attempt) return false;
      throw error;
    }
    return true;
  }
}
