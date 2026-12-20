import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { validate } from "./run-context.mjs";

const FIXTURES = new URL("./fixtures/", import.meta.url);
const schema = JSON.parse(
  readFileSync(new URL("./run-context.schema.json", import.meta.url), "utf8")
);
const contexts = readdirSync(FIXTURES)
  .filter((name) => name.endsWith(".expected-context.json"))
  .map((name) => JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8")));
const rich = () => {
  const value = structuredClone(
    contexts.find(
      (context) => context.event === "workflow_run" && context.parent?.pull_requests.length
    )
  );
  value.pull_request = structuredClone(
    contexts.find((context) => context.event === "pull_request").pull_request
  );
  return value;
};

test("published schema accepts every canonical capture", () => {
  assert.ok(contexts.length >= 13);
  for (const context of contexts) assert.doesNotThrow(() => validate(context), context.event);
});

test("published schema rejects extra members, non-positive ids, and absent nullable members", () => {
  const mutations = [
    [
      (value) => {
        value.token = "x";
      },
      /context:extra-member/,
    ],
    [
      (value) => {
        value.parent.pull_requests[0].head.token = "x";
      },
      /extra-member/,
    ],
    [
      (value) => {
        value.run_id = 0;
      },
      /context\.run_id:minimum/,
    ],
    [
      (value) => {
        value.capture_attempt = true;
      },
      /context\.capture_attempt:type/,
    ],
    [
      (value) => {
        value.pull_request.number = -1;
      },
      /minimum/,
    ],
    [
      (value) => {
        delete value.parent.head_sha;
      },
      /required-member/,
    ],
    [
      (value) => {
        value.parent.head_sha = "g".repeat(40);
      },
      /string-shape/,
    ],
    [
      (value) => {
        value.repository = "owner/repo\n";
      },
      /string-shape/,
    ],
  ];
  for (const [mutate, message] of mutations) {
    const value = rich();
    mutate(value);
    assert.throws(() => validate(value), message, String(mutate));
  }
});

test("published patterns match whole strings in JavaScript", () => {
  const patterns = [];
  JSON.stringify(schema, (key, value) => {
    if (key === "pattern") patterns.push(value);
    return value;
  });
  assert.ok(patterns.length);
  for (const pattern of patterns) {
    assert.match(pattern, /^\^.*\$\(\?!\[\\s\\S\]\)$/s, pattern);
    assert.equal(new RegExp(pattern).test("ok\n"), false, pattern);
  }
});
