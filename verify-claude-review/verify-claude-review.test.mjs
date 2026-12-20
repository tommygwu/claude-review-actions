import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const START = 1_800_000_000;
const MARKER = "<!-- claude-review-run:1:1:abc -->";
const API_URL = "http://github-api.invalid";
const exec = promisify(execFile);
const SKIP_RETRY_BACKOFF = `--import=data:text/javascript,${encodeURIComponent(`
  import timers from "node:timers/promises";
  import { syncBuiltinESMExports } from "node:module";
  timers.setTimeout = async () => {};
  syncBuiltinESMExports();
`)}`;

function comment({
  login = "claude[bot]",
  body = `# Code Review\n${MARKER}`,
  at = START + 5,
} = {}) {
  return { user: { login }, body, created_at: new Date(at * 1000).toISOString() };
}

function nextCommentsPage(url, comments, pathname = url.pathname) {
  return {
    headers: { Link: `<${url.origin}${pathname}${url.search}&page=2>; rel="next"` },
    body: JSON.stringify(comments),
  };
}

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "verify-claude-review-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function env({ reviewOutcome, execution, startTs = String(START) }) {
  let executionFile = "";
  if (execution !== undefined) {
    executionFile = path.join(dir, "execution.json");
    writeFileSync(executionFile, JSON.stringify(execution));
  }
  return {
    RUN_MARKER: MARKER,
    START_TS: startTs,
    HEAD_SHA: "abc",
    REVIEW_OUTCOME: reviewOutcome,
    EXECUTION_FILE: executionFile,
    RUNNER_TEMP: dir,
  };
}

async function classOf({ comments, ...inputs }) {
  const { output } = await runEvaluate(env(inputs), () => ({
    body: typeof comments === "string" ? comments : JSON.stringify(comments),
  }));
  return readOutputs(output).get("class");
}

function readOutputs(output) {
  return new URLSearchParams(output.trimEnd().replaceAll("\n", "&"));
}

function runBlock(stepId) {
  const lines = readFileSync(path.join(HERE, "action.yml"), "utf8").split("\n");
  const start = lines.findIndex((line) => line.trim() === `- id: ${stepId}`);
  const run = lines.findIndex((line, index) => index > start && line.trim() === "run: |");
  const indent = lines[run].search(/\S/);
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== "" && line.search(/\S/) <= indent) {
      break;
    }
    body.push(line.slice(indent + 2));
  }
  return body.join("\n");
}

async function runEvaluate(stepEnv, reply = () => ({})) {
  const attempts = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url);
    const {
      status = 200,
      headers = {},
      body = "[]",
      disconnect = false,
    } = reply(url, attempts.length);
    attempts.push({
      path: url.pathname + url.search,
      status,
      authorization: request.headers.authorization,
    });
    if (disconnect) {
      request.socket.destroy();
      return;
    }
    response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const outputFile = path.join(dir, "github-output");
  writeFileSync(outputFile, "");
  try {
    const { stdout, stderr } = await exec("bash", ["-c", runBlock("evaluate")], {
      timeout: 10_000,
      env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, SKIP_RETRY_BACKOFF].filter(Boolean).join(" "),
        EXPECT_COMMENT: "true",
        ...stepEnv,
        GITHUB_OUTPUT: outputFile,
        ACTION_PATH: HERE,
        REPO: "acme/app",
        PR_NUMBER: "1",
        GH_TOKEN: "test-token",
        GITHUB_API_URL: API_URL,
        GITHUB_SERVER_URL: API_URL,
        HTTP_PROXY: `http://127.0.0.1:${server.address().port}`,
        NO_PROXY: "",
        no_proxy: "",
        NODE_USE_ENV_PROXY: "0",
      },
    });
    return { output: readFileSync(outputFile, "utf8"), stdout, stderr, attempts };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function reportFailure(output) {
  const outputs = readOutputs(output);
  const failureClass = outputs.get("class");
  const result = spawnSync("bash", ["-c", runBlock("report")], {
    env: {
      ...process.env,
      FAILURE_CLASS: failureClass,
      VERIFICATION_UNAVAILABLE: outputs.get("verification_unavailable") ?? "",
      HEAD_SHA: "abc",
      ACTION_PATH: HERE,
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines.at(-1), `CLAUDE_REVIEW_FAILURE_CLASS=${failureClass}`);
  return lines.at(-2);
}

const USAGE_REJECTED = [
  { type: "system", subtype: "init" },
  { type: "rate_limit_event", rate_limit_info: { status: "rejected" } },
];

describe("verify-claude-review", () => {
  it("labels a successful review that posted nothing never-posted", async () => {
    // openclaw-cake#413 run 40722142710: the review step succeeded, posted nothing, and the old guard skipped the classifier, leaving `unknown`.
    const { output, attempts } = await runEvaluate(env({ reviewOutcome: "success" }));
    assert.equal(output, "class=never-posted\n");
    assert.deepEqual(
      attempts.map(({ status }) => status),
      [200]
    );
    assert.match(reportFailure(output), /^::error::.*posted no review comment\b/);
  });

  it("classifies a skipped review with no start time instead of labeling it unknown", async () => {
    // ampedrevenue/databakes#36: a failed checkout left start_ts empty and skipped the review step; `unknown` hid a rerunnable startup-failure.
    assert.equal(
      (await runEvaluate(env({ reviewOutcome: "skipped", startTs: "" }))).output,
      "class=startup-failure\n"
    );
  });

  it("keeps unknown for a successful review with no start time", async () => {
    assert.equal(
      await classOf({ comments: [comment()], reviewOutcome: "success", startTs: "" }),
      "unknown"
    );
  });

  it("passes a posted comment even when the review step then failed", async () => {
    assert.equal(
      await classOf({ comments: [comment()], reviewOutcome: "failure", execution: USAGE_REJECTED }),
      ""
    );
  });

  it("keeps the classifier class for a failed review that posted nothing", async () => {
    assert.equal(
      await classOf({ comments: [], reviewOutcome: "failure", execution: USAGE_REJECTED }),
      "out-of-usage"
    );
  });

  it("reads the skip marker so a workflow self-edit stays workflow-modified", async () => {
    writeFileSync(
      path.join(dir, "claude-review-skip.json"),
      JSON.stringify({ reason: "workflow-modified" })
    );
    assert.equal(await classOf({ comments: [], reviewOutcome: "failure" }), "workflow-modified");
  });

  it("passes a review after a transient lookup failure without requiring the run marker", async () => {
    const { output, attempts, stdout } = await runEvaluate(
      env({ reviewOutcome: "success" }),
      (_request, index) =>
        index === 0
          ? { status: 503 }
          : { body: JSON.stringify([comment({ body: "# Code Review" })]) }
    );
    assert.deepEqual(
      attempts.map(({ status }) => status),
      [503, 200]
    );
    assert.equal(output, "class=\n");
    assert.match(stdout, /none carries this run's marker/);
  });

  it("retries an interrupted GitHub CLI request through the runner's proxy", async () => {
    const { output, attempts, stderr } = await runEvaluate(
      env({ reviewOutcome: "success" }),
      (_url, index) => (index === 0 ? { disconnect: true } : { body: JSON.stringify([comment()]) })
    );
    assert.equal(attempts.length, 2);
    assert.match(attempts[1].authorization, /^(?:token|bearer) test-token$/i);
    assert.match(stderr, /rereading .* after TypeError/);
    assert.equal(output, "class=\n");
  });

  it("reports unavailable verification after the next page fails three times, even with a review on page one", async () => {
    const { output, attempts } = await runEvaluate(
      env({ reviewOutcome: "success" }),
      (request, index) => (index === 0 ? nextCommentsPage(request, [comment()]) : { status: 503 })
    );
    assert.deepEqual(
      attempts.map(({ status }) => status),
      [200, 503, 503, 503]
    );
    assert.deepEqual(
      attempts.slice(1).map(({ path }) => new URLSearchParams(path.split("?")[1]).get("page")),
      ["2", "2", "2"]
    );
    assert.equal(output, "class=unknown\nverification_unavailable=true\n");
    assert.match(
      reportFailure(output),
      /^::error::could not verify\b.*\bevidence is unavailable\b/
    );
  });

  it("does not retry an HTTP 404 comment lookup", async () => {
    const { output, attempts } = await runEvaluate(env({ reviewOutcome: "success" }), () => ({
      status: 404,
    }));
    assert.deepEqual(
      attempts.map(({ status }) => status),
      [404]
    );
    assert.equal(output, "class=unknown\nverification_unavailable=true\n");
  });

  it("counts only claude[bot] comments inside the run window, on any page", async () => {
    const forged = [comment({ login: "octocat" }), comment({ at: START - 1 })];
    assert.equal(await classOf({ comments: forged, reviewOutcome: "success" }), "never-posted");
    const { output } = await runEvaluate(env({ reviewOutcome: "failure" }), (request, index) =>
      index === 0 ? nextCommentsPage(request, forged) : { body: JSON.stringify([comment()]) }
    );
    assert.equal(output, "class=\n");
  });

  it("follows a numeric next-page link after confirming the repository ID", async () => {
    const { output, attempts } = await runEvaluate(
      env({ reviewOutcome: "success" }),
      (url, index) => {
        if (index === 0) return nextCommentsPage(url, [], "/repositories/42/issues/1/comments");
        if (index === 1) return { body: JSON.stringify({ id: 42 }) };
        return { body: JSON.stringify([comment()]) };
      }
    );
    assert.deepEqual(
      attempts.map(({ path }) => path),
      [
        "/repos/acme/app/issues/1/comments?per_page=100",
        "/repos/acme/app",
        "/repositories/42/issues/1/comments?per_page=100&page=2",
      ]
    );
    assert.equal(output, "class=\n");
  });

  for (const [name, link, requests] of [
    ["another repository", `<${API_URL}/repositories/43/issues/1/comments?page=2>; rel="next"`, 2],
    ["another issue", `<${API_URL}/repositories/42/issues/2/comments?page=2>; rel="next"`, 1],
    ["a malformed header", `not a link; rel="next"`, 1],
    [
      "multiple next links",
      `<${API_URL}/repos/acme/app/issues/1/comments?page=2>; rel="next", <${API_URL}/repos/acme/app/issues/1/comments?page=3>; rel="next"`,
      1,
    ],
  ]) {
    it(`rejects ${name} even when page one contains a review`, async () => {
      const { output, attempts } = await runEvaluate(
        env({ reviewOutcome: "success" }),
        (_url, index) =>
          index === 0
            ? { headers: { Link: link }, body: JSON.stringify([comment()]) }
            : { body: JSON.stringify({ id: 42 }) }
      );
      assert.equal(attempts.length, requests);
      if (requests === 2) assert.equal(attempts[1].path, "/repos/acme/app");
      assert.equal(output, "class=unknown\nverification_unavailable=true\n");
    });
  }

  it("keeps the transcript of a failed dry-run review and stays green", async () => {
    // ampedrevenue/hcos (task 408557c1): a dry run renders instead of posting, so a failed render left no transcript once hcos dropped its own upload.
    for (const reviewOutcome of ["failure", "success"]) {
      const { output, attempts } = await runEvaluate({
        ...env({ reviewOutcome }),
        EXPECT_COMMENT: "false",
      });
      assert.equal(output, `class=\nkeep_transcript=${reviewOutcome === "failure"}\n`);
      assert.equal(attempts.length, 0);
    }
  });

  it("fails closed on an unparseable comments payload", async () => {
    const { output, attempts } = await runEvaluate(env({ reviewOutcome: "success" }), () => ({
      body: "not json",
    }));
    assert.equal(attempts.length, 1);
    assert.equal(output, "class=unknown\nverification_unavailable=true\n");
  });
});
