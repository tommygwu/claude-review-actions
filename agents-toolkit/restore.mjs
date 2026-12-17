import {createHash} from 'node:crypto';
import {accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {append, cli, environment, flag, run} from '../lib/action-runtime.mjs';

const misePin = {
  version: '2026.9.15',
  assets: {
    'linux-x64': {name: 'linux-x64', sha256: '09ea631d6f3e7031d63606a0892dc4c796f9fb57f493bc45937f9f7113c88216'},
    'linux-arm64': {name: 'linux-arm64', sha256: '385e61f3e76a6781795eea541c45bba4cab32d137b84d961fa97f15cb4521156'},
    'darwin-arm64': {name: 'macos-arm64', sha256: 'ec1edd2d2644e737a3aef3eb549fcac02b42236827787e7183d9a9fe11583c97'},
  },
};
const releases = 'https://github.com/jdx/mise/releases/download';
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+$/u;

const temp = () => environment('RUNNER_TEMP');
const toolkit = () => join(temp(), 'agents-toolkit');
const archive = () => join(temp(), 'agents-toolkit.tar');
const mise = () => join(temp(), 'mise', 'bin', 'mise');
const readText = path => readFileSync(path, 'utf8');
const githubHosted = () => process.env.RUNNER_ENVIRONMENT === 'github-hosted';

function readToolkit(name) {
  const path = join(toolkit(), name);
  if (!existsSync(path)) throw new Error(`the toolkit has no ${name}`);
  return readText(path);
}

function readToolkitJson(name) {
  const content = readToolkit(name);
  try { return JSON.parse(content); } catch { throw new Error(`the toolkit ${name} is not valid JSON`); }
}

function declaredPython() {
  const declaration = readToolkitJson('.repository.json');
  const runtime = declaration?.runtime;
  const additional = declaration?.additional_runtimes ?? [];
  if (typeof runtime?.kind !== 'string' || !Array.isArray(additional) ||
      additional.some(entry => typeof entry?.kind !== 'string')) {
    throw new Error('the toolkit .repository.json has an invalid runtime or additional_runtimes declaration');
  }
  const python = [runtime, ...additional].find(({kind}) => kind === 'python');
  if (python && (typeof python.version_source !== 'string' || !python.version_source.trim())) {
    throw new Error('the toolkit .repository.json declares Python without a version_source');
  }
  return python;
}

function unpack() {
  if (!existsSync(archive())) {
    if (process.env.DOWNLOAD_OUTCOME === 'failure') {
      throw new Error('the agents-toolkit download step failed; see its log, then re-run all jobs if the artifact is missing');
    }
    throw new Error('artifact agents-toolkit is missing; re-run all jobs so the fetch job uploads it');
  }
  rmSync(toolkit(), {force: true, recursive: true});
  mkdirSync(toolkit(), {recursive: true});
  run('tar', ['-xf', archive(), '-C', toolkit()], {diagnostic: 'tar unpack'});
  const stamp = join(toolkit(), '.candidate-revision');
  const content = existsSync(stamp) ? readText(stamp) : '';
  if (!/^[0-9a-f]{40}\n?$/u.test(content)) throw new Error('the toolkit has no .candidate-revision holding one 40-hex commit');
  console.log(`Agents toolkit revision: ${content.trim()}`);
}

function pinDigest(python) {
  const {packageManager} = readToolkitJson('package.json');
  if (typeof packageManager !== 'string' || !packageManager) throw new Error('the toolkit package.json has no packageManager');
  const pins = {node: readToolkit('.node-version'), packageManager, mise: misePin};
  if (python) pins.python = readToolkit(python.version_source);
  return createHash('sha256').update(JSON.stringify(pins)).digest('hex').slice(0, 24);
}

function plan() {
  const python = flag('INPUT_PYTHON', 'true') ? declaredPython() : undefined;
  const cache = flag('INPUT_CACHE', 'true');
  const saving = flag('INPUT_SAVE', 'false');
  const prefix = `agents-toolkit-${environment('RUNNER_OS')}-${environment('RUNNER_ARCH')}-${pinDigest(python)}-`;
  const restore = cache && githubHosted();
  const trusted = process.env.GITHUB_EVENT_NAME === 'schedule' ||
    (process.env.GITHUB_EVENT_NAME === 'push' && Boolean(process.env.DEFAULT_BRANCH) &&
      process.env.GITHUB_REF === `refs/heads/${process.env.DEFAULT_BRANCH}`);
  const save = restore && saving && trusted;
  append('GITHUB_OUTPUT', {prefix, restore, save, python: Boolean(python)});
  console.log(`Runtime cache: prefix ${prefix}, restore ${restore}, save ${save}`);
}

export async function installMise(download = fetch, {version, assets} = misePin) {
  const platform = `${process.platform}-${process.arch}`;
  const asset = assets[platform];
  if (!asset) throw new Error(`agents-toolkit pins no mise download for ${platform}`);
  const url = `${releases}/v${version}/mise-v${version}-${asset.name}`;
  let content;
  try {
    const response = await download(url, {signal: AbortSignal.timeout(120_000)});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    content = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(`cannot download ${url}: ${error.message}`);
  }
  if (createHash('sha256').update(content).digest('hex') !== asset.sha256) {
    throw new Error(`mise ${version} ${asset.name} does not match its pinned checksum`);
  }
  const target = mise();
  mkdirSync(dirname(target), {recursive: true});
  const staging = mkdtempSync(join(dirname(target), 'stage-'));
  try {
    const candidate = join(staging, 'mise');
    writeFileSync(candidate, content, {mode: 0o755});
    renameSync(candidate, target);
  } finally {
    rmSync(staging, {force: true, recursive: true});
  }
  console.log(`Installed mise ${version} (${asset.name}) at ${target}`);
}

function runMise(args, {offline = false, timeout = 120_000} = {}) {
  const env = {...process.env, MISE_CEILING_PATHS: dirname(temp())};
  if (offline) env.MISE_OFFLINE = '1';
  return run(mise(), args, {cwd: temp(), env, timeout, diagnostic: `mise ${args.join(' ')}`}).stdout.trim();
}

function nodePin() {
  const pin = readToolkit('.node-version').trim().replace(/^v/u, '');
  if (!versionPattern.test(pin)) throw new Error('the toolkit .node-version must hold one exact version');
  return pin;
}

function nodePrefix(pin) {
  const prefix = runMise(['where', `node@${pin}`], {offline: true});
  if (!isAbsolute(prefix)) throw new Error(`mise did not report an absolute path for Node ${pin}`);
  return prefix;
}

function provisionNode() {
  const pin = nodePin();
  runMise(['install', `node@${pin}`], {timeout: 600_000});
  const prefix = nodePrefix(pin);
  const bin = join(prefix, 'bin');
  const options = {
    cwd: toolkit(),
    env: {
      ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH ?? ''}`,
      COREPACK_DEFAULT_TO_LATEST: '0', COREPACK_ENABLE_PROJECT_SPEC: '1',
    },
  };
  run('bash', [join(toolkit(), 'skills/repo-runtime/scripts/ensure-corepack.sh'), prefix], {
    ...options, timeout: 180_000,
  });
  const version = run(join(bin, 'node'), ['--version'], options).stdout.trim();
  if (version !== `v${pin}`) throw new Error(`toolkit Node ${pin} reported ${version}`);
  run(join(bin, 'pnpm'), ['--version'], options);
}

function installedPatches(pin) {
  const output = runMise(['ls', '--installed', 'python', '--json'], {offline: true}) || '[]';
  let records;
  try { records = JSON.parse(output); } catch { throw new Error('mise ls --installed python --json did not print JSON'); }
  if (!Array.isArray(records) || records.some(record => !record || typeof record !== 'object' || Array.isArray(record))) {
    throw new Error('mise ls --installed python --json did not print a list of installs');
  }
  return records.map(record => record.version)
    .filter(version => typeof version === 'string' && versionPattern.test(version) && version.startsWith(pin + '.'))
    .sort((left, right) => Number(left.split('.')[2]) - Number(right.split('.')[2]));
}

function provisionPython() {
  const python = declaredPython();
  if (!python) throw new Error('the toolkit .repository.json does not declare Python');
  const source = python.version_source;
  const pin = readToolkit(source).trim();
  if (!/^\d+\.\d+$/u.test(pin)) throw new Error(`the toolkit ${source} must hold a MAJOR.MINOR series`);
  const saving = flag('CACHE_SAVE', 'false');
  let patches = installedPatches(pin);
  if (!patches.length || saving || !githubHosted()) {
    runMise(['install', `python@${pin}`], {timeout: 600_000});
    patches = installedPatches(pin);
  } else {
    console.log(`Using installed Python ${patches.at(-1)} (offline)`);
  }
  const patch = patches.at(-1);
  if (!patch) throw new Error(`no CPython ${pin} patch is installed`);
  if (saving) {
    for (const older of patches.slice(0, -1)) runMise(['uninstall', `python@${older}`]);
  }
  const prefix = runMise(['where', `python@${patch}`], {offline: true});
  accessSync(join(prefix, 'bin', `python${pin}`), constants.X_OK);
  append('GITHUB_OUTPUT', {patch});
  console.log(`Toolkit Python: ${patch}`);
}

function exportPaths() {
  const node = join(nodePrefix(nodePin()), 'bin', 'node');
  accessSync(node, constants.X_OK);
  append('GITHUB_ENV', {REPO_RUNTIME_MISE_BIN: mise(), AGENTS_REPO: toolkit(), AGENTS_NODE: node, AGENTS_ARCHIVE: archive()});
  console.log(`Exported AGENTS_REPO=${toolkit()} AGENTS_NODE=${node} AGENTS_ARCHIVE=${archive()}`);
}

function localStat(path) {
  try { return lstatSync(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function hostMountReachable(mountinfo = '/proc/self/mountinfo', users = '/Users') {
  if (!existsSync(mountinfo) || localStat(users)?.isSymbolicLink() || localStat(join(users, 'Shared'))?.isSymbolicLink()) return true;
  return readText(mountinfo).split('\n').some(line => {
    const mountpoint = line.split(/\s+/u)[4];
    return mountpoint === users || mountpoint?.startsWith(users + '/');
  });
}

function hostLink() {
  const subpath = process.env.HOST_LINK?.trim();
  if (!subpath || isAbsolute(subpath) || subpath.split('/').includes('..')) {
    throw new Error("host-link must be a relative toolkit subpath without '..'");
  }
  if (!githubHosted() && hostMountReachable()) {
    throw new Error('the runner can reach a host /Users mount; refusing to link /Users/Shared/agents');
  }
  const root = realpathSync(toolkit());
  const candidate = join(root, subpath);
  if (!existsSync(candidate)) throw new Error(`the toolkit has no ${subpath}`);
  const source = realpathSync(candidate);
  if (relative(root, source).split('/')[0] === '..') throw new Error(`the toolkit has no ${subpath}`);
  const target = resolve('/Users/Shared/agents', subpath);
  const current = localStat(target);
  if (current && !current.isSymbolicLink()) throw new Error(`${target} exists and is not a link; refusing to replace it`);
  run('sudo', ['mkdir', '-p', dirname(target)]);
  run('sudo', ['ln', '-sfn', source, target]);
  if (realpathSync(target) !== source) throw new Error(`${target} does not resolve to ${source}`);
  console.log(`Linked ${target} to ${source}`);
}

if (import.meta.main) await cli('agents-toolkit', {
  unpack, plan, mise: installMise, node: provisionNode, python: provisionPython, export: exportPaths, 'host-link': hostLink,
});
