import { readFileSync } from "node:fs";
import { isObject, positiveId } from "../../../lib/github-api.mjs";

const schema = JSON.parse(
  readFileSync(new URL("./run-context.schema.json", import.meta.url), "utf8")
);
const PR_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "pull_request_review_comment",
]);
const MAX_BYTES = 64 * 1024;

function readEnv(env, field) {
  if (!Object.hasOwn(env, field)) throw new Error("run-context-environment-missing");
  return env[field];
}

function environmentId(env, field) {
  const value = readEnv(env, field);
  if (!/^[0-9]+$(?![\s\S])/.test(value) || !positiveId(Number(value))) {
    throw new Error("run-context-environment-invalid:" + field);
  }
  return Number(value);
}

function mapping(value) {
  if (value == null) return {};
  if (!isObject(value)) throw new Error("run-context-object-invalid");
  return value;
}

function repository(value) {
  const { full_name: fullName, name, url } = mapping(value);
  if (url == null) return fullName ?? null;
  const match =
    typeof url === "string" &&
    /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$(?![\s\S])/.exec(url);
  if (!match) throw new Error("run-context-repository-url-invalid");
  const identity = match[1];
  const agrees = (actual, expected) =>
    actual == null ||
    (typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase());
  if (!agrees(fullName, identity) || !agrees(name, identity.split("/")[1])) {
    throw new Error("run-context-repository-conflict");
  }
  return fullName ?? identity;
}

function revision(value) {
  const { sha = null, repo } = mapping(value);
  return { sha, repository: repository(repo) };
}

function prIdentity(value, fallbackRepository = null) {
  const { number = null, head, base, merge_commit_sha = null } = mapping(value);
  return {
    number,
    repository: repository(mapping(base).repo) || fallbackRepository,
    head: revision(head),
    base: revision(base),
    merge_commit_sha,
  };
}

export function extract(event, env, observedAt) {
  if (!isObject(event)) throw new Error("run-context-event-invalid");
  const name = readEnv(env, "GITHUB_EVENT_NAME");
  let pr =
    PR_EVENTS.has(name) && event.pull_request != null ? prIdentity(event.pull_request) : null;
  if (name === "issue_comment") {
    const issue = mapping(event.issue);
    if (issue.pull_request != null) {
      mapping(issue.pull_request);
      pr = prIdentity(issue, readEnv(env, "GITHUB_REPOSITORY"));
    }
  }
  let parent = name === "workflow_run" ? (event.workflow_run ?? null) : null;
  if (parent !== null) {
    if (
      !isObject(parent) ||
      (Object.hasOwn(parent, "pull_requests") && !Array.isArray(parent.pull_requests))
    ) {
      throw new Error("run-context-parent-invalid");
    }
    parent = {
      run_id: parent.id ?? null,
      run_attempt: parent.run_attempt ?? null,
      workflow_id: parent.workflow_id ?? null,
      head_sha: parent.head_sha ?? null,
      pull_requests: (parent.pull_requests ?? []).map((value) => prIdentity(value)),
    };
  }
  const result = {
    schema: "ci-run-context",
    version: 1,
    repository: readEnv(env, "GITHUB_REPOSITORY"),
    run_id: environmentId(env, "GITHUB_RUN_ID"),
    capture_attempt: environmentId(env, "GITHUB_RUN_ATTEMPT"),
    event: name,
    action: event.action ?? null,
    observed_at: observedAt,
    workflow_ref: readEnv(env, "GITHUB_WORKFLOW_REF"),
    workflow_sha: readEnv(env, "GITHUB_WORKFLOW_SHA"),
    actions_sha: readEnv(env, "GITHUB_SHA"),
    actions_ref: readEnv(env, "GITHUB_REF"),
    pull_request: pr,
    parent,
  };
  validate(result);
  return result;
}

const types = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === "string",
  integer: Number.isSafeInteger,
  null: (value) => value === null,
};

function check(value, rule, path = "context") {
  const invalid = (reason) => {
    throw new Error(`run-context-schema-invalid:${path}:${reason}`);
  };
  if (rule.$ref) {
    const target = rule.$ref
      .slice(2)
      .split("/")
      .reduce((node, key) => node[key], schema);
    return check(value, target, path);
  }
  if ("const" in rule && value !== rule.const) invalid("const");
  if (rule.type && ![rule.type].flat().some((type) => types[type](value))) invalid("type");
  if (isObject(value)) {
    if (rule.required?.some((key) => !Object.hasOwn(value, key))) invalid("required-member");
    for (const [key, item] of Object.entries(value)) {
      const child = Object.hasOwn(rule.properties ?? {}, key)
        ? rule.properties[key]
        : (rule.additionalProperties ?? {});
      if (child === false) invalid("extra-member");
      check(item, child, `${path}.${key}`);
    }
  }
  if (Array.isArray(value)) {
    if (value.length > rule.maxItems) invalid("array-limit");
    value.forEach((item, index) => check(item, rule.items ?? {}, `${path}[${index}]`));
  }
  if (
    typeof value === "string" &&
    ([...value].length > rule.maxLength || (rule.pattern && !new RegExp(rule.pattern).test(value)))
  ) {
    invalid("string-shape");
  }
  if (Number.isSafeInteger(value) && value < rule.minimum) invalid("minimum");
}

export function serialize(value) {
  return JSON.stringify(value, (_key, item) =>
    isObject(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        )
      : item
  ).replace(/"(?:[^"\\]|\\.)*"|[:,]|[\x80-\uffff]/gs, (token) =>
    token.startsWith('"')
      ? token.replace(
          /[^\x20-\x7e]/g,
          (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")
        )
      : token + " "
  );
}

export function validate(value) {
  if (Buffer.byteLength(serialize(value)) > MAX_BYTES) throw new Error("run-context-too-large");
  check(value, schema);
  const time = value.observed_at;
  if (!/(?:Z|[+-]\d{2}:\d{2})$(?![\s\S])/.test(time) || !Number.isFinite(Date.parse(time))) {
    throw new Error("run-context-time-invalid");
  }
}
