import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {hostMountReachable, installMise} from './restore.mjs';

const entry = fileURLToPath(new URL('./restore.mjs', import.meta.url));
const revision = 'a'.repeat(40);
const corepack = 'skills/repo-runtime/scripts/ensure-corepack.sh';
const nodeVersion = '26.1.0';
const nodeRuntime = {kind: 'node', version_source: '.node-version'};
const pythonRuntime = {kind: 'python', version_source: 'tools/python-series'};

function file(root, name, data, mode) {
  const path = join(root, name);
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, data, {mode});
  return path;
}

const miseScript = `#!${process.execPath}
const {appendFileSync, mkdirSync, readFileSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const args = process.argv.slice(2);
const [command, spec] = args;
appendFileSync(process.env.MISE_LOG, JSON.stringify(args) + '\\n');
if (command === 'install' && spec.startsWith('node@')) {
  const version = spec.split('@')[1];
  const bin = join(process.env.MISE_FIXTURE, spec, 'bin');
  mkdirSync(bin, {recursive: true});
  writeFileSync(join(bin, 'node'), '#!/bin/sh\\nprintf "%s\\\\n" "v' + version + '"\\n', {mode: 0o755});
} else if (command === 'ls') {
  console.log(JSON.stringify(['3.13.20', '3.14.9', '3.14.10'].map(version => ({version}))));
} else if (command === 'where') {
  const prefix = join(process.env.MISE_FIXTURE, spec);
  if (spec.startsWith('python@')) {
    mkdirSync(join(prefix, 'bin'), {recursive: true});
    writeFileSync(join(prefix, 'bin', 'python3.14'), '#!/bin/sh\\nexit 0\\n', {mode: 0o755});
  }
  console.log(prefix);
} else {
  process.exitCode = 1;
}
`;

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'restore-toolkit-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const temp = join(root, 'runner temp');
  mkdirSync(temp);
  const toolkit = join(temp, 'agents-toolkit');
  const staging = join(root, 'staging');
  const archive = join(temp, 'agents-toolkit.tar');
  const state = join(root, 'mise-fixture');
  const log = join(root, 'mise.log');
  const output = join(root, 'github-output');
  const exported = join(root, 'github-env');
  const pathFile = join(root, 'github-path');
  const env = {
    ...process.env, RUNNER_TEMP: temp, RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge', DEFAULT_BRANCH: 'main',
    GITHUB_OUTPUT: output, GITHUB_ENV: exported, GITHUB_PATH: pathFile, INPUT_CACHE: 'true', INPUT_SAVE: 'false',
    CACHE_SAVE: 'false', MISE_LOG: log, MISE_FIXTURE: state,
  };
  delete env.INPUT_PYTHON;
  function command(name, options) {
    return spawnSync(process.execPath, [entry, name], {env: {...env, ...options}, encoding: 'utf8', timeout: 15_000});
  }
  function ok(name, options) {
    const result = command(name, options);
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return result.stdout;
  }
  const pack = ({runtimes = {}, files = {}, stamp = revision} = {}) => {
    file(staging, '.candidate-revision', stamp + '\n');
    file(staging, '.node-version', nodeVersion + '\n');
    file(staging, 'package.json', JSON.stringify({packageManager: 'pnpm@10.1.0'}));
    file(staging, '.repository.json', JSON.stringify({runtime: nodeRuntime, ...runtimes}));
    file(staging, corepack, '#!/bin/sh\nset -eu\nprintf "#!/bin/sh\\nexit 0\\n" > "$1/bin/pnpm"\nchmod +x "$1/bin/pnpm"\n', 0o755);
    for (const [name, data] of Object.entries(files)) file(staging, name, data);
    execFileSync('tar', ['-cf', archive, '-C', staging, '.']);
  };
  const receipt = path => Object.fromEntries(readFileSync(path, 'utf8').trimEnd().split('\n').map(line => {
    const separator = line.indexOf('=');
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  const plan = options => {
    ok('plan', options);
    return receipt(output);
  };
  return {
    root, temp, toolkit, archive, state, log, output, exported, pathFile, pack, ok, command, receipt, plan,
    mise: join(temp, 'mise/bin/mise'),
  };
}

test('a toolkit that declares no Python restores Node and pnpm without a Python pin or PATH update', t => {
  const f = fixture(t);
  f.pack();
  f.ok('unpack');
  const {python, prefix} = f.plan();
  assert.equal(python, 'false');
  assert.match(prefix, /^agents-toolkit-Linux-X64-[0-9a-f]{24}-$/u);
  file(f.temp, 'mise/bin/mise', miseScript, 0o755);
  f.ok('node');
  f.ok('export');
  const node = join(f.state, `node@${nodeVersion}/bin/node`);
  assert.deepEqual(f.receipt(f.exported), {
    AGENTS_REPO: f.toolkit, AGENTS_ARCHIVE: f.archive, AGENTS_NODE: node, REPO_RUNTIME_MISE_BIN: f.mise,
  });
  assert.equal(execFileSync(node, ['--version'], {encoding: 'utf8'}).trim(), `v${nodeVersion}`);
  assert.equal(existsSync(f.pathFile), false);
  assert.deepEqual(readFileSync(f.log, 'utf8').trim().split('\n').map(JSON.parse),
    [['install', `node@${nodeVersion}`], ['where', `node@${nodeVersion}`], ['where', `node@${nodeVersion}`]]);
});

test('a declared Python is read from its version source and uses the newest matching installed patch', t => {
  const f = fixture(t);
  f.pack({
    runtimes: {additional_runtimes: [pythonRuntime]},
    files: {[pythonRuntime.version_source]: '3.14\n', '.python-version': '3.13\n'},
  });
  f.ok('unpack');
  assert.equal(f.plan().python, 'true');
  file(f.temp, 'mise/bin/mise', miseScript, 0o755);
  f.ok('python');
  assert.equal(f.receipt(f.output).patch, '3.14.10');
  assert.deepEqual(readFileSync(f.log, 'utf8').trim().split('\n').map(JSON.parse),
    [['ls', '--installed', 'python', '--json'], ['where', 'python@3.14.10']]);
});

test('malformed runtime declarations identify the toolkit repository file', t => {
  const f = fixture(t);
  f.pack();
  f.ok('unpack');
  for (const [declaration, diagnostic] of [
    [{}, /\.repository\.json has an invalid runtime/u],
    [{runtime: nodeRuntime, additional_runtimes: [null]}, /\.repository\.json has an invalid runtime/u],
    [{runtime: nodeRuntime, additional_runtimes: [{kind: 'python'}]}, /\.repository\.json declares Python without a version_source/u],
  ]) {
    file(f.toolkit, '.repository.json', JSON.stringify(declaration));
    const result = f.command('plan');
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
  }
});

test('the cache prefix follows the Node, pnpm, and declared Python pins and ignores an undeclared Python version file', t => {
  const f = fixture(t);
  f.pack();
  f.ok('unpack');
  const undeclared = f.plan();
  file(f.toolkit, '.python-version', '3.14\n');
  file(f.toolkit, 'package.json', JSON.stringify({packageManager: 'pnpm@10.1.0', scripts: {build: 'true'}}));
  assert.deepEqual(f.plan(), undeclared);
  assert.equal(undeclared.python, 'false');

  file(f.toolkit, pythonRuntime.version_source, '3.14\n');
  file(f.toolkit, '.repository.json', JSON.stringify({runtime: pythonRuntime, additional_runtimes: [nodeRuntime]}));
  const declared = f.plan();
  assert.equal(declared.python, 'true');
  assert.match(declared.prefix, /^agents-toolkit-Linux-X64-[0-9a-f]{24}-$/u);
  assert.notEqual(declared.prefix, undeclared.prefix);
  assert.deepEqual(f.plan({INPUT_PYTHON: 'false'}), undeclared);
  const prefixes = [undeclared.prefix, declared.prefix];
  for (const [name, data] of [
    [pythonRuntime.version_source, '3.15\n'],
    ['.node-version', '26.2.0\n'],
    ['package.json', JSON.stringify({packageManager: 'pnpm@10.2.0'})],
  ]) {
    file(f.toolkit, name, data);
    const {prefix} = f.plan();
    assert.equal(prefixes.includes(prefix), false, `${name} did not change the cache prefix`);
    prefixes.push(prefix);
  }
});

test('runtime cache saves only on hosted schedules and default-branch pushes when enabled', t => {
  const f = fixture(t);
  f.pack();
  f.ok('unpack');
  const cases = [
    [{GITHUB_EVENT_NAME: 'pull_request'}, ['true', 'false']],
    [{GITHUB_EVENT_NAME: 'schedule'}, ['true', 'true']],
    [{GITHUB_EVENT_NAME: 'schedule', INPUT_CACHE: 'false'}, ['false', 'false']],
    [{GITHUB_EVENT_NAME: 'schedule', RUNNER_ENVIRONMENT: 'self-hosted'}, ['false', 'false']],
    [{GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main'}, ['true', 'true']],
    [{GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature'}, ['true', 'false']],
  ];
  for (const [env, expected] of cases) {
    const {restore, save} = f.plan({INPUT_SAVE: 'true', ...env});
    assert.deepEqual([restore, save], expected, JSON.stringify(env));
  }
});

test('restore refuses a missing artifact or malformed revision stamp', t => {
  const f = fixture(t);
  const missing = f.command('unpack', {DOWNLOAD_OUTCOME: 'failure'});
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /download step failed.*re-run all jobs/u);
  f.pack({stamp: `${revision}\n${revision}`});
  const malformed = f.command('unpack');
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /candidate-revision holding one 40-hex commit/u);
});

test('a mise download must match its pinned checksum before installation', async t => {
  const f = fixture(t);
  const sha256 = createHash('sha256').update(miseScript).digest('hex');
  const pin = {version: '1.2.3', assets: {[`${process.platform}-${process.arch}`]: {name: 'fixture-asset', sha256}}};
  const savedTemp = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = f.temp;
  try {
    await assert.rejects(installMise(async () => new Response('changed binary'), pin), /does not match its pinned checksum/u);
    assert.equal(existsSync(f.mise), false);
    await installMise(async url => {
      assert.equal(url, 'https://github.com/jdx/mise/releases/download/v1.2.3/mise-v1.2.3-fixture-asset');
      return new Response(miseScript);
    }, pin);
    assert.equal(readFileSync(f.mise, 'utf8'), miseScript);
  } finally {
    if (savedTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = savedTemp;
  }
});

test('mise rejects an unsupported platform before downloading', async () => {
  const download = () => assert.fail('download attempted for an unsupported platform');
  await assert.rejects(installMise(download, {version: '1.2.3', assets: {}}), {
    message: `agents-toolkit pins no mise download for ${process.platform}-${process.arch}`,
  });
});

test('host linking recognizes mounted and symlinked host directories and rejects an escaping toolkit link', t => {
  const f = fixture(t);
  const users = join(f.root, 'Users');
  const mount = name => `31 20 0:9 / ${name} rw - ext4 device rw\n`;
  const mountFile = file(f.root, 'mountinfo', mount('/'));
  assert.equal(hostMountReachable(mountFile, users), false);
  writeFileSync(mountFile, mount('/') + mount(users + '/Shared/agents'));
  assert.equal(hostMountReachable(mountFile, users), true);
  writeFileSync(mountFile, mount('/'));
  symlinkSync(f.temp, users);
  assert.equal(hostMountReachable(mountFile, users), true);
  f.pack();
  f.ok('unpack');
  symlinkSync(f.root, join(f.toolkit, 'escape'));
  const denied = f.command('host-link', {HOST_LINK: 'escape'});
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /the toolkit has no escape/u);
});
