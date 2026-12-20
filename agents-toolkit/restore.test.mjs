import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { hostMountReachable, installMise } from "./restore.mjs";

const entry = fileURLToPath(new URL("./restore.mjs", import.meta.url));
const revision = "a".repeat(40);
const corepack = "skills/repo-runtime/scripts/ensure-corepack.sh";
const nodeVersion = "26.1.0";

function file(root, name, data, mode) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { mode });
  return path;
}

const miseScript = `#!${process.execPath}
const {appendFileSync, mkdirSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const args = process.argv.slice(2);
const [command, spec] = args;
appendFileSync(process.env.MISE_LOG, JSON.stringify(args) + '\\n');
if (command === 'install' && spec.startsWith('node@')) {
  const version = spec.split('@')[1];
  const bin = join(process.env.MISE_FIXTURE, spec, 'bin');
  mkdirSync(bin, {recursive: true});
  writeFileSync(join(bin, 'node'), '#!/bin/sh\\nprintf "%s\\\\n" "v' + version + '"\\n', {mode: 0o755});
} else if (command === 'where' && spec.startsWith('node@')) {
  console.log(join(process.env.MISE_FIXTURE, spec));
} else {
  process.exitCode = 1;
}
`;

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "restore-toolkit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, "runner temp");
  mkdirSync(temp);
  const toolkit = join(temp, "agents-toolkit");
  const staging = join(root, "staging");
  const archive = join(temp, "agents-toolkit.tar");
  const state = join(root, "mise-fixture");
  const log = join(root, "mise.log");
  const output = join(root, "github-output");
  const exported = join(root, "github-env");
  const pathFile = join(root, "github-path");
  const env = {
    ...process.env,
    RUNNER_TEMP: temp,
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_ENVIRONMENT: "github-hosted",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REF: "refs/pull/1/merge",
    DEFAULT_BRANCH: "main",
    GITHUB_OUTPUT: output,
    GITHUB_ENV: exported,
    GITHUB_PATH: pathFile,
    INPUT_CACHE: "true",
    INPUT_SAVE: "false",
    MISE_LOG: log,
    MISE_FIXTURE: state,
  };
  function command(name, options) {
    return spawnSync(process.execPath, [entry, name], {
      env: { ...env, ...options },
      encoding: "utf8",
      timeout: 15_000,
    });
  }
  function ok(name, options) {
    const result = command(name, options);
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return result.stdout;
  }
  const pack = ({ files = {}, stamp = revision } = {}) => {
    file(staging, ".candidate-revision", stamp + "\n");
    file(staging, ".node-version", nodeVersion + "\n");
    file(staging, "package.json", JSON.stringify({ packageManager: "pnpm@10.1.0" }));
    file(
      staging,
      corepack,
      '#!/bin/sh\nset -eu\nprintf "#!/bin/sh\\nexit 0\\n" > "$1/bin/pnpm"\nchmod +x "$1/bin/pnpm"\n',
      0o755
    );
    for (const [name, data] of Object.entries(files)) file(staging, name, data);
    execFileSync("tar", ["-cf", archive, "-C", staging, "."]);
  };
  const receipt = (path) =>
    Object.fromEntries(
      readFileSync(path, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        })
    );
  const plan = (options) => {
    rmSync(output, { force: true });
    ok("plan", options);
    return receipt(output);
  };
  return {
    root,
    temp,
    toolkit,
    archive,
    state,
    log,
    output,
    exported,
    pathFile,
    pack,
    ok,
    command,
    receipt,
    plan,
    mise: join(temp, "mise/bin/mise"),
  };
}

test("restore plans a Node-only cache key without .repository.json and provisions Node without installing Python or updating PATH", (t) => {
  const f = fixture(t);
  f.pack();
  f.ok("unpack");
  const planned = f.plan();
  assert.match(planned.key, /^agents-toolkit-Linux-X64-[0-9a-f]{24}$/u);
  assert.deepEqual(planned, { key: planned.key, restore: "true", save: "false" });
  file(
    f.toolkit,
    ".repository.json",
    JSON.stringify({
      runtime: { kind: "python", version_source: "tools/python-series" },
      additional_runtimes: [{ kind: "node", version_source: ".node-version" }],
    })
  );
  file(f.toolkit, "tools/python-series", "3.14\n");
  file(f.toolkit, ".python-version", "3.13\n");
  file(f.temp, "mise/bin/mise", miseScript, 0o755);
  f.ok("node");
  f.ok("export");
  const node = join(f.state, `node@${nodeVersion}/bin/node`);
  assert.deepEqual(f.receipt(f.exported), {
    AGENTS_REPO: f.toolkit,
    AGENTS_ARCHIVE: f.archive,
    AGENTS_NODE: node,
    REPO_RUNTIME_MISE_BIN: f.mise,
  });
  assert.equal(execFileSync(node, ["--version"], { encoding: "utf8" }).trim(), `v${nodeVersion}`);
  assert.equal(existsSync(f.pathFile), false);
  assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse), [
    ["install", `node@${nodeVersion}`],
    ["where", `node@${nodeVersion}`],
    ["where", `node@${nodeVersion}`],
  ]);
});

test("the cache key follows Node, pnpm, OS, and arch pins, ignores Python files and .repository.json, and rejects the python subcommand", (t) => {
  const f = fixture(t);
  f.pack();
  f.ok("unpack");
  const baseline = f.plan();
  assert.match(baseline.key, /^agents-toolkit-Linux-X64-[0-9a-f]{24}$/u);

  file(f.toolkit, ".python-version", "3.14\n");
  file(f.toolkit, "tools/python-series", "3.14\n");
  file(
    f.toolkit,
    ".repository.json",
    JSON.stringify({
      runtime: { kind: "python", version_source: "tools/python-series" },
      additional_runtimes: [{ kind: "node", version_source: ".node-version" }],
    })
  );
  file(
    f.toolkit,
    "package.json",
    JSON.stringify({ packageManager: "pnpm@10.1.0", scripts: { build: "true" } })
  );
  assert.deepEqual(f.plan({ INPUT_PYTHON: "true" }), baseline);

  file(f.toolkit, ".repository.json", "{not valid json");
  assert.deepEqual(f.plan({ INPUT_PYTHON: "false" }), baseline);

  const keys = [baseline.key];
  for (const [label, apply, options] of [
    [".node-version", () => file(f.toolkit, ".node-version", "26.2.0\n")],
    [
      "package.json",
      () => file(f.toolkit, "package.json", JSON.stringify({ packageManager: "pnpm@10.2.0" })),
    ],
    ["RUNNER_OS", () => {}, { RUNNER_OS: "macOS" }],
    ["RUNNER_ARCH", () => {}, { RUNNER_ARCH: "ARM64" }],
  ]) {
    apply();
    const { key } = f.plan(options);
    assert.match(key, /^agents-toolkit-[^-]+-[^-]+-[0-9a-f]{24}$/u);
    assert.equal(keys.includes(key), false, `${label} did not change the cache key`);
    keys.push(key);
  }

  const removed = f.command("python");
  assert.equal(removed.status, 2);
  assert.match(removed.stderr, /^usage: agents-toolkit \{/u);
  assert.doesNotMatch(removed.stderr, /\bpython\b/u);
});

test("runtime cache saves only on hosted schedules and default-branch pushes when enabled", (t) => {
  const f = fixture(t);
  f.pack();
  f.ok("unpack");
  const cases = [
    [{ GITHUB_EVENT_NAME: "pull_request" }, ["true", "false"]],
    [{ GITHUB_EVENT_NAME: "schedule" }, ["true", "true"]],
    [{ GITHUB_EVENT_NAME: "schedule", INPUT_CACHE: "false" }, ["false", "false"]],
    [{ GITHUB_EVENT_NAME: "schedule", RUNNER_ENVIRONMENT: "self-hosted" }, ["false", "false"]],
    [{ GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, ["true", "true"]],
    [{ GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/feature" }, ["true", "false"]],
  ];
  for (const [env, expected] of cases) {
    const { restore, save } = f.plan({ INPUT_SAVE: "true", ...env });
    assert.deepEqual([restore, save], expected, JSON.stringify(env));
  }
});

test("restore refuses a missing artifact or malformed revision stamp", (t) => {
  const f = fixture(t);
  const missing = f.command("unpack", { DOWNLOAD_OUTCOME: "failure" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /download step failed.*re-run all jobs/u);
  f.pack({ stamp: `${revision}\n${revision}` });
  const malformed = f.command("unpack");
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /candidate-revision holding one 40-hex commit/u);
});

test("a mise download must match its pinned checksum before installation", async (t) => {
  const f = fixture(t);
  const sha256 = createHash("sha256").update(miseScript).digest("hex");
  const pin = {
    version: "1.2.3",
    assets: { [`${process.platform}-${process.arch}`]: { name: "fixture-asset", sha256 } },
  };
  const savedTemp = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = f.temp;
  try {
    await assert.rejects(
      installMise(async () => new Response("changed binary"), pin),
      /does not match its pinned checksum/u
    );
    assert.equal(existsSync(f.mise), false);
    await installMise(async (url) => {
      assert.equal(
        url,
        "https://github.com/jdx/mise/releases/download/v1.2.3/mise-v1.2.3-fixture-asset"
      );
      return new Response(miseScript);
    }, pin);
    assert.equal(readFileSync(f.mise, "utf8"), miseScript);
  } finally {
    if (savedTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = savedTemp;
  }
});

test("mise rejects an unsupported platform before downloading", async () => {
  const download = () => assert.fail("download attempted for an unsupported platform");
  await assert.rejects(installMise(download, { version: "1.2.3", assets: {} }), {
    message: `agents-toolkit pins no mise download for ${process.platform}-${process.arch}`,
  });
});

test("host linking recognizes mounted and symlinked host directories and rejects an escaping toolkit link", (t) => {
  const f = fixture(t);
  const users = join(f.root, "Users");
  const mount = (name) => `31 20 0:9 / ${name} rw - ext4 device rw\n`;
  const mountFile = file(f.root, "mountinfo", mount("/"));
  assert.equal(hostMountReachable(mountFile, users), false);
  writeFileSync(mountFile, mount("/") + mount(users + "/Shared/agents"));
  assert.equal(hostMountReachable(mountFile, users), true);
  writeFileSync(mountFile, mount("/"));
  symlinkSync(f.temp, users);
  assert.equal(hostMountReachable(mountFile, users), true);
  f.pack();
  f.ok("unpack");
  symlinkSync(f.root, join(f.toolkit, "escape"));
  const denied = f.command("host-link", { HOST_LINK: "escape" });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /the toolkit has no escape/u);
});
