#!/usr/bin/env node

import { execFile } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  classifyExecution,
  getErrorDetails,
} from "../classify-claude-review/classify-claude-review-execution.mjs";
import { GitHub, isObject } from "../lib/github-api.mjs";

const REVIEWER_LOGIN = "claude[bot]";
const EXECUTION_HEAD_BYTES = 800;
const exec = promisify(execFile);
const TRANSIENT_READ_ERROR =
  /(?:\b(?:EOF|connection reset by peer|connection refused|i\/o timeout|TLS handshake timeout|temporary failure in name resolution))$/i;

class ReviewGitHub extends GitHub {
  label = "verify-claude-review";

  constructor(env) {
    super(env.GITHUB_API_URL ?? "https://api.github.com", env.REPO, env.GH_TOKEN);
    this.hostname = new URL(env.GITHUB_SERVER_URL ?? "https://github.com").hostname;
    this.env = {
      ...env,
      GH_ENTERPRISE_TOKEN: env.GH_TOKEN,
      GH_PROMPT_DISABLED: "1",
      GH_FORCE_TTY: "",
      NO_COLOR: "1",
    };
  }

  async transport(url, { headers }, timeout) {
    const args = [
      "api",
      "--hostname",
      this.hostname,
      "--method",
      "GET",
      "--include",
      "--header",
      `Accept: ${headers.Accept}`,
      url,
    ];
    let stdout;
    let failure;
    try {
      ({ stdout } = await exec("gh", args, {
        env: this.env,
        timeout,
        maxBuffer: 64 * 1024 * 1024,
      }));
    } catch (error) {
      stdout = error.stdout ?? "";
      failure = error;
    }
    const status = Number(stdout.match(/^HTTP\/\S+ (\d{3})\b/)?.[1]);
    if (status >= 300) return { ok: false, status };
    if (failure) {
      if (
        failure.killed ||
        (failure.code === 1 && TRANSIENT_READ_ERROR.test(failure.stderr?.trimEnd()))
      ) {
        throw new TypeError("GitHub CLI request was interrupted");
      }
      throw new Error("GitHub CLI could not read the response");
    }
    const responseHeaders = stdout.match(/^[\s\S]*?\r?\n\r?\n/)?.[0];
    if (!status || !responseHeaders)
      throw new Error("GitHub CLI returned invalid response headers");
    const links = Array.from(
      responseHeaders.matchAll(/^link:[ \t]*([^\r\n]*)/gim),
      (line) => line[1]
    ).join(", ");
    return {
      ok: true,
      headers: new Map([["link", links]]),
      text: () => stdout.slice(responseHeaders.length),
    };
  }
}

export const CLASS_ANNOTATIONS = Object.freeze({
  "never-posted":
    "claude-review finished but posted no review comment for head {head} (class=never-posted). A rerun should succeed.",
  "out-of-usage":
    "claude-review posted no review comment for head {head} because the Claude provider rejected the run for usage limits (class=out-of-usage). A rerun hits the same limit until usage resets.",
  "auth-failed":
    "claude-review posted no review comment for head {head} because provider authentication failed (class=auth-failed). Repair the CLAUDE_CODE_OAUTH_TOKEN secret; reruns cannot fix a broken credential.",
  "workflow-modified":
    "claude-review was skipped for head {head} because this PR modifies the review workflow (class=workflow-modified). Reruns cannot fix this; review the workflow change by hand.",
  "actor-not-allowed":
    "claude-review did not run for head {head} because a bot that is not on the review action's allow list triggered the run (class=actor-not-allowed). Reruns cannot fix this; add the bot to ALLOWED_BOTS in review/check-review-actor.mjs of claude-review-actions, or review this pull request by hand.",
  "reviewer-errored":
    "claude-review ran but errored before posting a review comment for head {head} (class=reviewer-errored). Likely transient: a rerun should succeed.",
  "startup-failure":
    "claude-review produced no classifiable execution output for head {head} (class=startup-failure). Usage exhaustion before any usage signal, a cancelled review step, or a failed execution-file write look the same; read the review step's log before spending a rerun.",
  unknown:
    "claude-review posted no review comment for head {head} and left no classifiable evidence (class=unknown).",
});

function timestamp(value) {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : Math.floor(parsed / 1000);
}

function countReviewComments(comments, { marker, start }) {
  let posted = 0;
  let marked = 0;
  for (const comment of comments) {
    if (!isObject(comment)) {
      throw new TypeError("comment must be an object");
    }
    const createdAt = timestamp(comment.created_at);
    if (
      comment.user?.login === REVIEWER_LOGIN &&
      typeof comment.body === "string" &&
      createdAt !== null &&
      createdAt >= start
    ) {
      posted += 1;
      if (comment.body.includes(marker)) {
        marked += 1;
      }
    }
  }
  return { posted, marked };
}

function executionHead(executionFile) {
  if (!executionFile) {
    return null;
  }
  try {
    return readFileSync(executionFile, "utf8").slice(0, EXECUTION_HEAD_BYTES);
  } catch {
    return null;
  }
}

/**
 * Decide the failure class for one review run: "" when a comment was verified.
 * A verified comment wins over every review outcome. With no comment, a
 * successful review step is never-posted and a failed one keeps the
 * classifier's class. Without a start time no comment can be verified: a
 * successful review is unknown, and an unsuccessful one keeps the
 * classifier's class.
 */
export function evaluate({ counts, env, log }) {
  const head = env.HEAD_SHA ?? "";
  const start = Number.parseInt(env.START_TS ?? "", 10);
  if (Number.isInteger(start)) {
    if (counts.posted > 0) {
      if (counts.marked === 0) {
        log(
          `::warning::claude[bot] posted ${counts.posted} review comment(s) this run for head ${head} but none carries this run's marker; passing per the best-effort policy.`
        );
      }
      log(
        `verified ${counts.posted} claude[bot] review comment(s) this run (${counts.marked} marker-matched) for head ${head}`
      );
      return "";
    }
    if (env.REVIEW_OUTCOME === "success") {
      return "never-posted";
    }
  } else if (env.REVIEW_OUTCOME === "success") {
    log(
      `::error::start_ts is not an integer epoch (${env.START_TS ?? ""}); cannot verify head ${head}.`
    );
    return "unknown";
  } else {
    log(
      `::warning::start_ts is not an integer epoch (${env.START_TS ?? ""}) and the review step's outcome is ${env.REVIEW_OUTCOME ?? ""}; classifying head ${head} without counting comments.`
    );
  }
  const failureClass = classifyExecution({
    executionFile: env.EXECUTION_FILE ?? "",
    actionOutcome: env.REVIEW_OUTCOME ?? "",
    runnerTemp: env.RUNNER_TEMP,
  });
  const executionText = executionHead(env.EXECUTION_FILE);
  if (executionText !== null) {
    log("--- execution file head (diagnostic) ---");
    log(executionText);
    log("--- end execution file head ---");
  }
  return failureClass;
}

export function annotation(failureClass, head, verificationUnavailable = false) {
  if (verificationUnavailable) {
    return `::error::could not verify whether claude-review posted a review comment for head ${head}: review-comment evidence is unavailable (class=${failureClass}).`;
  }
  const template = CLASS_ANNOTATIONS[failureClass] ?? CLASS_ANNOTATIONS.unknown;
  return `::error::${template.replace("{head}", head)}`;
}

export async function verify({ env, log = (line) => process.stdout.write(`${line}\n`) }) {
  let counts;
  try {
    if (!/^\d+$/.test(env.PR_NUMBER ?? "")) throw new Error("invalid pull request number");
    const api = new ReviewGitHub(env);
    const comments = await api.list(`/issues/${env.PR_NUMBER}/comments`);
    counts = countReviewComments(comments, {
      marker: env.RUN_MARKER ?? "",
      start: Number.parseInt(env.START_TS ?? "", 10),
    });
  } catch (error) {
    log(
      `::error::could not verify review comments for head ${env.HEAD_SHA ?? ""}: ${getErrorDetails(error).message}`
    );
    return { failureClass: "unknown", verificationUnavailable: true };
  }
  return { failureClass: evaluate({ counts, env, log }), verificationUnavailable: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { failureClass, verificationUnavailable } = await verify({ env: process.env });
  const outputs = verificationUnavailable ? "verification_unavailable=true\n" : "";
  appendFileSync(process.env.GITHUB_OUTPUT, `class=${failureClass}\n${outputs}`);
}
