import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

// claude-code-action writes structured SDK messages to its execution_file output.
// github-fix relies on this closed vocabulary for reruns, so classification uses only typed fields.
export const FAILURE_CLASSES = Object.freeze([
  "completed",
  "out-of-usage",
  "auth-failed",
  // Marker-derived only: the review action writes a skip marker when claude-code-action skipped the run because the PR modifies the review workflow. classifyMessages never returns it.
  "workflow-modified",
  // Marker-derived only: the review action writes a skip marker when a bot that is not on its allow list triggered the run. classifyMessages never returns it.
  "actor-not-allowed",
  "reviewer-errored",
  // Workflow-derived only: verify-claude-review emits never-posted when a completed run left no valid comment. classifyMessages never returns it.
  "never-posted",
  "startup-failure",
  "unknown",
]);

// SDKAssistantMessage.error values that mean the provider refused for usage.
// The review workflow authenticates with a subscription OAuth token, so usage exhaustion can also surface as a rate_limit_event with status "rejected".
const USAGE_ASSISTANT_ERRORS = Object.freeze(["rate_limit", "billing_error"]);

// Written to $RUNNER_TEMP by review/detect-workflow-validation-skip.mjs, which owns the same constant; a parity test keeps the two in step.
export const SKIP_MARKER_FILENAME = "claude-review-skip.json";

// Marker reasons that name a class. Any other reason keeps startup-failure.
const MARKER_CLASSES = Object.freeze(["workflow-modified", "actor-not-allowed"]);

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

/** @internal Exported for testing failure-path diagnostics. */
export function getErrorDetails(error) {
  const details = isRecord(error) ? error : null;
  return {
    code: typeof details?.code === "string" ? details.code : "unknown",
    message: typeof details?.message === "string" ? details.message : String(error),
  };
}

// startup-failure means there was no classifiable execution output.
// The reviewer may not have started, usage may have run out before a signal, the step may have been cancelled, or the file write may have failed.
// claude-code-action saves the messages it has when a request throws or the stream ends without a result.
// A first-request refusal can therefore leave [] or only init messages, just like a non-usage startup error.
// The refusal reason survives only in the step log and ::error:: annotation, not in an output a later step can read.
//
// Do not infer usage from message *shape* — no typed usage evidence exists on this path. verify-claude-review's annotation names the causes instead of asserting one.
//
// Verified against anthropics/claude-code-action base-action/src/run-claude-sdk.ts and base-action/src/execution-file.ts as of 2026-07; the root action exposes no conclusion output. If upstream adds a typed failure output or changes the execution-file envelope, revisit this note and the startup-failure annotation.
export function classifyMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return "startup-failure";
  }

  const assistantErrors = new Set(
    messages
      .filter((message) => isRecord(message) && message.type === "assistant")
      .map((message) => message.error)
      .filter((error) => typeof error === "string")
  );
  const authFailed =
    assistantErrors.has("authentication_failed") ||
    messages.some(
      (message) =>
        isRecord(message) &&
        message.type === "auth_status" &&
        typeof message.error === "string" &&
        message.error.length > 0
    );
  const usageRejected =
    USAGE_ASSISTANT_ERRORS.some((error) => assistantErrors.has(error)) ||
    messages.some(
      (message) =>
        isRecord(message) &&
        message.type === "rate_limit_event" &&
        isRecord(message.rate_limit_info) &&
        message.rate_limit_info.status === "rejected"
    );

  // A broken credential is deterministic across reruns, so it outranks usage.
  if (authFailed) {
    return "auth-failed";
  }
  if (usageRejected) {
    return "out-of-usage";
  }

  const result = [...messages]
    .reverse()
    .find((message) => isRecord(message) && message.type === "result");
  if (!result) {
    return "startup-failure";
  }

  const turns = Number(result.num_turns ?? 0);
  const cost = Number(result.total_cost_usd ?? 0);
  if (turns > 0 || cost > 0) {
    return "reviewer-errored";
  }
  return "unknown";
}

export function classifyExecutionFile({ actionOutcome, fileContent, skipMarker = null }) {
  if (actionOutcome === "success") {
    return "completed";
  }
  if (typeof fileContent !== "string" || fileContent.trim() === "") {
    // The marker only speaks when no execution output exists, so a stale marker can never override a real run's evidence.
    return MARKER_CLASSES.includes(skipMarker?.reason) ? skipMarker.reason : "startup-failure";
  }

  let messages;
  try {
    messages = JSON.parse(fileContent);
  } catch (error) {
    // Output exists but is unparseable (truncated write, format change) — the reviewer DID start, so this is not startup-failure, and there is no rerun-worthy evidence either. Escalate loudly.
    const { message } = getErrorDetails(error);
    process.stderr.write(`execution file unparseable (${fileContent.length} bytes): ${message}\n`);
    return "unknown";
  }
  return classifyMessages(messages);
}

/** @internal Exported for testing the marker path. */
export function readSkipMarker(runnerTemp) {
  if (typeof runnerTemp !== "string" || runnerTemp === "") {
    return null;
  }
  const markerPath = path.join(runnerTemp, SKIP_MARKER_FILENAME);
  let content;
  try {
    content = readFileSync(markerPath, "utf8");
  } catch (error) {
    const { code, message } = getErrorDetails(error);
    if (code !== "ENOENT") {
      process.stderr.write(`skip marker unreadable (${code}): ${message}\n`);
    }
    return null;
  }
  try {
    const marker = JSON.parse(content);
    return isRecord(marker) ? marker : null;
  } catch (error) {
    process.stderr.write(`skip marker unparseable: ${getErrorDetails(error).message}\n`);
    return null;
  }
}

export function classifyExecution({ executionFile = "", actionOutcome = "", runnerTemp }) {
  let fileContent = null;
  if (executionFile !== "") {
    try {
      fileContent = readFileSync(executionFile, "utf8");
    } catch (error) {
      // ENOENT means no execution output was written; on a failed outcome that is startup-failure (see the note above classifyMessages). Any other read failure (EACCES, EISDIR, too large) means output may exist, so on a failed outcome escalate to unknown rather than guessing. A successful outcome is already completed regardless of readability.
      const { code, message } = getErrorDetails(error);
      if (code !== "ENOENT" && actionOutcome !== "success") {
        process.stderr.write(`execution file unreadable (${code}): ${message}\n`);
        return "unknown";
      }
      fileContent = null;
    }
  }

  return classifyExecutionFile({
    actionOutcome,
    fileContent,
    skipMarker: readSkipMarker(runnerTemp),
  });
}
