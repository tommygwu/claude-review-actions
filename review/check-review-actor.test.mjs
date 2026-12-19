import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";

import { classifyExecution } from "../classify-claude-review/classify-claude-review-execution.mjs";
import { annotation } from "../verify-claude-review/verify-claude-review.mjs";
import { ALLOWED_BOTS, actorKind, isAllowedBot, main } from "./check-review-actor.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function usersApi(byLogin) {
  return async (url) => {
    const login = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
    const entry = byLogin[login];
    if (entry === undefined) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (typeof entry === "number") {
      return { ok: false, status: entry, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ type: entry }) };
  };
}

describe("isAllowedBot", () => {
  it("matches the way claude-code-action does: case-insensitive, with or without the [bot] suffix", () => {
    assert.equal(isAllowedBot("google-labs-stitch[bot]"), true);
    assert.equal(isAllowedBot("Dependabot[bot]"), true);
    assert.equal(isAllowedBot("dependabot"), true);
    assert.equal(isAllowedBot("some-other-app[bot]"), false);
  });
});

describe("actorKind", () => {
  const lookup = { apiUrl: "https://api.github.com", token: "t" };

  it("treats an actor the Users API cannot resolve as a bot, as upstream does for app actors like Copilot", async () => {
    assert.equal(await actorKind({ ...lookup, actor: "Copilot", fetchImpl: usersApi({}) }), "bot");
  });

  it("never blocks on a failed lookup, so an API outage cannot stop a human's review", async () => {
    assert.equal(await actorKind({ ...lookup, actor: "tommygwu", fetchImpl: usersApi({ tommygwu: 503 }) }), "unverified");
    const throwing = async () => {
      throw new TypeError("fetch failed");
    };
    assert.equal(await actorKind({ ...lookup, actor: "tommygwu", fetchImpl: throwing }), "unverified");
  });
});

describe("check-review-actor", () => {
  let dir;
  let outputFile;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "review-actor-"));
    outputFile = path.join(dir, "github-output");
    writeFileSync(outputFile, "");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(actor, byLogin) {
    return main({
      env: { ACTOR: actor, RUNNER_TEMP: dir, GITHUB_OUTPUT: outputFile, GITHUB_TOKEN_FOR_CHECK: "t" },
      fetchImpl: usersApi(byLogin),
    });
  }

  it("stops a bot that is not on the allow list and names the cause through to the verify annotation", async () => {
    // tommygwu/foreman#299 run 50414342076: google-labs-stitch[bot] was not
    // allowed, upstream threw before the reviewer started, and the run was
    // classified startup-failure and rerun into the same refusal.
    const result = await run("some-other-app[bot]", { "some-other-app[bot]": "Bot" });

    assert.equal(result.allowed, false);
    assert.match(result.annotation, /^::error::.*some-other-app\[bot\].*Reruns cannot fix this/);
    assert.equal(
      readFileSync(outputFile, "utf8"),
      `allowed_bots=${ALLOWED_BOTS.join(",")}\nskip_reason=actor-not-allowed\n`
    );
    const failureClass = classifyExecution({ executionFile: "", actionOutcome: "failure", runnerTemp: dir });
    assert.equal(failureClass, "actor-not-allowed");
    assert.match(annotation(failureClass, "abc"), /class=actor-not-allowed\).*Reruns cannot fix this/);
  });

  it("lets an allowed bot and a human through with no marker", async () => {
    for (const [actor, type] of [
      ["google-labs-stitch[bot]", "Bot"],
      ["tommygwu", "User"],
    ]) {
      assert.equal((await run(actor, { [actor]: type })).allowed, true);
    }
    assert.equal(classifyExecution({ executionFile: "", actionOutcome: "failure", runnerTemp: dir }), "startup-failure");
  });
});

describe("review/action.yml actor wiring", () => {
  it("passes the script's allow list to claude-code-action, so the two decisions cannot drift", () => {
    const actionYml = readFileSync(path.join(HERE, "action.yml"), "utf8");
    assert.match(actionYml, /allowed_bots: \$\{\{ steps\.actor\.outputs\.allowed_bots \}\}/);
    assert.ok(actionYml.indexOf("id: actor") < actionYml.indexOf("id: review"));
  });
});
