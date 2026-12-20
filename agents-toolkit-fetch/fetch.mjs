import {
  closeSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve as absolute, sep } from "node:path";
import { append, cli, environment, flag, run } from "../lib/action-runtime.mjs";
import { GitHub, isObject, positiveId } from "../lib/github-api.mjs";
import { archiveMembers } from "./tar-members.mjs";

const commitPattern = /^[0-9a-f]{40}$/u;
const resolverPath = "scripts/companion-toolkit.mts";
const minimumGit = [2, 44];

const temporary = () => realpathSync(environment("RUNNER_TEMP"));
const workspaceProbe = () => join(environment("GITHUB_WORKSPACE"), ".agents-toolkit-probe");
const probe = () => join(temporary(), "agents-probe");
const archivePath = () => join(temporary(), "agents-toolkit.tar");
const partialPath = () => archivePath() + ".partial";
const readText = (path) => readFileSync(path, "utf8");

class Client extends GitHub {
  label = "agents-toolkit-fetch";
}

function client() {
  return new Client(
    process.env.GITHUB_API_URL || "https://api.github.com",
    environment("GITHUB_REPOSITORY"),
    process.env.FETCH_GITHUB_TOKEN
  );
}

function gitEnvironment(lazy = true) {
  const env = { ...process.env };
  delete env.FETCH_DEPLOY_KEY;
  delete env.FETCH_GITHUB_TOKEN;
  env.GIT_TERMINAL_PROMPT = "0";
  if (!lazy) env.GIT_NO_LAZY_FETCH = "1";
  return env;
}

function git(args, { cwd = probe(), lazy = false, ...options } = {}) {
  return run("git", ["--literal-pathspecs", ...args], {
    cwd,
    env: gitEnvironment(lazy),
    diagnostic: `git ${args[0]}`,
    ...options,
  }).stdout;
}

async function repositoryPrivate() {
  const value = process.env.FETCH_REPOSITORY_PRIVATE?.trim().toLowerCase();
  if (value === "true" || value === "false") return value === "true";
  const record = await client().get("");
  if (typeof record?.private !== "boolean")
    throw new Error("GitHub returned no repository visibility");
  return record.private;
}

async function check() {
  if (!process.env.FETCH_DEPLOY_KEY?.trim()) {
    throw new Error(
      "deploy-key is empty: the secret is unset or not passed to this run; fork and Dependabot pull requests receive no secrets, so run toolkit fetch only for same-repository pull requests"
    );
  }
  const output = run("git", ["--version"]).stdout.trim();
  const match = /(\d+)\.(\d+)/u.exec(output);
  if (!match) throw new Error(`cannot read the git version from ${output}`);
  const [major, minor] = match.slice(1).map(Number);
  if (major < minimumGit[0] || (major === minimumGit[0] && minor < minimumGit[1])) {
    throw new Error(
      `fetch needs git >= ${minimumGit.join(".")} (GIT_NO_LAZY_FETCH), found ${major}.${minor}`
    );
  }
  if (flag("FETCH_UPLOAD", "true") && !(await repositoryPrivate())) {
    throw new Error(
      "upload is true in a public repository, whose artifacts any signed-in GitHub user can download; set upload: false and restore in the same job"
    );
  }
}

function move() {
  const source = workspaceProbe();
  const target = probe();
  if (!existsSync(join(source, ".git")))
    throw new Error(`the agents probe checkout is missing at ${source}`);
  const { dev: sourceDevice } = lstatSync(source);
  rmSync(target, { force: true, recursive: true });
  if (sourceDevice === lstatSync(temporary()).dev) {
    renameSync(source, target);
  } else {
    cpSync(source, target, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    rmSync(source, { recursive: true });
  }
}

function resolver(args, timeout = 120_000) {
  const result = run(
    process.env.FETCH_RESOLVER_NODE || process.execPath,
    [join(probe(), resolverPath), ...args],
    { env: gitEnvironment(), timeout, diagnostic: args[0] }
  );
  process.stderr.write(result.stderr);
  return result.stdout;
}

export async function pullRequestBody(github = client) {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return "";
  const number = JSON.parse(readText(environment("GITHUB_EVENT_PATH")))?.pull_request?.number;
  if (!positiveId(number)) throw new Error("the pull_request event has no pull request number");
  const record = await github().get(`/pulls/${number}`);
  if (!isObject(record) || !Object.hasOwn(record, "body"))
    throw new Error(`GitHub returned no body for pull request #${number}`);
  if (record.body !== null && typeof record.body !== "string")
    throw new Error(`GitHub returned an invalid body for pull request #${number}`);
  return record.body ?? "";
}

async function resolveRevision() {
  const body = join(temporary(), "agents-toolkit-pr-body.txt");
  writeFileSync(body, await pullRequestBody());
  const output = resolver(
    [
      "agents-revision",
      "--probe",
      probe(),
      "--event",
      process.env.GITHUB_EVENT_NAME ?? "",
      "--body-file",
      body,
    ],
    600_000
  );
  process.stdout.write(output);
  const revisions = output
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("revision="))
    .map((line) => line.slice(9));
  if (revisions.length !== 1 || !commitPattern.test(revisions[0])) {
    throw new Error("agents-revision did not print exactly one revision=<40-hex commit> line");
  }
  append("GITHUB_OUTPUT", { revision: revisions[0] });
}

function missingObjects(revision) {
  const listing = git(["rev-list", "--objects", "--missing=print", revision]);
  return [
    ...new Set(
      listing
        .split("\n")
        .filter((line) => line.startsWith("?"))
        .map((line) => line.slice(1).split(" ")[0])
    ),
  ].sort();
}

function hydrate(revision) {
  const missing = missingObjects(revision);
  if (missing.length) {
    git(
      [
        "-c",
        "fetch.negotiationAlgorithm=noop",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "origin",
        "--stdin",
      ],
      { input: missing.join("\n") + "\n", timeout: 180_000 }
    );
    const remaining = missingObjects(revision);
    if (remaining.length)
      throw new Error(
        `${remaining.length} toolkit objects are still missing after hydration, for example ${remaining[0]}`
      );
  }
  console.log(`Hydrated ${missing.length} missing objects in one fetch`);
}

function parts(path) {
  return path.split("/").filter((part) => part && part !== ".");
}

function inside(parent, child) {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

async function containsKey(file, key) {
  if (!key.length) return false;
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(file)) {
    const window = Buffer.concat([tail, chunk]);
    if (window.includes(key)) return true;
    tail = window.subarray(Math.max(0, window.length - key.length + 1));
  }
  return false;
}

export async function verifyArchive(file, revision, expected, key) {
  const fd = openSync(file, "r");
  let commit;
  try {
    commit = run("git", ["get-tar-commit-id"], { fd }).stdout.trim();
  } finally {
    closeSync(fd);
  }
  if (commit !== revision)
    throw new Error(`the archive's embedded commit is ${commit || "<none>"}, not ${revision}`);
  const found = new Set();
  for (const { name, directory } of archiveMembers(file)) {
    const members = parts(name);
    if (name.startsWith("/") || members.includes(".."))
      throw new Error("an archive member leaves the archive root");
    if (members.includes(".git")) throw new Error("the archive holds git metadata");
    if (!directory) found.add(members.join("/"));
  }
  if (await containsKey(file, Buffer.from(key.trim())))
    throw new Error("the archive holds the deploy key");
  const absent = [...expected].filter((path) => !found.has(path)).sort();
  const extra = [...found].filter((path) => !expected.has(path)).sort();
  if (absent.length || extra.length) {
    throw new Error(
      `the archive differs from its profile: ${absent.length} files missing, ${extra.length} extra, for example ${absent[0] ?? extra[0]}`
    );
  }
  return found.size;
}

async function archive() {
  const revision = environment("FETCH_REVISION");
  const profile = process.env.FETCH_PROFILE || "default";
  if (!commitPattern.test(revision)) throw new Error("invalid toolkit revision");
  const selection = resolver([
    "toolkit-paths",
    "--probe",
    probe(),
    "--revision",
    revision,
    "--profile",
    profile,
  ])
    .split("\n")
    .filter(Boolean);
  if (!selection.length) throw new Error(`toolkit-paths listed no paths for profile ${profile}`);
  hydrate(revision);
  const file = partialPath();
  rmSync(file, { force: true });
  git(["archive", "--format=tar", "-o", file, revision, "--", ...selection]);
  const expected = new Set();
  const entries = git(["ls-tree", "-r", "-z", "--full-name", revision, "--", ...selection]);
  for (const row of entries.split("\0").filter(Boolean)) {
    const separator = row.indexOf("\t");
    if (row.slice(0, separator).split(" ")[1] === "blob") expected.add(row.slice(separator + 1));
  }
  const staging = mkdtempSync(join(temporary(), "agents-toolkit-stamps-"));
  try {
    const directories = git([
      "ls-tree",
      "-r",
      "-d",
      "-z",
      "--name-only",
      "--full-name",
      revision,
      "--",
      ...selection,
    ]);
    for (const directory of directories.split("\0").filter(Boolean))
      mkdirSync(join(staging, directory), { recursive: true });
    const stamped = resolver([
      "stamp",
      "--root",
      staging,
      "--revision",
      revision,
      "--profile",
      profile,
    ])
      .split("\n")
      .filter(Boolean);
    const names = stamped.map((path) => {
      if (!inside(staging, path) || !inside(staging, realpathSync(path)))
        throw new Error("the toolkit stamp left its staging folder");
      const name = relative(staging, path);
      expected.add(name);
      return name;
    });
    if (!names.length) throw new Error("stamp listed no toolkit stamps");
    run("tar", ["-rf", file, "-C", staging, "--", ...names], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }
  const count = await verifyArchive(file, revision, expected, process.env.FETCH_DEPLOY_KEY ?? "");
  renameSync(file, archivePath());
  console.log(`Archived ${count} toolkit files for profile ${profile} at ${revision}`);
}

const expandVars = (text) =>
  text.replace(
    /\$\{(\w+)\}|\$(\w+)/gu,
    (literal, braced, name) => process.env[braced ?? name] ?? literal
  );

function credentialPaths(checkout) {
  const config = join(checkout, ".git", "config");
  if (!existsSync(config)) return [];
  const configValue = (args) =>
    run("git", ["config", "--file", config, ...args], { max: 1 }).stdout;
  const command = configValue(["--get", "core.sshCommand"]).trim();
  const paths = [];
  const tokens = [...command.matchAll(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/gu)].map(([word]) =>
    word.replace(/["']/gu, "")
  );
  for (const [index, token] of tokens.entries()) {
    if (token === "-i" && tokens[index + 1]) paths.push(tokens[index + 1]);
    if (token.startsWith("UserKnownHostsFile="))
      paths.push(token.slice("UserKnownHostsFile=".length));
  }
  const includes = configValue(["--null", "--get-regexp", "^includeif\\..*\\.path$"]);
  for (const row of includes.split("\0").filter((record) => record.includes("\n")))
    paths.push(row.slice(row.indexOf("\n") + 1));
  return paths.map((path) => absolute(expandVars(path)));
}

function keyCopies(temp, key) {
  if (!key) return [];
  return readdirSync(temp, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(temp, entry.name))
    .filter((path) => lstatSync(path).size <= 65536 && readText(path).trim() === key);
}

function cleanup() {
  const temp = temporary();
  const checkouts = [workspaceProbe(), probe()];
  const failures = [];
  const attempt = (fn) => {
    try {
      fn();
    } catch (error) {
      failures.push(error.message);
    }
  };
  const credentials = new Set();
  for (const checkout of checkouts) {
    attempt(() => {
      for (const path of credentialPaths(checkout)) {
        const parent = dirname(path);
        if (!existsSync(parent)) continue;
        const canonical = join(realpathSync(parent), basename(path));
        if (canonical !== temp && inside(temp, canonical)) credentials.add(canonical);
      }
    });
  }
  for (const path of [...credentials, partialPath()]) attempt(() => rmSync(path, { force: true }));
  for (const checkout of checkouts)
    attempt(() => rmSync(checkout, { force: true, recursive: true }));
  const key = process.env.FETCH_DEPLOY_KEY?.trim();
  attempt(() => {
    for (const path of keyCopies(temp, key)) attempt(() => unlinkSync(path));
    const left =
      [...checkouts, ...credentials].filter(existsSync).length + keyCopies(temp, key).length;
    if (left) throw new Error(`cleanup left ${left} probe, credential, or deploy-key copies`);
  });
  if (failures.length)
    throw new Error(`${failures.length} cleanup failures, first: ${failures[0]}`);
  console.log("Removed the agents probe and every deploy-key copy");
}

if (import.meta.main)
  await cli("agents-toolkit-fetch", { check, move, resolve: resolveRevision, archive, cleanup });
