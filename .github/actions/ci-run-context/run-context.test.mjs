import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extract, serialize, validate } from "./run-context.mjs";

const ACTION = fileURLToPath(new URL(".", import.meta.url));
const FIXTURES = join(ACTION, "fixtures");
const OBSERVED = "2026-10-25T00:00:00Z";
const fixture = (name, kind = "expected-context") =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}.${kind}.json`), "utf8"));
const events = readdirSync(FIXTURES)
  .filter((name) => name.endsWith(".event.json"))
  .map((name) => name.slice(0, -".event.json".length))
  .sort();

test("recorded event contexts replay unchanged for every event family", () => {
  assert.ok(events.length >= 13);
  for (const name of events) {
    assert.deepEqual(
      extract(fixture(name, "event"), fixture(name, "environment"), OBSERVED),
      fixture(name),
      name
    );
  }
});

test("unlisted event and environment secrets never reach the context", () => {
  const secret = "SYNTHETIC-PRIVATE-TOKEN";
  const event = fixture("workflow_run", "event");
  event.token = secret;
  event.workflow_run.secret = secret;
  for (const pr of event.workflow_run.pull_requests) {
    pr.body = secret;
    pr.head = { ...pr.head, token: secret };
  }
  const env = { ...fixture("workflow_run", "environment"), GITHUB_TOKEN: secret };
  const result = extract(event, env, OBSERVED);
  assert.ok(!serialize(result).includes(secret));
  assert.deepEqual(result, fixture("workflow_run"));
});

test("repository URLs reject malformed and conflicting identities", () => {
  const env = fixture("pull_request", "environment");
  const cases = [
    ["https://api.github.com/repos/example", undefined, "run-context-repository-url-invalid"],
    ["https://evil.example/repos/example/widget", undefined, "run-context-repository-url-invalid"],
    [
      "https://api.github.com/repos/example/widget",
      "other/widget",
      "run-context-repository-conflict",
    ],
  ];
  for (const [url, fullName, message] of cases) {
    const event = fixture("pull_request", "event");
    event.pull_request.base.repo = { url, ...(fullName ? { full_name: fullName } : {}) };
    assert.throws(() => extract(event, env, OBSERVED), { message }, url);
  }
});

test("run identity rejects non-decimal and non-positive environment ids", () => {
  for (const value of ["0", "-1", "1.0", " 1", "1\n", "0x10", ""]) {
    const env = { ...fixture("push", "environment"), GITHUB_RUN_ID: value };
    assert.throws(
      () => extract(fixture("push", "event"), env, OBSERVED),
      { message: "run-context-environment-invalid:GITHUB_RUN_ID" },
      JSON.stringify(value)
    );
  }
  const env = fixture("push", "environment");
  delete env.GITHUB_SHA;
  assert.throws(() => extract(fixture("push", "event"), env, OBSERVED), {
    message: "run-context-environment-missing",
  });
});

test("malformed containers fail instead of becoming missing facts", () => {
  const env = fixture("workflow_run", "environment");
  const parent = fixture("workflow_run", "event");
  parent.workflow_run.pull_requests = {};
  assert.throws(() => extract(parent, env, OBSERVED), { message: "run-context-parent-invalid" });
  const pr = fixture("pull_request", "event");
  pr.pull_request.head = [];
  assert.throws(() => extract(pr, fixture("pull_request", "environment"), OBSERVED), {
    message: "run-context-object-invalid",
  });
});

test("observation time must carry a zone", () => {
  const event = fixture("push", "event");
  const env = fixture("push", "environment");
  assert.throws(() => extract(event, env, "2026-10-25T00:00:00"), {
    message: "run-context-time-invalid",
  });
  assert.equal(
    extract(event, env, "2026-10-25T00:00:00.123000+00:00").observed_at,
    "2026-10-25T00:00:00.123000+00:00"
  );
});

test("serialized context accepts 64 KiB and rejects one byte more", () => {
  const changed = fixture("workflow_run");
  const pr = fixture("pull_request").pull_request;
  changed.parent.pull_requests = Array.from({ length: 100 }, () => structuredClone(pr));
  for (const entry of changed.parent.pull_requests) {
    for (const node of [entry, entry.head, entry.base]) {
      const remaining = 65536 - Buffer.byteLength(serialize(changed));
      if (remaining <= 0) break;
      node.repository += "r".repeat(Math.min(remaining, 200 - node.repository.length));
    }
  }
  assert.equal(Buffer.byteLength(serialize(changed)), 65536);
  assert.doesNotThrow(() => validate(changed));
  changed.workflow_ref += "x";
  assert.throws(() => validate(changed), { message: "run-context-too-large" });
});

function capture(env, output) {
  return spawnSync(process.execPath, [join(ACTION, "capture.mjs"), ...(output ? [output] : [])], {
    cwd: tmpdir(),
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });
}

test("capture CLI writes one canonical context and fails safely without output", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "run-context-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventPath = join(dir, "event.json");
  const output = join(dir, "out", "context.json");
  const env = fixture("pull_request", "environment");
  writeFileSync(eventPath, readFileSync(join(FIXTURES, "pull_request.event.json")));
  const ok = capture({ ...env, GITHUB_EVENT_PATH: eventPath }, output);
  assert.equal(ok.status, 0, ok.stderr);
  const written = readFileSync(output, "utf8");
  const context = JSON.parse(written);
  assert.match(context.observed_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}\+00:00$/);
  assert.deepEqual({ ...context, observed_at: OBSERVED }, fixture("pull_request"));
  assert.equal(written, serialize(context));

  const secret = "SYNTHETIC-PRIVATE-VALUE";
  const failures = [
    [Buffer.from('{"bad": "' + secret), "run-context-event-unreadable"],
    [Buffer.from([0xff, 0xfe]), "run-context-event-unreadable"],
    [
      Buffer.from(JSON.stringify({ pull_request: { base: { repo: { url: secret } } } })),
      "run-context-repository-url-invalid",
    ],
  ];
  for (const [body, message] of failures) {
    const missing = join(dir, "missing-" + message, "context.json");
    writeFileSync(eventPath, body);
    const result = capture({ ...env, GITHUB_EVENT_PATH: eventPath }, missing);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), message);
    assert.ok(!result.stderr.includes(secret));
    assert.equal(existsSync(missing), false);
  }
  const unset = capture(env, join(dir, "unset.json"));
  assert.equal(unset.stderr.trim(), "run-context-environment-missing");
  assert.equal(existsSync(join(dir, "unset.json")), false);
});
