import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL, fileURLToPath } from "node:url";
import { verifyArchive } from "./fetch.mjs";

const entry = fileURLToPath(new URL("./fetch.mjs", import.meta.url));
const resolver = readFileSync(new URL("./fixtures/companion-toolkit.mts", import.meta.url), "utf8");
const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-key\n-----END OPENSSH PRIVATE KEY-----";
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: "pipe" }).trim();
const root = mkdtempSync(join(realpathSync(tmpdir()), "fetch-toolkit-"));
const origin = join(root, "origin.git");
let main, companion;

function file(folder, name, content) {
  const path = join(folder, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

const list = (includeCompanion) =>
  JSON.stringify({
    profiles: {
      default: ["readme.txt", ...(includeCompanion ? ["only-on-companion.txt"] : [])],
      openclaw: ["."],
    },
  });

before(() => {
  const source = join(root, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  const mainFiles = {
    ".github/toolkit-paths.json": list(false),
    "scripts/companion-toolkit.mts": resolver,
    "readme.txt": "Fixture repository\n",
    "packages/openclaw-shared/readme.txt": "Shared fixture\n",
    "tracked-key.txt": `${key}\n`,
  };
  for (const [name, content] of Object.entries(mainFiles)) file(source, name, content);
  symlinkSync("readme.txt", join(source, "linked-readme"));
  git(source, "add", "-A");
  git(source, "commit", "-qm", "main");
  main = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "-qb", "companion");
  file(source, ".github/toolkit-paths.json", list(true));
  file(source, "only-on-companion.txt", "companion file\n");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "companion");
  companion = git(source, "rev-parse", "HEAD");
  git(root, "init", "-q", "--bare", origin);
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(source, "push", "-q", origin, "main", "companion:refs/pull/7/head");
});

after(() => rmSync(root, { recursive: true, force: true }));

function fixture(t, { checkout = true, aliasAction = false } = {}) {
  const directory = mkdtempSync(join(root, "case-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const temp = join(directory, "runner temp");
  const workspace = join(directory, "workspace");
  const probe = join(workspace, ".agents-toolkit-probe");
  mkdirSync(temp);
  mkdirSync(workspace);
  const event = file(
    directory,
    "event.json",
    JSON.stringify({ pull_request: { number: 7, body: "" } })
  );
  const output = join(directory, "output");
  const env = {
    ...gitEnv,
    RUNNER_TEMP: temp,
    GITHUB_WORKSPACE: workspace,
    GITHUB_OUTPUT: output,
    GITHUB_EVENT_NAME: "push",
    GITHUB_EVENT_PATH: event,
    GITHUB_API_URL: "http://127.0.0.1:1",
    GITHUB_REPOSITORY: "test-owner/consumer",
    FETCH_DEPLOY_KEY: key,
    FETCH_UPLOAD: "false",
    FETCH_GITHUB_TOKEN: "fixture-token",
    FETCH_PROFILE: "",
    FETCH_REPOSITORY_PRIVATE: "",
  };
  const actionDirectory = join(directory, "linked-action");
  if (aliasAction) symlinkSync(dirname(entry), actionDirectory);
  const script = aliasAction ? join(actionDirectory, basename(entry)) : entry;
  const command = (name, options) =>
    spawnSync(process.execPath, [script, name], {
      env: { ...env, ...options },
      encoding: "utf8",
      timeout: 30_000,
    });
  const ok = (name, options) => {
    const result = command(name, options);
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return result.stdout;
  };
  const commandAsync = (name, options) =>
    new Promise((done, reject) => {
      execFile(
        process.execPath,
        [script, name],
        { env: { ...env, ...options }, timeout: 30_000 },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") reject(error);
          else done({ status: error?.code ?? 0, stdout, stderr });
        }
      );
    });
  if (checkout) {
    git(
      workspace,
      "clone",
      "-q",
      "--branch",
      "main",
      "--depth=1",
      "--filter=blob:none",
      "--no-checkout",
      pathToFileURL(origin).href,
      probe
    );
    git(probe, "sparse-checkout", "set", "--no-cone", "/scripts/companion-toolkit.mts");
    git(probe, "checkout", "-q", "main");
  }
  return {
    directory,
    temp,
    probe,
    output,
    archive: join(temp, "agents-toolkit.tar"),
    command,
    commandAsync,
    ok,
  };
}

function archiveFiles(f) {
  return execFileSync("tar", ["-tf", f.archive], { encoding: "utf8" })
    .trim()
    .split("\n")
    .filter((name) => !name.endsWith("/"))
    .sort();
}

function archiveCommit(f) {
  return execFileSync("git", ["get-tar-commit-id"], {
    input: readFileSync(f.archive),
    encoding: "utf8",
  }).trim();
}

function setCredentials(f) {
  const keyPath = file(f.temp, "checkout-key", `${key}\n`);
  const known = file(f.temp, "checkout-key_known_hosts", "github.com ssh-ed25519 AAAA\n");
  const include = file(f.temp, "git-credentials.config", "[http]\n");
  const copy = file(f.temp, "deploy-key-copy", `\n${key}\n`);
  git(
    f.probe,
    "config",
    "core.sshCommand",
    '"/usr/bin/ssh" -i "$RUNNER_TEMP/checkout-key" -o "UserKnownHostsFile=$RUNNER_TEMP/checkout-key_known_hosts"'
  );
  git(f.probe, "config", `includeIf.gitdir:${f.probe}/.git.path`, include);
  return [keyPath, known, include, copy, f.probe, join(f.temp, "agents-probe")];
}

test("default branch archives the declared profile and cleanup keeps the published tar", (t) => {
  const f = fixture(t);
  const cleanup = setCredentials(f);
  f.ok("move");
  f.ok("resolve");
  assert.equal(readFileSync(f.output, "utf8"), `revision=${main}\n`);
  f.ok("archive", { FETCH_REVISION: main });
  assert.deepEqual(archiveFiles(f), [".candidate-revision", "readme.txt"]);
  assert.equal(archiveCommit(f), main);
  f.ok("cleanup");
  for (const path of cleanup) assert.equal(existsSync(path), false, path);
  assert.equal(existsSync(f.archive), true);
});

test("one batch hydrates the objects before archiving with the origin unavailable", (t) => {
  const f = fixture(t);
  f.ok("move");
  f.ok("resolve");
  const probe = join(f.temp, "agents-probe");
  const fetchLog = join(f.directory, "fetches");
  const missingOrigin = pathToFileURL(join(f.directory, "unavailable.git")).href;
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shim = file(
    f.directory,
    "bin/git",
    `#!/bin/sh
set -e
if [ "$1" = --literal-pathspecs ] && [ "$4" = fetch ]; then
  test ! -e "$FIXTURE_FETCH_LOG"
  cat > "$FIXTURE_FETCH_LOG"
  "$FIXTURE_GIT" "$@" < "$FIXTURE_FETCH_LOG"
  "$FIXTURE_GIT" remote set-url origin "$FIXTURE_MISSING_ORIGIN"
  exit 0
fi
if [ "$1" = --literal-pathspecs ] && [ "$2" = archive ]; then
  test "$GIT_NO_LAZY_FETCH" = 1
  test "$("$FIXTURE_GIT" remote get-url origin)" = "$FIXTURE_MISSING_ORIGIN"
fi
exec "$FIXTURE_GIT" "$@"
`
  );
  chmodSync(shim, 0o755);
  f.ok("archive", {
    FETCH_REVISION: main,
    PATH: [dirname(shim), process.env.PATH].join(delimiter),
    FIXTURE_GIT: realGit,
    FIXTURE_FETCH_LOG: fetchLog,
    FIXTURE_MISSING_ORIGIN: missingOrigin,
  });
  assert.equal(git(probe, "remote", "get-url", "origin"), missingOrigin);
  assert.match(readFileSync(fetchLog, "utf8"), /^(?:[0-9a-f]{40}\n){2,}$/u);
  assert.deepEqual(archiveFiles(f), [".candidate-revision", "readme.txt"]);
  assert.equal(archiveCommit(f), main);
});

test("live pull request body selects the companion and reads its path list", async (t) => {
  const f = fixture(t);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push([request.url, request.headers.authorization]);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ body: "Fix it\nCompanion: tommygwu/agents#7\n" }));
  });
  t.after(() => server.close());
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  f.ok("move");
  const result = await f.commandAsync("resolve", {
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
    GITHUB_EVENT_NAME: "pull_request",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(requests, [["/repos/test-owner/consumer/pulls/7", "Bearer fixture-token"]]);
  assert.equal(readFileSync(f.output, "utf8"), `revision=${companion}\n`);
  f.ok("archive", { FETCH_REVISION: companion });
  assert.equal(archiveCommit(f), companion);
  assert.deepEqual(archiveFiles(f), [".candidate-revision", "only-on-companion.txt", "readme.txt"]);
});

test("resolution requires exactly one full revision line", (t) => {
  const f = fixture(t);
  f.ok("move");
  for (const output of [
    "reason=none",
    "revision=abc123",
    `revision=${main}\nrevision=${companion}`,
  ]) {
    file(
      f.temp,
      "agents-probe/scripts/companion-toolkit.mts",
      `console.log(${JSON.stringify(output)});\n`
    );
    const result = f.command("resolve");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /did not print exactly one revision/u);
    assert.equal(existsSync(f.output), false);
  }
});

test("full profile carries both revision stamps and refuses a tracked deploy key", (t) => {
  const f = fixture(t);
  const cleanup = setCredentials(f);
  f.ok("move");
  f.ok("resolve");
  const failure = f.command("archive", { FETCH_REVISION: main, FETCH_PROFILE: "openclaw" });
  assert.equal(failure.status, 1, failure.stderr);
  assert.match(failure.stderr, /archive holds the deploy key/u);
  assert.equal(existsSync(f.archive), false);
  assert.equal(existsSync(f.archive + ".partial"), true);
  f.ok("archive", {
    FETCH_REVISION: main,
    FETCH_PROFILE: "openclaw",
    FETCH_DEPLOY_KEY: "separate-fixture-key",
  });
  assert.equal(archiveCommit(f), main);
  assert.deepEqual(archiveFiles(f), [
    ".candidate-revision",
    ".github/toolkit-paths.json",
    "linked-readme",
    "packages/openclaw-shared/.candidate-revision",
    "packages/openclaw-shared/readme.txt",
    "readme.txt",
    "scripts/companion-toolkit.mts",
    "tracked-key.txt",
  ]);
  for (const stamp of [".candidate-revision", "packages/openclaw-shared/.candidate-revision"]) {
    assert.equal(
      execFileSync("tar", ["-xOf", f.archive, stamp], { encoding: "utf8" }),
      `${main}\n`
    );
  }
  f.ok("cleanup");
  for (const path of cleanup) assert.equal(existsSync(path), false, path);
});

test("archive verification recovers filenames escaped by tar", async (t) => {
  const f = fixture(t, { checkout: false });
  const names = ["literal\\n", "line\nbreak", `${"long-".repeat(20)}é\nfile`];
  git(f.directory, "init", "-q");
  for (const name of names) file(f.directory, name, "toolkit fixture\n");
  git(f.directory, "add", "--", ...names);
  git(f.directory, "commit", "-qm", "archive fixture");
  const revision = git(f.directory, "rev-parse", "HEAD");
  git(f.directory, "archive", "--format=tar", "-o", f.archive, revision);
  assert.equal(await verifyArchive(f.archive, revision, new Set(names), ""), names.length);
});

test("cleanup resolves aliased checkout credential paths and leaves external files", (t) => {
  const f = fixture(t);
  const cleanup = setCredentials(f);
  const alias = join(f.directory, "runner-temp-alias");
  symlinkSync(f.temp, alias);
  const outside = file(f.directory, "outside-known-hosts", "untouched");
  git(
    f.probe,
    "config",
    "core.sshCommand",
    `ssh -i "${alias}/checkout-key" -o "UserKnownHostsFile=${alias}/checkout-key_known_hosts" -o "UserKnownHostsFile=${outside}"`
  );
  git(
    f.probe,
    "config",
    `includeIf.gitdir:${f.probe}/.git.path`,
    join(alias, "git-credentials.config")
  );
  f.ok("cleanup");
  for (const path of cleanup) assert.equal(existsSync(path), false, path);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
});

test("fetch validates input before checkout even when started through a symlink", (t) => {
  const f = fixture(t, { checkout: false, aliasAction: true });
  const publicResult = f.command("check", {
    FETCH_UPLOAD: "true",
    FETCH_REPOSITORY_PRIVATE: "false",
  });
  assert.equal(publicResult.status, 1);
  assert.match(publicResult.stderr, /public repository/u);
  const noKey = f.command("check", { FETCH_DEPLOY_KEY: "" });
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /deploy-key is empty/u);
  f.ok("check", { FETCH_UPLOAD: "false", FETCH_REPOSITORY_PRIVATE: "false" });
});

test("fetch rejects Git 2.43 and accepts Git 2.44", (t) => {
  const f = fixture(t, { checkout: false });
  const shim = file(
    f.directory,
    "bin/git",
    '#!/bin/sh\n[ "$1" = --version ] && printf "git version %s\\n" "$FIXTURE_GIT_VERSION"\n'
  );
  chmodSync(shim, 0o755);
  const PATH = [dirname(shim), process.env.PATH].join(delimiter);
  const tooOld = f.command("check", { PATH, FIXTURE_GIT_VERSION: "2.43.7" });
  assert.equal(tooOld.status, 1, tooOld.stderr);
  assert.match(tooOld.stderr, /needs git >= 2\.44/u);
  f.ok("check", { PATH, FIXTURE_GIT_VERSION: "2.44.0" });
});

test("upload requires API proof of a private repository when event visibility is missing", async (t) => {
  const f = fixture(t, { checkout: false });
  const requests = [];
  let reply;
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(reply.code, { "content-type": "application/json" });
    response.end(JSON.stringify(reply.body));
  });
  t.after(() => server.close());
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const options = {
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
    FETCH_UPLOAD: "true",
  };
  const cases = [
    { code: 200, body: { private: true } },
    { code: 200, body: { private: false }, failure: /public repository/u },
    { code: 200, body: { id: 1 }, failure: /no repository visibility/u },
    { code: 403, body: {}, failure: /HTTP 403/u },
  ];
  for (const scenario of cases) {
    reply = scenario;
    const result = await f.commandAsync("check", options);
    assert.equal(result.status, scenario.failure ? 1 : 0, result.stderr);
    if (scenario.failure) assert.match(result.stderr, scenario.failure);
  }
  assert.deepEqual(
    requests,
    cases.map(() => "/repos/test-owner/consumer")
  );
});

test("cleanup with an empty deploy key preserves unrelated empty files", (t) => {
  const f = fixture(t);
  const empty = file(f.temp, "empty-file", "");
  f.ok("cleanup", { FETCH_DEPLOY_KEY: "" });
  assert.equal(readFileSync(empty, "utf8"), "");
  assert.equal(existsSync(f.probe), false);
});

test("cleanup reports malformed checkout configuration and still removes both probes and keys", (t) => {
  const f = fixture(t);
  const cleanup = setCredentials(f);
  cpSync(f.probe, join(f.temp, "agents-probe"), { recursive: true });
  file(f.probe, ".git/config", "[core\n\tbroken =\n");
  const partial = file(f.temp, "agents-toolkit.tar.partial", "discarded");
  const result = f.command("cleanup");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /cleanup failures?.*bad config/u);
  for (const path of [...cleanup, partial]) assert.equal(existsSync(path), false, path);
});
