import { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// What the stamp*.test.mjs files beside stamp.mjs share. They go wherever the script is
// copied, so a repo's copy stays tested.
//
// Every case builds a git repo in a temporary folder and runs offline. It needs Node and
// git, and nothing else. Tracing is off except in the end-to-end cases, which skip where
// strace cannot trace.

export const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'stamp.mjs');

// Loaded lazily so a missing script fails each case with its own message.
export const lib = () => import(SCRIPT);

// Every temporary folder a case makes, removed when the run ends.
export const temps = [];
export const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

// The machine's git config can turn on commit signing, and a signer that is
// missing or refuses would fail every commit. Each repo here turns it off.
export const NO_SIGN = ['-c', 'commit.gpgsign=false'];

export const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

export const write = (repo, path, text) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

export const config = (repo, tasks) => write(repo, 'stamp.config.json', JSON.stringify({ tasks }, null, 2));

/** A repo with two source files and the given tasks, committed. */
export function makeRepo(tasks, files = {}) {
  const repo = tempDir('stamped-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'user.name', 'someone');
  git(repo, 'config', 'user.email', 'someone@example.com');
  for (const [path, text] of Object.entries({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n', ...files })) write(repo, path, text);
  config(repo, tasks);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'start');
  return repo;
}

/** Runs the script in `repo` with a bare environment, so no STAMP_RUNNER leaks in. */
export function stamp(repo, args, env = {}, script = SCRIPT) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: repo, ...env },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

export const stampOf = (repo, task) => JSON.parse(readFileSync(join(repo, '.stamps', `${task}.json`), 'utf-8'));
export const hasStamp = (repo, task) => existsSync(join(repo, '.stamps', `${task}.json`));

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

/** The `run: |` script of the step with this name, read without a YAML parser. */
export const step = (name) => {
  const lines = workflowText().split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `the workflow has no step named "${name}"`);
  const indent = lines[at].indexOf('-') + 2;
  let runAt = -1;
  for (let i = at + 1; i < lines.length && runAt < 0; i++) {
    if (lines[i].trim().startsWith('- ')) break;
    if (lines[i].slice(indent) === 'run: |') runAt = i;
  }
  assert.ok(runAt >= 0, `the step "${name}" has no run: | script`);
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

// The paths a run lists as read but not declared.
export const undeclared = (out) => (out.match(/READ BUT NOT DECLARED[^\n]*\n((?:\s{6}\S.*\n)*)/)?.[1] ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

// What a traced case needs, as each test's `skip`: false where it is there, or why it is not.
export async function traceNeeds() {
  const { straceAvailable } = await lib().catch(() => ({ straceAvailable: () => false }));
  const skip = existsSync(SCRIPT) && !straceAvailable() ? 'strace is absent or cannot trace here' : false;
  // A program to copy into a repo: run by its copy's name, only the exec shows a read of it.
  // It has to run under another name, which a multi-call binary such as busybox does not.
  const TRUE = ['/bin/true', '/usr/bin/true'].find((f) => {
    if (!existsSync(f)) return false;
    const tool = join(tempDir('tool-'), 'tool');
    copyFileSync(f, tool);
    return spawnSync(tool).status === 0;
  });
  const noTool = skip || (TRUE ? false : 'no `true` here runs under another name');
  const noPython = skip || (spawnSync('python3', ['-c', '']).status === 0 ? false : 'python3 is absent');
  // The swap needs ctypes and a libc with renameat2 as well, so try one in a scratch folder.
  const noSwap =
    noPython ||
    (() => {
      let dir;
      try {
        dir = mkdtempSync(join(tmpdir(), 'stamp-swap-'));
        writeFileSync(join(dir, 'a.txt'), 'a');
        writeFileSync(join(dir, 'b.txt'), 'b');
        const r = spawnSync('python3', ['-c', swap], { cwd: dir, stdio: 'ignore', timeout: 10000 });
        if (r.status === 0 && readFileSync(join(dir, 'a.txt'), 'utf8') === 'b') return false;
      } catch {
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
      return 'python3 cannot swap two names here';
    })();
  return { skip, TRUE, noTool, noPython, noSwap };
}

// A python3 line that swaps two names, a.txt and b.txt, in the folder it runs in.
export const swap = `import ctypes; l=ctypes.CDLL(None, use_errno=True); assert l.renameat2(-100, b'a.txt', -100, b'b.txt', 2) == 0`;

// What a run says the task did to something from before the run, such as "renamed config.json".
export const changed = (out) => out.match(/^CHANGED\s+t: the task (.+), which was there before the run \(\w+\)\. No stamp written\.$/m)?.[1] ?? null;
export const refusedFor = (repo, args = ['run']) => {
  const r = stamp(repo, args);
  assert.equal(r.status, 1, r.out);
  assert.ok(!hasStamp(repo, 't'), r.out);
  assert.doesNotMatch(r.out, /READ BUT NOT DECLARED|PROBED/, 'the reading ends at the call that broke the rule');
  return changed(r.out) ?? assert.fail(`no CHANGED line:\n${r.out}`);
};
