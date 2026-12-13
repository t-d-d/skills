import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// What the stamp*.test.mjs files beside stamp.mjs share. They go wherever the script is
// copied, so a repo's copy stays tested.
//
// Every case builds a git repo in a temporary folder and runs offline. It needs Node and
// git, and nothing else. A case that runs a task enforced skips where this machine cannot
// enforce: it needs Linux with Landlock ABI 2 or later, python3 and strace.

export const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'stamp.mjs');

// Loaded lazily so a missing script fails each case with its own message.
export const lib = () => import(SCRIPT);

// Every temporary folder a case makes, removed when the process exits. The cleanup is set up
// by the first call, not as this file loads, and waits for the exit: an after() hook would
// belong to whichever test made the first folder.
export const temps = [];
export const tempDir = (prefix) => {
  if (!temps.length) process.once('exit', () => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

// The machine's git config can turn on commit signing, and a signer that is
// missing or refuses would fail every commit. Each repo here turns it off.
export const NO_SIGN = ['-c', 'commit.gpgsign=false'];

/** Runs git in `cwd` and gives its output. A last argument that is an object sets `env`, added to this process's, and `input`. */
export const git = (cwd, ...args) => {
  const last = args.at(-1);
  const { env, input } = last && typeof last === 'object' && !Array.isArray(last) ? args.pop() : {};
  assert.ok(args.every((a) => typeof a === 'string'), `git takes its arguments one by one: ${JSON.stringify(args)}`);
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', input, env: env && { ...process.env, ...env } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** Makes `repo` a git repo on main, with commit signing off and a committer named. */
export const initRepo = (repo) => {
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'user.name', 'someone');
  git(repo, 'config', 'user.email', 'someone@example.com');
};

export const write = (repo, path, text) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

export const config = (repo, tasks) => write(repo, 'stamp.config.json', JSON.stringify({ tasks }, null, 2));

/** A repo with two source files and the given tasks, committed. */
export function makeRepo(tasks, files = {}) {
  const repo = tempDir('stamped-');
  initRepo(repo);
  for (const [path, text] of Object.entries({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n', ...files })) write(repo, path, text);
  config(repo, tasks);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'start');
  return repo;
}

/** Runs the script in `repo` with a bare environment, so nothing from this process's leaks in. */
export function stamp(repo, args, env = {}, script = SCRIPT) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: repo, ...env },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** The folder of stamps a plain run remembers on this machine: `stamps` in the repo's git folder. */
export const localStore = (repo) => join(git(repo, 'rev-parse', '--absolute-git-dir'), 'stamps');

// The stamp a plain run wrote, in the local store, and whether there is one.
export const stampOf = (repo, task) => JSON.parse(readFileSync(join(localStore(repo), `${task}.json`), 'utf-8'));
export const hasStamp = (repo, task) => existsSync(join(localStore(repo), `${task}.json`));

// The stamp in .stamps, which only run --write writes, and whether there is one.
export const committedOf = (repo, task) => JSON.parse(readFileSync(join(repo, '.stamps', `${task}.json`), 'utf-8'));
export const hasCommitted = (repo, task) => existsSync(join(repo, '.stamps', `${task}.json`));

/**
 * Puts a stamp in .stamps as run --write would leave it, from the one a plain run wrote, with
 * `over` written over its keys. A run --write needs a machine that can enforce, and this does not.
 */
export const commitStamp = (repo, task, over = { enforced: true }) =>
  write(repo, `.stamps/${task}.json`, `${JSON.stringify({ ...stampOf(repo, task), ...over }, null, 2)}\n`);

/** A plain run that does not enforce, as on a machine that cannot: it is quicker, and runs anywhere. */
export const runUnenforced = (repo, args = [], env = {}) => stamp(repo, ['run', ...args], { STAMP_LANDLOCK_MAX_ABI: '1', ...env });

/**
 * Leaves .stamps as run --write would, on any machine: a plain run that does not enforce, then
 * each stamp it remembered moved to .stamps and marked enforced, as the field can be by hand.
 */
export const runToStamps = (repo, args = [], env = {}) => {
  const r = runUnenforced(repo, args, env);
  const dir = localStore(repo);
  for (const file of existsSync(dir) ? readdirSync(dir) : []) {
    const task = file.replace(/\.json$/, '');
    commitStamp(repo, task);
    rmSync(join(dir, file));
  }
  return r;
};

export const PASS = { run: 'cat src/a.txt', inputs: ['src/**'] };

/**
 * A repo where web/ serves files from shared/ through tracked symlinks, one to a folder and
 * one to a file. shared2/ holds other text for a link to be repointed at.
 */
export function makeLinkedRepo(task, files = {}) {
  const repo = makeRepo(
    { t: task },
    { 'shared/fonts/a.txt': 'font\n', 'shared/app.js': 'app\n', 'shared2/fonts/a.txt': 'other font\n', ...files },
  );
  mkdirSync(join(repo, 'web'), { recursive: true });
  symlinkSync('../shared/fonts', join(repo, 'web/fonts'));
  symlinkSync('../shared/app.js', join(repo, 'web/app.js'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'links');
  return repo;
}
export const LINKED = { run: 'cat web/fonts/a.txt web/app.js > /dev/null', inputs: ['shared/**', 'web/**'] };

// A task that builds a file the repo commits: out/a.txt is src/a.txt in capitals.
export const BUILD = { run: 'mkdir -p out && tr a-z A-Z < src/a.txt > out/a.txt', inputs: ['src/**'], outputs: ['out/**'] };

// The example workflow's steps, read and run as a GitHub runner runs them.
export const WORKFLOW = join(dirname(SCRIPT), 'assets', 'github-workflow.yml');
export const workflowText = () => readFileSync(WORKFLOW, 'utf-8');

/** The script of the workflow step with this name, `run: <command>` or `run: |`, read without a YAML parser. */
export const step = (name, text = workflowText()) => {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `the workflow has no step named "${name}"`);
  const indent = lines[at].indexOf('-') + 2;
  let runAt = -1;
  for (let i = at + 1; i < lines.length && runAt < 0; i++) {
    if (lines[i].trim().startsWith('- ')) break;
    const one = lines[i].slice(indent).match(/^run: (?![|>][-+0-9]*$)(.+)$/);
    if (one) return one[1];
    if (lines[i].slice(indent) === 'run: |') runAt = i;
  }
  assert.ok(runAt >= 0, `the step "${name}" has no run: script`);
  const body = [];
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() && l.search(/\S/) <= indent) break;
    body.push(l.slice(indent + 2));
  }
  return body.join('\n');
};

// The bash a GitHub runner gives a run: step, with `env` and PATH only.
export const runStep = (name, env, cwd) =>
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step(name)], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf-8',
    cwd,
  });

/**
 * A tree as scanTree gives one, built from names: a string is a file, a name ending in "/" is a
 * folder, and [name, text] is a link. The folders above each name are added.
 */
export const tree = (...names) => {
  const t = new Map();
  const add = (rel, entry) => {
    for (let d = dirname(rel); d !== '.'; d = dirname(d)) if (!t.has(d)) t.set(d, { kind: 'd' });
    t.set(rel, entry);
  };
  for (const n of names) {
    if (Array.isArray(n)) add(n[0], { kind: 'l', link: n[1] });
    else if (n.endsWith('/')) add(n.slice(0, -1), { kind: 'd' });
    else add(n, { kind: 'f' });
  }
  return t;
};

// The paths an enforced run lists as refused reads.
export const refusedReads = (out) => (out.match(/refused reads \(\d+\):\n((?:\s{6}\S.*\n?)*)/)?.[1] ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

/** Whether a tracer is attached to this process, as the strace of an enforced stamp run is to the task. Linux alone says. */
export const traced = (status = '/proc/self/status') => {
  try {
    return /^TracerPid:\s*[1-9]/m.test(readFileSync(status, 'utf-8'));
  } catch {
    return false;
  }
};

// Why a case skips when it runs inside an enforced stamp run, as when a repo stamps these tests.
// That run's strace sees every kernel refusal below it, and cannot tell one a case provokes on
// purpose, in its own temporary repo, from one of its own task. And a traced process cannot run
// strace. `stamp audit` runs the tests untraced, so these cases run there.
export const TRACED = traced() && 'this process is traced, as in an enforced stamp run: strace cannot run here, and a refusal the case provokes would end that run REFUSED';

// What an enforced case needs, as each test's `skip`: false where it is there, or why it is not.
export async function enforceNeeds() {
  if (TRACED) return { skip: TRACED };
  const { enforcementGap } = await lib().catch(() => ({ enforcementGap: () => 'the script' }));
  const gap = existsSync(SCRIPT) ? enforcementGap() : null;
  return { skip: gap ? `enforcing a task's globs needs ${gap}, which is missing here` : false };
}
