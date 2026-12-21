#!/usr/bin/env node
// stamp.mjs: record a slow command's passing result in git, and rerun the command only when
// its input files change. The command is a check, or a build whose outputs the repo commits.
//
//   check  [task...]               Does a stamp still match the inputs, and the outputs still
//                                  match the stamp? Cheap. A task is fresh where its stamp in
//                                  .stamps is fresh and enforced, or the one this machine
//                                  remembers is fresh, which prints "fresh (here)". Otherwise
//                                  a stamp in .stamps that is not enforced prints UNENFORCED
//                                  and fails. One that cannot be read always fails.
//   run    [task...] [--force] [--write]
//                                  Run stale tasks with the kernel enforcing their globs
//                                  (Landlock, with strace to read what it refused), and
//                                  write stamps. A task that read a file its globs do not
//                                  declare gets none, and so does one that changed what was
//                                  there before it ran, outside its "scratch", "outputs" and
//                                  "results". Scratch is emptied before the task runs, and
//                                  its results are set aside. Only a stamped run --write
//                                  leaves the results the task wrote in the tree.
//                                  A task that reads another task's results exits 2.
//                                  A task listed before one whose "outputs" it reads exits 2.
//                                  A plain run remembers each stamp on this machine, in the
//                                  repo's git folder, and leaves .stamps as it is. Where it
//                                  cannot enforce, it runs unenforced, and the stamp says so.
//                                  --write writes .stamps, reads freshness from there alone,
//                                  and exits 1 before any task runs where the machine cannot
//                                  enforce. It copies a fresh enforced stamp this machine
//                                  remembers without running the task. With STAMP_KEY set,
//                                  --write signs each stamp it writes, and a stamp in .stamps
//                                  that is unsigned or does not verify is never fresh: check
//                                  prints UNSIGNED for it, unless this machine's own stamp is
//                                  fresh, and run --write runs its task.
//   discover <task>                Run one task unenforced under strace, list the files it
//                                  read that its globs do not declare and the declared ones
//                                  it never read, and write no stamp. Exits with the task's
//                                  exit status.
//   audit  [task...]               Rerun the tasks fresh in .stamps and write no stamp. Fail
//                                  if a stamp says pass and the rerun fails, or the rerun
//                                  writes an output that differs from the stamped one, or a
//                                  task's stamp there is not fresh and enforced, so it could
//                                  not be audited. A results file that differs from the
//                                  stamped one is printed and does not fail, and the results
//                                  are put back after.
//   list                           Show each task's state.
//   outputs [task...] [--nul] [--results]
//                                  Print each path the "outputs" of the tasks fresh in .stamps
//                                  match, one a line, or with --results each path their
//                                  "results" match.
//
// Config: stamp.config.json at the repo root. Stamps: .stamps/<task>.json, committed, and
// <git-dir>/stamps/<task>.json, which each clone and worktree keeps for itself.
// Needs Node 18 or later and git. Enforcing needs Linux with Landlock ABI 2 or later, python3,
// and strace 5.15 or later.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPolicy, enforced as underLandlock, landlockAbi } from './landlock.mjs';
import { DISCOVER_STRACE, REFUSAL_STRACE, printDiscovery, printRefusals, readDiscovery, readRefusals } from './refusals.mjs';

// The version of the hashing and coverage rules. It is part of every input hash, so raising
// it makes every stamp stale. Raise it only when a change here alters what a stamp vouches
// for: which files are hashed, how, or what a run accepts. A release that changes none of
// those leaves it alone, and existing stamps stay fresh. 13: files are counted by the repo's
// own .gitignore files alone, not by .git/info/exclude or a global core.excludesFile, so a
// file only those ignored may now be an input.
export const FORMAT = 13;

// The ignore rules git lists files by: the repo's .gitignore files, and not .git/info/exclude
// or the user's core.excludesFile, which differ from machine to machine.
export const OWN_IGNORES = '--exclude-per-directory=.gitignore';

const ALWAYS_IGNORED = (f) => f === '.git' || f.startsWith('.git/') || f === '.stamps' || f.startsWith('.stamps/');

const sha = (data) => createHash('sha256').update(data).digest('hex');
// A command the config or the arguments refuse. The CLI's entry prints it and exits 2.
class UsageError extends Error {}
const die = (msg) => {
  throw new UsageError(msg);
};

// ---------- signing ----------

/** A value as JSON with each object's keys sorted, so the text does not depend on how a file orders them. */
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : isObject(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));

/**
 * The signature a stamp in .stamps carries where STAMP_KEY is set: an HMAC-SHA256 in hex, keyed
 * by the key's bytes, over the task's name and every field of the stamp but `signature`. The
 * name is the one the stamp's file has, so a stamp copied to another task's file does not verify.
 */
export function signStamp(stamp, name, key) {
  const { signature, ...rest } = stamp;
  return createHmac('sha256', Buffer.from(key, 'utf8')).update(canonical({ task: name, stamp: rest })).digest('hex');
}

/** Whether a stamp's `signature` is the one `key` gives it, compared in constant time. */
export function verifyStamp(stamp, name, key) {
  if (typeof stamp.signature !== 'string') return false;
  const want = Buffer.from(signStamp(stamp, name, key), 'utf8');
  const got = Buffer.from(stamp.signature, 'utf8');
  return got.length === want.length && timingSafeEqual(got, want);
}

// ---------- globs ----------

export function globToRe(glob) {
  const g = glob.endsWith('/') ? `${glob}**` : glob;
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // With the s flag, ** takes a name that holds a newline, as * and ? already do.
  return new RegExp(`^${re}$`, 's');
}

/** A predicate over repo-relative posix paths. A pattern starting with "!" excludes. */
export function matcher(patterns = []) {
  const inc = [];
  const exc = [];
  for (const p of patterns) (p.startsWith('!') ? exc : inc).push(globToRe(p.replace(/^!/, '')));
  return (f) => inc.some((r) => r.test(f)) && !exc.some((r) => r.test(f));
}

// ---------- config, snapshot, stamps ----------

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// The keys a task may have. Any other is refused, so a misspelt one is not ignored.
const TASK_KEYS = ['run', 'inputs', 'covered', 'scratch', 'outputs', 'results', 'env', 'tools'];
const GLOB_KEYS = ['inputs', 'covered', 'scratch', 'outputs', 'results'];
// The keys a task writes to: each entry is P/** or a file named with no wildcard.
const WRITE_KEYS = ['scratch', 'outputs', 'results'];

/** Whether two P/** or wildcard-free entries can match one path. */
const overlap = (a, b) => {
  const folder = (g) => (g.endsWith('/**') ? g.slice(0, -3) : null);
  const [fa, fb] = [folder(a), folder(b)];
  if (fa !== null && fb !== null) return fa === fb || fa.startsWith(`${fb}/`) || fb.startsWith(`${fa}/`);
  if (fa !== null) return b.startsWith(`${fa}/`);
  if (fb !== null) return a.startsWith(`${fb}/`);
  return a === b;
};

/**
 * A task as the rest of the script reads it, from its config as written, or exit 2 naming the
 * task and what is wrong. A leading ./ comes off each glob here, as a path never starts with
 * one, and nowhere else. The defaults are filled in here, and the matchers built. `definition`
 * holds the keys as the config writes them, with the defaults, for the input hash.
 */
export function buildTask(name, t) {
  if (!/^[\w.-]+$/.test(name)) die(`task name "${name}" must match [A-Za-z0-9_.-]+`);
  if (!isObject(t)) die(`task "${name}" must be an object`);
  if (t.untraceable === true) {
    die(`task "${name}": the "untraceable" key is gone, as a task that cannot run enforced is not a stamped task. Take the task out of stamp.config.json and run it as an ordinary CI step`);
  }
  if (Object.hasOwn(t, 'untraceable')) {
    die(`task "${name}": the "untraceable" key is gone, so delete the key. A task that cannot run enforced is not a stamped task, and false was the key's default`);
  }
  if (t.ci === 'rebuild') {
    die(`task "${name}": the "ci" key is gone, and with it "rebuild": CI stamps a task only where its outputs are the bytes a checkout of the commit writes. Take a task whose outputs differ by machine out of stamp.config.json and run it as an ordinary CI step`);
  }
  for (const key of ['ci', 'local']) {
    if (Object.hasOwn(t, key)) die(`task "${name}": the "${key}" key is gone, so delete it. A stamp no longer says who wrote it, and CI reruns a task whose inputs changed`);
  }
  if (Object.hasOwn(t, 'result')) {
    die(`task "${name}": the "result" key is gone. Name the file in "results", a list, as "results": [${JSON.stringify(typeof t.result === 'string' ? t.result : 'out/result.json')}], take it out of "scratch", commit it, and take it out of .gitignore`);
  }
  for (const key of Object.keys(t)) {
    if (!TASK_KEYS.includes(key)) die(`task "${name}": "${key}" is not a key a task takes. It takes ${TASK_KEYS.map((k) => `"${k}"`).join(', ')}`);
  }
  if (typeof t.run !== 'string') die(`task "${name}" needs a "run" command`);
  if (!Array.isArray(t.inputs) || t.inputs.length === 0) die(`task "${name}" needs "inputs" globs`);
  for (const key of ['inputs', 'covered', 'scratch', 'env', 'tools', 'outputs', 'results']) {
    const v = t[key];
    if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
      die(`task "${name}": "${key}" must be a list of strings`);
    }
  }
  const globs = Object.fromEntries(GLOB_KEYS.map((key) => [key, (t[key] ?? []).map((g) => g.replace(/^(!?)(?:\.\/)+/, '$1'))]));
  for (const key of WRITE_KEYS) {
    // The kernel grants a folder whole or not at all, so an entry names one as P/**, or a file.
    const odd = globs[key].findIndex((g) => g.startsWith('!') || (hasWildcard(g) && !(g.endsWith('/**') && g.length > 3 && !hasWildcard(g.slice(0, -3)))));
    if (odd !== -1) die(`task "${name}": "${key}" entry ${JSON.stringify(t[key][odd])}: scratch, outputs and results name a whole folder as P/** or a file by its name, since the kernel grants a folder whole or not at all`);
    // A step of . or .. could lead under .git or out of the repo, where the policy would grant it.
    const stray = globs[key].findIndex((g) => g.startsWith('/') || g.split('/').some((step) => step === '.' || step === '..'));
    if (stray !== -1) die(`task "${name}": "${key}" entry ${JSON.stringify(t[key][stray])} must be a path in the repo, absolute and with no "." or ".." step`);
    // An enforced task may not write under .git or .stamps, so no glob may say it does.
    const bad = globs[key].find((g) => ALWAYS_IGNORED(g.slice(0, g.search(/[*?]|$/)).replace(/\/+$/, '')));
    if (bad !== undefined) die(`task "${name}": "${key}" may not name a path under .git or .stamps, as ${JSON.stringify(bad)} does`);
  }
  // A file is a build's output, the same on every machine, or one run's result, and not both.
  const norm = (g) => (g.endsWith('/') ? `${g}**` : g);
  for (const o of globs.outputs) {
    const r = globs.results.find((x) => overlap(norm(o), norm(x)));
    if (r !== undefined) die(`task "${name}": its "outputs" entry ${JSON.stringify(o)} and its "results" entry ${JSON.stringify(r)} can match one path. A file is an output or a result, not both`);
  }
  // The repo commits a result, and scratch may hold no file git tracks.
  for (const g of globs.scratch) {
    const r = globs.results.find((x) => overlap(norm(g), norm(x)));
    if (r !== undefined) die(`task "${name}": its "scratch" entry ${JSON.stringify(g)} and its "results" entry ${JSON.stringify(r)} can match one path. The repo commits a result, and scratch is emptied before each run, so take the path out of "scratch"`);
  }
  const definition = {
    run: t.run,
    inputs: t.inputs,
    covered: t.covered ?? [],
    scratch: t.scratch ?? [],
    env: t.env ?? [],
    tools: t.tools ?? [],
    // The "result" key is gone. Its default stays in the hash, so a stamp written before it went
    // stays fresh.
    result: null,
    outputs: t.outputs ?? [],
  };
  // Only a task that has results hashes them, for the same reason.
  if (globs.results.length) definition.results = t.results;
  return {
    name,
    run: t.run,
    ...globs,
    env: t.env ?? [],
    tools: t.tools ?? [],
    isInput: matcher(globs.inputs),
    isCovered: matcher(globs.covered),
    isScratch: matcher(globs.scratch),
    isOutput: matcher(globs.outputs),
    isResult: matcher(globs.results),
    definition,
  };
}

/** The tasks stamp.config.json at `root` holds, each built by buildTask, by name. */
function loadTasks(root) {
  const file = path.join(root, 'stamp.config.json');
  if (!fs.existsSync(file)) die(`no stamp.config.json at ${root}`);
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    die(`${file} is not valid JSON: ${e.message}`);
  }
  if (!isObject(config)) die(`${file} must hold an object`);
  const tasks = config.tasks ?? {};
  if (!isObject(tasks)) die(`"tasks" in ${file} must be an object`);
  return Object.fromEntries(Object.entries(tasks).map(([name, t]) => [name, buildTask(name, t)]));
}

/** The NUL-separated records of a git command's output, each as bytes. */
function gitRecords(root, args) {
  return nulRecords(execFileSync('git', args, { cwd: root, maxBuffer: 1 << 30 }));
}

/** The NUL-separated records of bytes, each as bytes. */
function nulRecords(out) {
  const records = [];
  for (let at = 0; at < out.length; ) {
    const end = out.indexOf(0, at);
    const stop = end < 0 ? out.length : end;
    if (stop > at) records.push(out.subarray(at, stop));
    at = stop + 1;
  }
  return records;
}

/**
 * Tracked files plus untracked ones no .gitignore in the repo ignores, each as { path, raw, abs }. An ignored
 * file cannot be an input. `raw` is the name's bytes as git gives them and `abs` the bytes of
 * where it is, so a name that is not UTF-8 is read where it is. `path` is the text the bytes
 * decode to, as scanTree keys the same name, so a refused read of it matches.
 */
const repoFiles = (root) => {
  // git lists a path in conflict once for each stage of it.
  const seen = new Set();
  return gitRecords(root, ['ls-files', '-co', OWN_IGNORES, '-z'])
    .filter((raw) => !seen.has(raw.toString('latin1')) && seen.add(raw.toString('latin1')))
    .map((raw) => ({ path: raw.toString('utf8'), raw, abs: Buffer.concat([Buffer.from(`${root}/`), raw]) }));
};

/**
 * Exit 2 where the "outputs" or "results" of two tasks match one file git sees, naming both and
 * the file, and where a task's "inputs" or "covered" match a file another task's "results"
 * match: each run of that task would make the reader stale. A file "results" names with no
 * wildcard counts before any run has written it. With `order`, exit 2 too where a task's
 * "outputs" match a file that the "inputs" of a task listed before it match, since that task
 * would read the file before it is written.
 */
function refuseClashes(tree, all, { order }) {
  const tasks = Object.entries(all);
  const named = tasks.flatMap(([, task]) => task.results.filter((g) => !hasWildcard(g) && !g.endsWith('/')));
  const files = [...new Set([...tree.files()
    .filter((f) => !ALWAYS_IGNORED(f.path) && lstatOf(f.abs))
    .map((f) => f.path), ...named])]
    .sort();
  for (const f of files) {
    const writers = tasks.filter(([, task]) => task.isOutput(f) || task.isResult(f)).map(([name]) => name);
    if (writers.length > 1) die(`the "outputs" or "results" of ${writers[0]} and ${writers[1]} both match ${f}. A file may be written by one task only`);
    if (writers.length === 0) continue;
    const writer = all[writers[0]];
    if (writer.isResult(f)) {
      const reader = tasks.find(([name, task]) => name !== writers[0] && (task.isInput(f) || task.isCovered(f)));
      if (reader) die(`${f} matches the "results" of ${writers[0]} and the "inputs" or "covered" of ${reader[0]}. A task may not read another task's results, since each run of ${writers[0]} would make ${reader[0]} stale`);
      continue;
    }
    if (!order) continue;
    const at = tasks.findIndex(([name]) => name === writers[0]);
    const reader = tasks.slice(0, at).find(([, task]) => task.isInput(f));
    if (reader) die(`list ${writers[0]} before ${reader[0]} in stamp.config.json: ${f} matches the "outputs" of ${writers[0]} and the "inputs" of ${reader[0]}`);
  }
}

const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** What git's index records for each path, as a Map from the path to { mode, object }. */
function indexEntries(root) {
  const out = new Map();
  for (const rec of gitRecords(root, ['ls-files', '-s', '-z'])) {
    const tab = rec.indexOf(9);
    const [mode, object] = rec.subarray(0, tab).toString('utf8').split(' ');
    out.set(rec.subarray(tab + 1).toString('utf8'), { mode, object });
  }
  return out;
}

/** Whether git reads a file's executable bit from the disk, as it does unless core.fileMode is false. */
const fileModeOn = (root) => spawnSync('git', ['config', '--bool', 'core.fileMode'], { cwd: root, encoding: 'utf8' }).stdout.trim() !== 'false';

// A file is hashed by its bytes and by whether its owner may run it. A file that cannot be run
// keeps the hash of its bytes alone.
function hashFile(abs, executable) {
  const h = createHash('sha256');
  if (executable) h.update('executable\0');
  return h.update(fs.readFileSync(abs)).digest('hex');
}

/**
 * A submodule, by the commit its checkout is at, by what `git status` shows changed in its
 * tracked files and the submodules inside it, and by its untracked files, which its own
 * .gitignore files alone decide. Each file listed adds its bytes, so a second edit to a
 * changed file shows too. One that is not checked out is hashed by the commit git records.
 */
function hashSubmodule(root, rel, abs, recorded) {
  if (!abs.equals(Buffer.from(path.join(root, rel)))) die(`the submodule at ${rel} has a path that is not UTF-8, so git cannot be run in it`);
  const dir = path.join(root, rel);
  // A checkout at the recorded commit with nothing changed hashes as one not checked out does.
  const h = createHash('sha256').update('submodule\0');
  if (!fs.existsSync(path.join(dir, '.git'))) return h.update(`commit ${recorded}\0`).digest('hex');
  const git = (...args) => execFileSync('git', args, { cwd: dir, maxBuffer: 1 << 30 });
  h.update(`commit ${git('rev-parse', 'HEAD').toString('utf8').trim()}\0`);
  // git status lists what changed in tracked files and in a submodule inside, which counts by
  // its status line alone. Its untracked files follow the machine's ignore rules too, so they
  // are dropped, and ls-files lists them by the submodule's own .gitignore files alone.
  const status = gitRecords(dir, ['status', '--porcelain', '-z', '--untracked-files=normal']);
  const listed = [];
  for (let i = 0; i < status.length; i++) {
    const rec = status[i];
    if (rec.subarray(0, 3).toString('latin1') === '?? ') continue;
    listed.push(rec);
    // A rename or a copy is followed by the name it came from.
    if (/[RC]/.test(rec.subarray(0, 2).toString('latin1')) && i + 1 < status.length) listed.push(status[++i]);
  }
  listed.push(...gitRecords(dir, ['ls-files', '-o', OWN_IGNORES, '-z']).map((raw) => Buffer.concat([Buffer.from('?? '), raw])));
  for (let i = 0; i < listed.length; i++) {
    const rec = listed[i];
    h.update(rec).update('\0');
    // A rename or a copy is followed by the name it came from.
    if (/[RC]/.test(rec.subarray(0, 2).toString('latin1'))) h.update(listed[++i] ?? '').update('\0');
    const at = Buffer.concat([Buffer.from(`${dir}/`), rec.subarray(3)]);
    const shown = `${rel}/${rec.subarray(3).toString('utf8')}`;
    const st = lstatIfThere(at, shown);
    if (st?.isFile()) h.update(readOrGone(shown, () => hashFile(at, st.mode & 0o100)) ?? '');
    else if (st?.isSymbolicLink()) h.update(readOrGone(shown, () => fs.readlinkSync(at)) ?? '');
    h.update('\0');
  }
  return h.digest('hex');
}

/**
 * What a tool says, as { value, failed }. Its stdout and its stderr are both in the value. A
 * tool that exits non-zero, or cannot start, has `failed` set to why, and that is its value.
 */
function runTool(cmd, root) {
  const r = spawnSync(cmd, { cwd: root, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });
  if (r.error) return { value: `failed: ${r.error.message}`, failed: `failed: ${r.error.message}` };
  const out = r.stdout.trim();
  const err = r.stderr.trim();
  if (r.status !== 0) {
    const first = (err || out).split('\n').find((l) => l.trim());
    const why = `failed (${r.status === null ? `signal ${r.signal}` : `exit ${r.status}`})${first ? `: ${first.trim()}` : ''}`;
    return { value: why, failed: why };
  }
  return { value: err ? `${out}\nstderr: ${err}` : out, failed: null };
}

/**
 * The tree as one command reads it until a task runs: git's list of files, what git's index records, whether git reads the executable bit from the
 * disk, each file's hash and what each task's tools print, each found once and kept. A task's run changes the tree, so whatever runs a task
 * calls `drop` after it, and the next read finds it all again.
 */
export class Tree {
  constructor(root) {
    this.root = root;
    this.drop();
  }

  drop() {
    this.listed = undefined;
    this.index = undefined;
    this.modeOn = undefined;
    this.hashes = new Map();
    this.tools = new Map();
  }

  /** The files git sees, as repoFiles gives them. */
  files() {
    return (this.listed ??= repoFiles(this.root));
  }

  /** What git's index records for `f`, as { mode, object }, or undefined. */
  recorded(f) {
    return (this.index ??= indexEntries(this.root)).get(f);
  }

  /** Whether git reads the executable bit from the disk. */
  fileMode() {
    return (this.modeOn ??= fileModeOn(this.root));
  }

  /**
   * The hash `make` gives for `f`, kept while what lstat says of it, `st`, is the same. A link's
   * hash holds what it points at, and a submodule's what is in it, and lstat shows neither, so
   * for those only `drop` keeps the hash true.
   */
  hash(f, st, make) {
    const key = [st.dev, st.ino, st.size, st.mode, st.mtimeMs, st.ctimeMs].join(':');
    const had = this.hashes.get(f);
    if (had?.key === key) return had.hash;
    const hash = make();
    this.hashes.set(f, { key, hash });
    return hash;
  }

  /**
   * What a task's tool says, as runTool gives it. Each task runs its own tools, so two that
   * list one command each get what it printed when it ran for them.
   */
  tool(task, cmd) {
    if (!this.tools.has(task)) this.tools.set(task, new Map());
    const said = this.tools.get(task);
    if (!said.has(cmd)) said.set(cmd, runTool(cmd, this.root));
    return said.get(cmd);
  }
}

// A symlink is hashed by where it points, whatever it points at, so repointing it is drift.
// When it reaches a regular file, that file's bytes are in the hash too, as they were before
// links were hashed this way.
function hashLink(abs) {
  const h = createHash('sha256').update(`symlink\0${fs.readlinkSync(abs)}\0`);
  try {
    if (fs.statSync(abs).isFile()) h.update(fs.readFileSync(abs));
  } catch {
    // dangling: the link's text is all there is
  }
  return h.digest('hex');
}

/**
 * The task's inputs as they stand: a hash per file, each tool's output, and one hash over all
 * of it. Its outputs as they stand too: a hash per file git sees that "outputs" matches, and
 * one hash over those, null for a task that declares none. Its results the same way, as
 * `results` and `resultHash`. A file "outputs" or "results" matches is never one of the same
 * task's inputs, so a build does not make itself stale, and new scores do not either.
 */
export function snapshot(root, task, env = process.env, tree = new Tree(root)) {
  const files = {};
  const outputs = {};
  const results = {};
  const recorded = (f) => tree.recorded(f);
  for (const { path: f, abs } of [...tree.files()].sort(byPath)) {
    if (ALWAYS_IGNORED(f)) continue;
    const into = task.isOutput(f) ? outputs : task.isResult(f) ? results : task.isInput(f) ? files : null;
    if (!into) continue;
    // A tracked file whose folder is now a file is not there, as one deleted is not.
    const st = lstatIfThere(abs, f);
    let hash = null;
    if (st?.isFile()) {
      // Where git does not read the bit from the disk, it is the one git records.
      hash = tree.hash(f, st, () => readOrGone(f, () => hashFile(abs, tree.fileMode() ? st.mode & 0o100 : recorded(f)?.mode === '100755')));
    } else if (st?.isSymbolicLink()) hash = tree.hash(f, st, () => readOrGone(f, () => hashLink(abs)));
    else if (into === files && recorded(f)?.mode === '160000') {
      // A submodule is listed as its folder. One that is not checked out may have none. Its
      // folder's lstat does not change with what is in it, so it is hashed once in a tree.
      hash = tree.hash(f, st ?? {}, () => hashSubmodule(root, f, abs, recorded(f).object));
    }
    // Otherwise tracked, and deleted in the working tree.
    if (hash === null) continue;
    // Two names that are not UTF-8 can read as the same text. Each is in the hash, in git's order.
    into[f] = Object.hasOwn(into, f) ? sha(`${into[f]}\0${hash}`) : hash;
  }
  const envHashes = {};
  for (const name of task.env) envHashes[name] = env[name] === undefined ? null : sha(env[name]);
  const tools = {};
  const toolsFailed = [];
  for (const cmd of task.tools) {
    const { value, failed } = tree.tool(task, cmd);
    tools[cmd] = value;
    if (failed) toolsFailed.push([cmd, failed]);
  }
  const inputHash = sha(JSON.stringify({ format: FORMAT, definition: task.definition, files, env: envHashes, tools }));
  const outputHash = task.outputs.length ? sha(JSON.stringify(outputs)) : null;
  const resultHash = task.results.length ? sha(JSON.stringify(results)) : null;
  return { inputHash, files, tools, toolsFailed, outputs, outputHash, results, resultHash };
}

const shorten = (files) => Object.fromEntries(Object.entries(files).map(([f, h]) => [f, h.slice(0, 12)]));

/** The files added, changed and removed between a stamp's manifest and the files as they stand. */
function fileDrift(old = {}, files) {
  const out = [];
  const now = shorten(files);
  for (const f of Object.keys(now)) {
    if (!Object.hasOwn(old, f)) out.push(`added    ${f}`);
    else if (old[f] !== now[f]) out.push(`changed  ${f}`);
  }
  for (const f of Object.keys(old)) if (!Object.hasOwn(now, f)) out.push(`removed  ${f}`);
  return out;
}

// A value as a drift line shows it: a string on one line as it is, anything else as JSON, so
// that each value stays on its own line.
const shown = (v) => (v === undefined ? 'unset' : typeof v === 'string' && !/[\x00-\x1f\x7f]/.test(v) ? v : JSON.stringify(v));

/**
 * Why a stamp no longer matches a snapshot: the files and tools that differ, each key of the
 * task's definition that differs, and the format. Where all of those match, an env value
 * changed, and the line names the task's env variables and never their values. A stamp from
 * before the definition was kept holds none, and gets the line that cannot tell the two apart.
 */
function describeDrift(stamp, snap, task) {
  const out = fileDrift(stamp.files, snap.files);
  const files = out.length;
  const was = stamp.tools ?? {};
  for (const [cmd, v] of Object.entries(snap.tools)) {
    if (!Object.hasOwn(was, cmd)) out.push(`tool     added ${shown(cmd)}: ${shown(v)}`);
    else if (was[cmd] !== v) out.push(`tool     ${shown(cmd)}: ${shown(was[cmd])} -> ${shown(v)}`);
  }
  for (const cmd of Object.keys(was)) if (!Object.hasOwn(snap.tools, cmd)) out.push(`tool     removed ${shown(cmd)}`);
  const toolLines = out.length - files;
  const before = isObject(stamp.definition) ? stamp.definition : null;
  if (before) {
    const now = task.definition;
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(now)])]) {
      // A tool added or removed has its line above. Only a change in their order is left here.
      if (key === 'tools' && toolLines > 0) continue;
      if (JSON.stringify(before[key]) !== JSON.stringify(now[key])) out.push(`${key.padEnd(8)} ${shown(before[key])} -> ${shown(now[key])}`);
    }
  }
  if (stamp.format !== undefined && stamp.format !== FORMAT) out.push(`format   ${stamp.format} -> ${FORMAT}`);
  if (out.length === 0) {
    out.push(before && task.env.length ? `env      a value changed: ${task.env.join(', ')}` : 'the task definition or an env value changed');
  }
  return out;
}

/** The lines of a list: its label and count, then at most `max` items. None for an empty list. */
function listLines({ label, items, max = 15 }) {
  if (items.length === 0) return [];
  const more = items.length > max ? [`      ... and ${items.length - max} more`] : [];
  return [`    ${label} (${items.length}):`, ...items.slice(0, max).map((i) => `      ${i}`), ...more];
}

function printList(label, items, max = 15) {
  for (const line of listLines({ label, items, max })) console.log(line);
}

// ---------- the tree before a run ----------

/**
 * Everything under `root` as it stands: a Map from each repo-relative path to its `kind`
 * ('f' a file, 'd' a folder, 'l' a link, with its text as `link`) and what lstat says of it.
 * Files git ignores are in it too. Of what is under .git and .stamps it holds the links
 * alone, with their text, so that a path through one can be followed. A name that is not
 * UTF-8 is kept under the text strace's bytes decode to, with its bytes as `raw`. A folder
 * that cannot be listed is added to `unlisted`: what it holds is not known.
 */
export function scanTree(root, unlisted = []) {
  const tree = new Map();
  const at = (raw) => Buffer.concat([Buffer.from(`${root}/`), raw]);
  const todo = [{ rel: '', raw: Buffer.alloc(0) }];
  while (todo.length) {
    const dir = todo.pop();
    let names;
    try {
      names = fs.readdirSync(at(dir.raw), { encoding: 'buffer', withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT' && !ALWAYS_IGNORED(dir.rel)) unlisted.push(dir.rel);
      continue;
    }
    for (const found of names) {
      const raw = dir.rel ? Buffer.concat([dir.raw, Buffer.from('/'), found.name]) : found.name;
      const rel = raw.toString('utf8');
      try {
        if (ALWAYS_IGNORED(rel)) {
          if (found.isSymbolicLink()) tree.set(rel, { kind: 'l', link: fs.readlinkSync(at(raw), 'utf8') });
          else if (found.isDirectory()) todo.push({ rel, raw });
          continue;
        }
        const st = fs.lstatSync(at(raw), { bigint: true });
        const kind = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f';
        const entry = { kind, dev: st.dev, ino: st.ino, mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, mtime: st.mtimeNs, ctime: st.ctimeNs, btime: st.birthtimeNs, nlink: st.nlink };
        if (kind === 'l') entry.link = fs.readlinkSync(at(raw));
        if (!raw.equals(Buffer.from(rel))) entry.raw = raw;
        tree.set(rel, entry);
        if (kind === 'd') todo.push({ rel, raw });
      } catch (e) {
        // A name gone between the listing and the look is gone. One that cannot be looked at, as
        // in a folder that can be listed and not searched, hides what it is.
        if (e.code !== 'ENOENT' && unlisted.at(-1) !== dir.rel) unlisted.push(dir.rel);
      }
    }
  }
  return tree;
}

/**
 * What in `before`, a tree from scanTree, is not now as it was, as { path, what }, leaving
 * out the paths `exempt` takes. A file or a link is held to its inode, size, times and link
 * count, so a write, a new mode, a hard link and a move away and back all show. One that
 * differs only by how many names it has is `linked`: another name for it came or went, in
 * the repo or outside it, and nothing wrote it. A folder's times change when a name is added
 * to it, so a folder is held only to being the same folder with the same mode and owner.
 */
export function changedSince(root, before, exempt = () => false) {
  const out = [];
  for (const [rel, was] of before) {
    if (ALWAYS_IGNORED(rel) || exempt(rel)) continue;
    let st;
    try {
      st = fs.lstatSync(was.raw ? Buffer.concat([Buffer.from(`${root}/`), was.raw]) : path.join(root, rel), { bigint: true });
    } catch {
      out.push({ path: rel, what: 'removed' });
      continue;
    }
    const kind = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f';
    if (kind !== was.kind || st.ino !== was.ino) out.push({ path: rel, what: 'replaced' });
    else if (kind === 'd') {
      if (st.mode !== was.mode || st.uid !== was.uid || st.gid !== was.gid) out.push({ path: rel, what: 'changed' });
    } else {
      const rest = st.size === was.size && st.mtimeNs === was.mtime && st.mode === was.mode;
      if (rest && st.nlink !== was.nlink) out.push({ path: rel, what: 'linked' });
      else if (!rest || st.ctimeNs !== was.ctime) out.push({ path: rel, what: 'changed' });
    }
  }
  return out;
}

/**
 * The places a task may change, from its scratch, outputs and results entries, each `P/**`,
 * `P/` or a path with no wildcard as buildTask allows, `before`, the tree from before the
 * run, and `files`, paths that are scratch with all under them, as a file `run`'s own output
 * goes to is.
 * `has` says whether a path is in one. `P/**` takes P too, where P was a folder or was not
 * there before the run. A folder is not in one where it held, before the run, a path that
 * none takes.
 */
export function scratchOf(globs = [], before = new Map(), files = []) {
  const areas = globs.map((g) => {
    const folder = g.endsWith('/**') ? g.slice(0, -3) : g.endsWith('/') ? g.slice(0, -1) : null;
    if (folder === null) return (f) => f === g;
    const takesFolder = (before.get(folder)?.kind ?? 'd') === 'd';
    return (f) => f.startsWith(`${folder}/`) || (f === folder && takesFolder);
  });
  for (const file of files) areas.push((f) => f === file || f.startsWith(`${file}/`));
  // The folders that held, before the run, something no entry takes.
  const keeps = new Set();
  if (areas.length) {
    for (const rel of before.keys()) {
      if (ALWAYS_IGNORED(rel) || areas.some((within) => within(rel))) continue;
      for (let d = path.posix.dirname(rel); d !== '.' && !keeps.has(d); d = path.posix.dirname(d)) keeps.add(d);
    }
  }
  const known = new Map();
  const has = (f) => {
    if (!known.has(f)) known.set(f, !keeps.has(f) && areas.some((within) => within(f)));
    return known.get(f);
  };
  return { has };
}

// ---------- tracing ----------

/** The lines of the file at `file`, one by one, so a trace of any length can be read. */
export function* linesOf(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(1 << 20);
    let held = [];
    for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0; ) {
      let from = 0;
      for (let nl; (nl = chunk.indexOf(10, from)) !== -1 && nl < n; from = nl + 1) {
        held.push(chunk.subarray(from, nl));
        yield Buffer.concat(held).toString('utf8');
        held = [];
      }
      if (from < n) held.push(Buffer.from(chunk.subarray(from, n)));
    }
    if (held.length) yield Buffer.concat(held).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// The oldest strace that prints the folder after AT_FDCWD, which the refusal reader needs to
// place a relative path. Its NEWS file has it in 5.15.
export const STRACE_MIN = [5, 15];

/** The installed strace's version as [major, minor], or null where it cannot be run. */
export function straceVersion() {
  const r = spawnSync('strace', ['-V'], { encoding: 'utf8' });
  const m = r.status === 0 ? r.stdout.match(/version (\d+)\.(\d+)/) : null;
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Whether strace is STRACE_MIN or later, on Linux, and can run `true` with `flags`, the refusal reader's by default. */
export function straceAvailable(flags = REFUSAL_STRACE) {
  if (process.platform !== 'linux') return false;
  const v = straceVersion();
  if (!v || v[0] < STRACE_MIN[0] || (v[0] === STRACE_MIN[0] && v[1] < STRACE_MIN[1])) return false;
  return spawnSync('strace', [...flags, '-o', os.devNull, 'true']).status === 0;
}

const STRACE_NEEDED = `strace ${STRACE_MIN.join('.')} or later, with ptrace allowed`;

/**
 * What this machine lacks to enforce a task's globs, or null where it lacks nothing.
 * STAMP_LANDLOCK_MAX_ABI makes `run` act as if the kernel's Landlock ABI were at most that,
 * so the tests can see a machine without it.
 */
export function enforcementGap(env = process.env) {
  if (process.platform !== 'linux') return 'Linux';
  if (spawnSync('python3', ['-c', '']).status !== 0) return 'python3';
  let abi = landlockAbi();
  const max = Number.parseInt(env.STAMP_LANDLOCK_MAX_ABI ?? '', 10);
  if (Number.isInteger(max)) abi = Math.min(abi, max);
  if (abi < 1) return 'a kernel with Landlock';
  if (abi < 2) return `Landlock ABI 2 or later, where this kernel has ${abi}`;
  if (!straceAvailable()) return STRACE_NEEDED;
  return null;
}

// ---------- scratch, before a task's command runs ----------

const hasWildcard = (g) => /[*?]/.test(g);
/**
 * What lstat says of `abs`, or undefined where nothing is there: no such name, a file where a
 * folder on the way to it should be, as where a tracked folder has become a file, or a loop of
 * links on the way to it. Any other failure, such as a folder that cannot be searched, exits 2
 * with a line that names `shown`, the path as the user knows it. lstatOf below takes every
 * failure as nothing there.
 */
export const lstatIfThere = (abs, shown = abs) => {
  try {
    return fs.lstatSync(abs);
  } catch (e) {
    if (NOT_THERE.has(e.code)) return undefined;
    return cannot('look at', shown, e);
  }
};
const NOT_THERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
/**
 * What `read` gives, or null where the path at `shown` is not there, as one removed since it
 * was looked at. Any other failure exits 2 with a line that names `shown`.
 */
function readOrGone(shown, read) {
  try {
    return read();
  } catch (e) {
    if (NOT_THERE.has(e.code)) return null;
    return cannot('read', shown, e);
  }
}
// Exits 2 where `shown` could not be looked at or read, saying why, as `EACCES: permission denied`.
const cannot = (what, shown, e) => die(`could not ${what} ${shown}: ${e.message.split(',')[0]}. Make it readable and the folders above it searchable, or remove it, and run stamp again`);
// What lstat says of a path, or undefined where it cannot be looked at for any reason, as
// under a file. lstatIfThere above exits 2 where the failure is not that nothing is there.
const lstatOf = (abs) => {
  try {
    return fs.lstatSync(abs);
  } catch {
    return undefined;
  }
};
/** Whether the folder at `abs` is one, and no link leads to it from above. */
const realFolder = (abs) => {
  try {
    return fs.lstatSync(abs).isDirectory() && fs.realpathSync(abs) === abs;
  } catch {
    return false;
  }
};

/** The folders P that a task's `P/**` or `P/` entries name. */
export function wholeFolders(globs) {
  return globs.filter((g) => g.endsWith('/**') || g.endsWith('/')).map((g) => g.replace(/\/(\*\*)?$/, '')).filter(Boolean);
}

/**
 * Exit 2 where a task's "scratch" matches a file git tracks, naming the task, the glob and
 * the file: `run`, `discover` and `audit` empty scratch before the task runs.
 */
function refuseTrackedScratch(root, tasks) {
  const tracked = gitRecords(root, ['ls-files', '-z']).map((raw) => raw.toString('utf8'));
  for (const [name, task] of tasks) {
    if (!task.scratch.length) continue;
    const file = tracked.find((f) => !ALWAYS_IGNORED(f) && task.isScratch(f));
    if (file === undefined) continue;
    const glob = task.scratch.find((g) => globToRe(g).test(file));
    die(`task "${name}": its "scratch" glob ${JSON.stringify(glob)} matches ${file}, which git tracks. A task's scratch is emptied before it runs, so a scratch glob may match no tracked file`);
  }
}

/**
 * Removes the files the task's "scratch" names by name and every file under each `P/**` or
 * `P/` folder, links as links, then every folder under P that this leaves empty. P itself
 * stays, or is made. A folder named by name stays. Nothing is removed through a link, and
 * nothing named .git, nor anything in a folder named .git under P.
 */
export function emptyScratch(root, task) {
  // The folder a path is in, where no link leads to it.
  const inRealFolder = (rel) => {
    const dir = path.posix.dirname(rel);
    return dir === '.' || realFolder(path.join(root, dir));
  };
  const empty = (abs) => {
    let ents;
    try {
      ents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return false; // a folder that cannot be listed holds nothing this can remove
    }
    for (const e of ents) {
      const sub = path.join(abs, e.name);
      // A nested repo's .git folder, or a submodule's .git file, is never scratch, though an
      // entry such as vendor/** takes it.
      if (e.name === '.git') continue;
      if (!e.isDirectory()) fs.unlinkSync(sub);
      else if (realFolder(sub) && empty(sub)) fs.rmdirSync(sub);
    }
    return fs.readdirSync(abs).length === 0;
  };
  for (const g of task.scratch) {
    if (g.endsWith('/**') || g.endsWith('/') || path.posix.basename(g) === '.git') continue;
    const st = lstatOf(path.join(root, g));
    if (st && !st.isDirectory() && inRealFolder(g)) fs.unlinkSync(path.join(root, g));
  }
  for (const p of wholeFolders(task.scratch)) {
    if (realFolder(path.join(root, p))) empty(path.join(root, p));
    else makeFolder(root, p);
  }
}

/** Makes the folder `rel` and those above it, and gives the ones it made, top first. Makes none through a link. */
function makeFolder(root, rel) {
  const made = [];
  let have = rel;
  while (have !== '.' && !lstatOf(path.join(root, have))) {
    made.unshift(have);
    have = path.posix.dirname(have);
  }
  if (!realFolder(have === '.' ? root : path.join(root, have))) return null;
  for (const d of made) fs.mkdirSync(path.join(root, d));
  return made;
}

/**
 * Readies the repo for a task's command, wherever the script runs one: empties its scratch,
 * and makes empty each file its "scratch", "outputs" or "results" names with no wildcard that
 * is not there, so a policy can grant it.
 * Gives `made`, the files it made, and `done()`, which removes each the task left empty, and
 * the folders made for them where they are empty.
 */
function prepare(root, task) {
  emptyScratch(root, task);
  const made = [];
  const folders = [];
  const ready = (rel) => {
    const abs = path.join(root, rel);
    if (lstatOf(abs)) return;
    const dirs = makeFolder(root, path.posix.dirname(rel));
    if (dirs === null) return;
    folders.push(...dirs);
    fs.closeSync(fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644));
    // Older than any input, so a make-style build does not take the empty file for a fresh one.
    fs.utimesSync(abs, 0, 0);
    made.push(rel);
  };
  for (const g of [...task.scratch, ...task.outputs, ...task.results]) {
    if (!g.endsWith('/') && !hasWildcard(g) && !ALWAYS_IGNORED(g)) ready(g);
  }
  const done = () => {
    for (const rel of made) {
      const st = lstatOf(path.join(root, rel));
      if (st?.isFile() && st.size === 0) fs.unlinkSync(path.join(root, rel));
    }
    for (const d of folders.reverse()) {
      try {
        fs.rmdirSync(path.join(root, d));
      } catch {
        // not empty, or gone
      }
    }
  };
  return { made, done };
}

// ---------- results, held aside while a task runs ----------
//
// A task's results change only when .stamps does. Before a task's command runs, each file its
// "results" match is copied to <git-dir>/stamps/before/<task> and removed from the tree, so a
// file the stamp then hashes is one this run wrote. After the run, `putBack` removes what the
// task wrote and puts the copies back. For a run --write that ends STAMPED, `spend` moves them
// to <git-dir>/stamps/spent/<task> with the stamp about to be written to .stamps, and
// `dropAside` drops them once it is there, so the task's files stay. A plain run that ends
// STAMPED first copies the task's files to <git-dir>/stamps/results/<task>, beside the stamp it
// remembers. A run killed partway leaves the copies, and the next command deals with them
// before it does anything else: it puts them back, except spent copies whose stamp reached
// .stamps, which it drops.

/** The files git sees that `isResult` matches and that are there, as repoFiles gives them. */
function resultFiles(root, isResult) {
  return repoFiles(root).filter((f) => {
    if (ALWAYS_IGNORED(f.path) || !isResult(f.path)) return false;
    const st = lstatOf(f.abs);
    return st !== undefined && !st.isDirectory();
  });
}

// Paths here are bytes, as git gives a name, so a name that is not UTF-8 comes back as it was.
const bytes = (p) => (Buffer.isBuffer(p) ? p : Buffer.from(p));
const join = (dir, rel) => Buffer.concat([bytes(dir), Buffer.from('/'), bytes(rel)]);
const folderOf = (p) => p.subarray(0, p.lastIndexOf(0x2f));

/**
 * Copies the file or link at `from` to `to`, making the folders above `to`. Whatever is at
 * `to`, or in the way of a folder above it, is removed first: it is in the area the task
 * wrote, or left from a run cut off partway.
 */
function copyEntry(from, to, top) {
  const dir = folderOf(to);
  for (let d = dir; d.length > top.length; d = folderOf(d)) {
    const st = lstatOf(d);
    if (st && !st.isDirectory()) fs.rmSync(d, { force: true });
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(to, { force: true, recursive: true });
  if (fs.lstatSync(from).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from, { encoding: 'buffer' }), to);
  else fs.copyFileSync(from, to);
}

/** Each file and link under `dir`, as its path's bytes relative to it. */
function entriesUnder(dir, rel = Buffer.alloc(0)) {
  let ents;
  try {
    ents = fs.readdirSync(rel.length ? join(dir, rel) : bytes(dir), { withFileTypes: true, encoding: 'buffer' });
  } catch {
    return [];
  }
  return ents.flatMap((e) => {
    const r = rel.length ? join(rel, e.name) : e.name;
    return e.isDirectory() ? entriesUnder(dir, r) : [r];
  });
}

/** Where a task's results are held in the local store: the copies, and the task's own files a plain run kept. */
export const heldDirs = (store, name) => ({
  before: path.join(store, 'before', name),
  spent: path.join(store, 'spent', name),
  making: path.join(store, 'making', name),
  kept: path.join(store, 'results', name),
});

/**
 * Copies each file a task's "results" match to the folder `before` that heldDirs names, then
 * removes it from the tree. The copies are made under `making` and renamed into place, so a
 * run killed while copying leaves the tree whole and no partial set of copies. They carry
 * this process's id, so another command leaves them alone while it runs.
 */
export function setAside(root, store, name, task) {
  const { before, making } = heldDirs(store, name);
  fs.rmSync(making, { recursive: true, force: true });
  fs.mkdirSync(path.join(making, 'files'), { recursive: true });
  const files = path.join(making, 'files');
  const found = resultFiles(root, task.isResult);
  for (const f of found) copyEntry(f.abs, join(files, f.raw), bytes(files));
  fs.writeFileSync(path.join(making, 'results.json'), JSON.stringify(task.results));
  fs.writeFileSync(path.join(making, 'pid'), String(process.pid));
  fs.mkdirSync(path.dirname(before), { recursive: true });
  fs.renameSync(making, before);
  for (const f of found) fs.unlinkSync(f.abs);
}

/**
 * Removes each file in the tree that the held "results" match, puts the copies back, and drops
 * them. The globs are the ones held with the copies, so a config changed since still gets
 * back what was there. Each step can be done again, so a command killed here is safe too.
 */
export function putBack(root, store, name) {
  const { before } = heldDirs(store, name);
  let globs;
  try {
    globs = JSON.parse(fs.readFileSync(path.join(before, 'results.json'), 'utf8'));
  } catch {
    fs.rmSync(before, { recursive: true, force: true });
    return;
  }
  for (const f of resultFiles(root, matcher(globs))) fs.unlinkSync(f.abs);
  const files = path.join(before, 'files');
  for (const rel of entriesUnder(files)) {
    try {
      copyEntry(join(files, rel), join(root, rel), bytes(root));
    } catch (e) {
      // As in a folder the task shut. The copies stay held, and the next command puts them back.
      if (e.code !== 'EACCES') throw e;
      cannot('put back', rel.toString('utf8'), e);
    }
  }
  fs.rmSync(before, { recursive: true, force: true });
}

/**
 * Moves the copies setAside made to the folder `spent` that heldDirs names, with `text`, the
 * stamp about to be written to .stamps for the files the task wrote. putBackAll drops them
 * once that stamp is there, and puts them back where it is not. `unspend` moves them back,
 * for a stamp that could not be written.
 */
export function spend(store, name, text) {
  const { before, spent } = heldDirs(store, name);
  fs.writeFileSync(path.join(before, 'stamp.json'), text);
  fs.rmSync(spent, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(spent), { recursive: true });
  fs.renameSync(before, spent);
}
export const unspend = (store, name) => {
  const { before, spent } = heldDirs(store, name);
  fs.renameSync(spent, before);
};

/**
 * Drops spent copies. Their folder of files is renamed away in one step before anything is
 * removed, so a command killed here leaves spent copies whole, or with no files, which
 * putBackAll drops.
 */
function dropSpent(store, name) {
  const { spent } = heldDirs(store, name);
  const gone = path.join(spent, 'gone');
  try {
    fs.renameSync(path.join(spent, 'files'), gone);
  } catch {
    // no files, or no spent copies
  }
  fs.rmSync(gone, { recursive: true, force: true });
  fs.rmSync(spent, { recursive: true, force: true });
}

/** Drops the copies setAside made, spent or not, so the task's files stay in the tree. */
export const dropAside = (store, name) => {
  dropSpent(store, name);
  fs.rmSync(heldDirs(store, name).before, { recursive: true, force: true });
};

/** Copies the files a task's "results" match to the folder `kept` that heldDirs names, in place of what it held. */
export function keepResults(root, store, name, task) {
  const { kept } = heldDirs(store, name);
  fs.rmSync(kept, { recursive: true, force: true });
  fs.mkdirSync(kept, { recursive: true });
  for (const f of resultFiles(root, task.isResult)) copyEntry(f.abs, join(kept, f.raw), bytes(kept));
  return kept;
}

/** Puts the kept files of a plain run in the tree, over what is there. */
function placeFiles(root, kept) {
  for (const rel of entriesUnder(kept)) copyEntry(join(kept, rel), join(root, rel), bytes(root));
}

/** Whether the process `pid` names is running, other than this one. */
const running = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** The names of the tasks held in `store`'s folder `kind`, whose command is not running. */
function leftBy(store, kind) {
  let names;
  try {
    names = fs.readdirSync(path.join(store, kind));
  } catch {
    return [];
  }
  return names.filter((name) => {
    let pid;
    try {
      pid = Number(fs.readFileSync(path.join(heldDirs(store, name)[kind], 'pid'), 'utf8'));
    } catch {
      pid = null;
    }
    return !running(pid);
  });
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** Removes each file in `dir` that ends .writing-<pid>, a stamp being written, whose command is not running. */
export function dropHalfWritten(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const f of names) {
    const pid = f.match(/\.writing-(\d+)$/)?.[1];
    if (pid && !running(Number(pid))) fs.rmSync(path.join(dir, f), { force: true });
  }
}

/**
 * Puts back the copies of every task a command killed partway left in `store`. Spent copies
 * are dropped where the stamp they were spent for is in `stampsDir`, and put back where it is
 * not. Copies whose command is still running are its own, and stay.
 */
export function putBackAll(root, store, stampsDir) {
  for (const name of leftBy(store, 'before')) putBack(root, store, name);
  for (const name of leftBy(store, 'spent')) {
    const { before, spent } = heldDirs(store, name);
    const text = readText(path.join(spent, 'stamp.json'));
    if (!fs.existsSync(path.join(spent, 'files')) || (text !== null && text === readText(path.join(stampsDir, `${name}.json`)))) {
      // The stamp they were spent for landed, now or before a command began to drop them.
      dropSpent(store, name);
    } else if (!fs.existsSync(before)) {
      // Copies still in `before` are a running command's: the loop above put back the others.
      unspend(store, name);
      putBack(root, store, name);
    }
  }
  dropHalfWritten(store);
  dropHalfWritten(stampsDir);
}

// ---------- what run does, and what check and list say ----------
//
// `st` is a task's state: `state` (fresh, unsigned, stale, missing, unreadable or altered) and `stamp`
// (its `enforced`, or null) of the stamp in .stamps, and `local`, the same of the stamp this
// machine remembers. A stamp in .stamps that is not enforced is never fresh. A local one is
// fresh whether or not its run was enforced. Neither function reads a file, the process or the
// env.

// A stamp in .stamps that would be fresh and is not signed by STAMP_KEY, where one is set, is `unsigned`.
const freshInRepo = (st) => st.state === 'fresh' && st.stamp?.enforced === true;
const freshHere = (st) => st.local?.state === 'fresh';

/**
 * What `run` does with a task: `{ skip: 'fresh' }`, `{ copy: true }`, which writes the local
 * stamp to .stamps without a run, or `{ run: { enforce } }`. `ctx.write` is true for run
 * --write, which reads freshness from .stamps alone and copies only an enforced local stamp.
 * `ctx.canEnforce` is true where this run enforces the globs. run --write runs a task whose
 * stamp in .stamps is unsigned, and copies no local stamp over it.
 */
export function plan(st, { write, force, canEnforce }) {
  if (write && st.state === 'unsigned') return { run: { enforce: canEnforce } };
  if (!force && freshInRepo(st)) return { skip: 'fresh' };
  if (!force && write && freshHere(st) && st.local.stamp?.enforced === true) return { copy: true };
  if (!force && !write && freshHere(st)) return { skip: 'fresh' };
  return { run: { enforce: canEnforce } };
}

/**
 * What `check` and `list` say about a task: `{ code, ok }`. The code is fresh, "fresh (here)"
 * for a task fresh only by the stamp this machine remembers, UNENFORCED for a fresh stamp in
 * .stamps that is not enforced, UNSIGNED for one that would be fresh and is not signed by
 * STAMP_KEY, or the state of `shown`, the stamp that says why: UNREADABLE,
 * ALTERED, MISSING or STALE. That is the stamp in .stamps, or the local one where .stamps has
 * none or the local one is altered, so the drift is from the last pass on this machine. A stamp
 * in .stamps that cannot be read fails whatever the local one says: the file is broken.
 */
export function verdict(st) {
  if (st.state === 'unreadable') return { code: 'UNREADABLE', ok: false, shown: st };
  if (freshInRepo(st)) return { code: 'fresh', ok: true, shown: st };
  if (freshHere(st)) return { code: 'fresh (here)', ok: true, shown: st.local };
  if (st.state === 'fresh') return { code: 'UNENFORCED', ok: false, shown: st };
  if (st.state === 'unsigned') return { code: 'UNSIGNED', ok: false, shown: st };
  const shown = (st.state === 'missing' && st.local?.stamp) || st.local?.state === 'altered' ? st.local : st;
  return { code: shown.state.toUpperCase(), ok: false, shown };
}

// ---------- running a task, and what run makes of it ----------
//
// After `plan` says to run a task, gatherRun runs it and finds the facts, judgeRun decides the
// outcome from them, and render gives the lines `run` prints. BLOCKED stops the task before it
// runs, and so do UNLISTED, LINKED and a helper that refused to start (REFUSED). After a run,
// the first of these that applies decides the outcome: FAILED, REFUSED (a refused read),
// UNSTABLE, CHANGED, DIFFERS (for run --write, an output that differs from what a checkout of
// the last commit writes), NO OUTPUT, NO RESULT, else STAMPED. Neither judgeRun
// nor render reads a file, the process or the env.

/** The repo paths, as their policy rules name them, that the rules give one of `rights`. */
const ruled = (policy, rights) => new Set(policy.rules
  .filter((r) => r.rights.some((x) => rights.includes(x)))
  .map((r) => (!r.path.startsWith('/') ? r.path : r.path.startsWith(`${policy.root}/`) ? r.path.slice(policy.root.length + 1) : null))
  .filter((p) => p !== null));

/**
 * What of the refusals the reader found counts, and how each refused write is told. The
 * reader lists every call that failed with EACCES, EPERM or EXDEV, and some come from the
 * kernel's ordinary rules: a declared file whose modes deny the read, and a rename across
 * file systems, which a program then does as a copy. So a refused read of a path the policy
 * lets the task read is dropped, and so is a refused write strictly under a folder the policy
 * lets it write in. Gives `{ reads, unplaced, writes, notes }`: `writes` are the ones a
 * "scratch" glob would allow, and `notes` the lines for the others.
 */
export function judgeRefusals(name, task, policy, refusals, exists = (abs) => fs.existsSync(abs)) {
  const readable = ruled(policy, ['READ_FILE', 'ALL', 'ALL_FILE']);
  const writable = ruled(policy, ['ALL', 'WRITE_FILE', 'MAKE_REG', 'MAKE_DIR', 'REMOVE_FILE', 'REMOVE_DIR']);
  const above = (rel, set, self) => {
    for (let p = self ? rel : path.posix.dirname(rel); p !== '.'; p = path.posix.dirname(p)) if (set.has(p)) return true;
    return false;
  };
  const reads = refusals.reads.filter((f) => !above(f, readable, true));
  const left = refusals.writes.filter((f) => !above(f, writable, false));
  const folders = WRITE_KEYS.map((key) => [key, wholeFolders(task[key])]);
  const single = (f) => {
    const key = WRITE_KEYS.find((k) => task[k].includes(f));
    return key ? `"${key}"` : null;
  };
  const notes = [];
  const own = left.filter((f) => ALWAYS_IGNORED(f));
  if (own.length) {
    notes.push(`note: ${name}: an enforced task may not write under .git or .stamps, and the kernel refused these writes there.`,
      ...listLines({ label: 'refused writes', items: own }));
  }
  const writes = [];
  for (const f of left) {
    if (ALWAYS_IGNORED(f)) continue;
    const key = folders.find(([, ps]) => ps.includes(f))?.[0];
    if (key) {
      notes.push(`${name}: the task tried to remove or rename the folder ${f}, which its "${key}" names. An enforced task may empty such a folder and may not remove it. Change "rm -rf ${f}" to "find ${f} -mindepth 1 -delete".`);
    } else if (single(f)) {
      notes.push(`${name}: the task tried to remove or replace ${f}, which its ${single(f)} names. An enforced task may write or empty such a file in place, and may not remove it or rename another file over it. Put the file in a folder the task owns, as "results": ["out/**"] in place of "results": ["out/result.json"].`);
    } else {
      writes.push(f);
    }
  }
  // A new entry directly in a folder above the repo: the policy leaves only what is beside the
  // path from / to the repo open.
  const root = policy.root;
  for (const out of refusals.outside) {
    const dir = path.dirname(out);
    if (out === root || !root.startsWith(dir === '/' ? '/' : `${dir}/`) || exists(out)) continue;
    if (refusals.outsideFolders.includes(out)) {
      notes.push(`${name}: the task tried to make the folder ${out}, directly in a folder above the repo, where an enforced task may not make a new entry. Run "mkdir -p ${out}" before "stamp run".`);
    } else {
      notes.push(`${name}: the task tried to make ${out}, directly in a folder above the repo, where an enforced task may not make a new entry. Have it write under $TMPDIR, or in a folder made before "stamp run".`);
    }
  }
  return { reads, unplaced: refusals.unplaced, writes, notes };
}

function execute(root, task, { enforce }) {
  const started = Date.now();
  // The task starts in the repo's real folder, and PWD says so. A shell takes PWD for where it
  // is. git takes no optional lock, so `git status` does not try to write the index.
  const env = { ...process.env, PWD: root, GIT_OPTIONAL_LOCKS: '0' };
  if (!enforce) {
    const prep = prepare(root, task);
    try {
      const r = spawnSync(task.run, { cwd: root, env, shell: true, stdio: 'inherit' });
      return { exit: r.status ?? 1, seconds: (Date.now() - started) / 1000 };
    } finally {
      prep.done();
    }
  }
  // The tree as it stands before the run, which is compared with the tree after. That shows
  // what Landlock does not refuse, such as a new mode or new times on a file the task may read.
  const unlisted = [];
  const before = scanTree(root, unlisted);
  if (unlisted.length) return { unlisted };
  // The run's own folder, made before the policy is built, so the helper's walk of the folders
  // above the repo finds it and opens it to the task. The task's temporary files go in it, and
  // Python's cache, so Python neither reads nor writes __pycache__ in the repo.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-')));
  try {
    const inRepo = tmp.startsWith(`${root}/`);
    for (const d of ['tmp', 'pycache']) fs.mkdirSync(path.join(tmp, d));
    Object.assign(env, { TMPDIR: path.join(tmp, 'tmp'), PYTHONPYCACHEPREFIX: path.join(tmp, 'pycache') });
    const prep = prepare(root, task);
    try {
      const report = path.join(tmp, 'report.json');
      const policy = buildPolicy(root, task, { report });
      if (policy.linked.length) return { linked: policy.linked };
      if (inRepo) policy.rules.push({ path: tmp, rights: ['ALL'] });
      const policyPath = path.join(tmp, 'policy.json');
      fs.writeFileSync(policyPath, JSON.stringify(policy));
      const log = path.join(tmp, 'refused.log');
      const r = spawnSync('strace', [...REFUSAL_STRACE, '-o', log, ...underLandlock(policyPath, ['sh', '-c', task.run])], { cwd: root, env, stdio: 'inherit' });
      const done = { exit: r.status ?? 1, seconds: (Date.now() - started) / 1000 };
      if (fs.existsSync(report)) {
        let why;
        try {
          why = JSON.parse(fs.readFileSync(report, 'utf8')).refused;
        } catch {
          why = 'the helper refused to start';
        }
        return { ...done, refusedToStart: why };
      }
      const readable = ruled(policy, ['READ_FILE', 'ALL', 'ALL_FILE']);
      const canRead = (rel) => {
        for (let p = rel; p !== '.'; p = path.posix.dirname(p)) if (readable.has(p)) return true;
        return false;
      };
      // The log sits outside the repo, where the task may write. A task that removed it, as one
      // that clears the temporary folder does, leaves no record of what the kernel refused.
      if (!fs.existsSync(log)) return { ...done, unread: true };
      const refusals = readRefusals(linesOf(log), root, canRead);
      // What the run itself may change: the run's own folder where the temp folder is in the
      // repo, and a file in the repo that this command's own output goes to.
      const own = [];
      if (inRepo) own.push(tmp.slice(root.length + 1));
      for (const fd of [1, 2]) {
        try {
          const st = fs.fstatSync(fd, { bigint: true });
          if (!st.isFile()) continue;
          for (const [rel, was] of before) if (was.kind === 'f' && was.ino === st.ino && was.dev === st.dev) own.push(rel);
        } catch {
          // closed
        }
      }
      // A task may change its outputs and results as it may change its scratch. A file that
      // only gained or lost a name was not written: under Landlock the task cannot link a repo
      // file, so another program did it.
      const area = scratchOf([...task.scratch, ...task.outputs, ...task.results], before, own);
      const differs = changedSince(root, before, area.has).filter((d) => d.what !== 'linked');
      return { ...done, refusals, policy, differs };
    } finally {
      prep.done();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Runs a task and finds the facts judgeRun reads: `unlisted` where the tree could not be read,
 * `linked` where an undeclared file that no .gitignore in the repo ignores has a second name, else `exit` and `seconds`, and then
 * `refusedToStart` where the helper would not start the task, `unread` where the task removed
 * the record of what the kernel refused, and `refusals` from an enforced
 * run, as judgeRefusals gives them. A run that exited 0 with no refused read adds `after`, the
 * task's snapshot, `differs` and `enforced`.
 * `run --write` adds `offCommit`, the outputs that differ from what a checkout of the last commit writes.
 */
function gatherRun(tree, task, name, { enforce }) {
  const { root } = tree;
  const res = execute(root, task, { enforce });
  tree.drop();
  if (res.unlisted) return { unlisted: res.unlisted };
  if (res.linked) return { linked: res.linked };
  const { exit, seconds } = res;
  if (res.refusedToStart) return { exit, seconds, refusedToStart: res.refusedToStart };
  if (res.unread) return { exit, seconds, unread: true };
  const refusals = res.refusals ? judgeRefusals(name, task, res.policy, res.refusals) : null;
  if (exit !== 0 || refusals?.reads.length || refusals?.unplaced.length) return { exit, seconds, refusals };
  const after = snapshot(root, task, process.env, tree);
  return {
    exit,
    seconds,
    refusals,
    after,
    differs: res.differs ?? [],
    enforced: enforce,
  };
}

/**
 * What run makes of a task it ran, from the facts gatherRun found or `{ blocked }`, the inputs
 * of the task that hold outputs of a task that got no stamp in this run, as [task, file] pairs.
 * `ctx` holds the task's `name` and `task`, `today` as YYYY-MM-DD, and `before`, the task's
 * state before the run. Returns `{ code, lists, notes, stamp }` and what
 * render needs besides: `notes` print before the outcome's line and `lists` after it, and
 * `stamp` is the stamp to write, or null where none is written.
 */
export function judgeRun(facts, { name, task, today, before }) {
  const refusals = facts.refusals ?? null;
  const notes = refusals ? [
    ...refusals.notes,
    ...(refusals.writes.length && !refusals.reads.length && !refusals.unplaced.length ? [
      `note: ${name}: the kernel refused these writes, and the task went on. A "scratch" glob that names them would allow them.`,
      ...listLines({ label: 'refused writes', items: refusals.writes }),
    ] : []),
  ] : [];
  const out = (code, more = {}) => ({ code, name, lists: [], notes, stamp: null, ...more });
  if (facts.blocked?.length) {
    const from = [...new Set(facts.blocked.map(([other]) => other))];
    return out('BLOCKED', { from, lists: [{ label: 'inputs', items: facts.blocked.map(([, f]) => f) }] });
  }
  if (facts.unlisted) return out('UNLISTED', { lists: [{ label: 'folders', items: facts.unlisted }] });
  if (facts.linked) return out('LINKED', { lists: [{ label: 'files', items: facts.linked }] });
  if (facts.refusedToStart) return out('REFUSED', { why: facts.refusedToStart });
  if (facts.unread) return out('REFUSED', { unread: true });
  const read = refusals && (refusals.reads.length > 0 || refusals.unplaced.length > 0);
  if (facts.exit !== 0) return out('FAILED', { exit: facts.exit, refusals: read ? refusals : null });
  if (read) return out('REFUSED', { refusals });
  const { after } = facts;
  if (after.inputHash !== before.snap.inputHash) {
    const drift = describeDrift({ files: shorten(before.snap.files), tools: before.snap.tools }, after, task);
    return out('UNSTABLE', { lists: [{ label: 'drift', items: drift }] });
  }
  if (facts.differs?.length) return out('CHANGED', { lists: [{ label: 'differs', items: facts.differs.map((d) => `${d.what.padEnd(8)} ${d.path}`) }] });
  if (facts.offCommit?.length) return out('DIFFERS', { lists: [{ label: 'outputs', items: facts.offCommit }] });
  if (after.outputHash !== null && Object.keys(after.outputs).length === 0) return out('NO OUTPUT');
  if (after.resultHash !== null && Object.keys(after.results).length === 0) return out('NO RESULT');
  const stamp = {
    task: name,
    format: FORMAT,
    inputHash: after.inputHash,
    enforced: Boolean(facts.enforced),
    passedAt: today,
    seconds: Math.round(facts.seconds),
    run: task.run,
    tools: after.tools,
    definition: task.definition,
    files: shorten(after.files),
  };
  if (after.outputHash !== null) Object.assign(stamp, { outputHash: after.outputHash, outputs: shorten(after.outputs) });
  if (after.resultHash !== null) Object.assign(stamp, { resultHash: after.resultHash, results: shorten(after.results) });
  return out('STAMPED', { stamp });
}

const OFF_COMMIT = 'the outputs differ from what a checkout of the last commit writes. Commit what the task writes and run again. If they still differ, the task does not write the same bytes on each machine, or .gitattributes changes them on checkout.';

/** The lines `run` prints for what judgeRun made of a run: its notes, then the outcome. */
export function render(r) {
  const { code, name } = r;
  const lines = [...r.notes];
  const lists = () => r.lists.flatMap(listLines);
  // A refused read where the task failed prints the reader's lines after FAILED, as they say why.
  const refused = () => (r.refusals ? printRefusals(name, { reads: r.refusals.reads, writes: r.refusals.writes, unplaced: r.refusals.unplaced }) : []);
  if (code === 'BLOCKED') {
    lines.push(`BLOCKED  ${name}: its inputs hold outputs of ${r.from.join(', ')}, which got no stamp in this run. Not run, and no stamp written.`, ...lists());
  } else if (code === 'UNLISTED') {
    lines.push(`UNLISTED ${name}: a folder could not be listed, so what it holds is not known. The task was not run, and no stamp is written.`, ...lists());
  } else if (code === 'LINKED') {
    lines.push(`LINKED   ${name}: these files have a second name, which the task could read unseen. Declare them, or remove the other name. Not run, and no stamp written.`, ...lists());
  } else if (code === 'FAILED') {
    lines.push(`FAILED   ${name}  (exit ${r.exit}). No stamp written.`, ...refused());
  } else if (code === 'REFUSED' && r.unread) {
    lines.push(`REFUSED  ${name}: the record of what the kernel refused is gone, as when the task removes files from the temporary folder it runs in, so what it read is not known. No stamp written.`);
  } else if (code === 'REFUSED' && r.why) {
    lines.push(`REFUSED  ${name}: ${r.why}. Not run, and no stamp written.`);
  } else if (code === 'REFUSED') {
    lines.push(...refused());
  } else if (code === 'UNSTABLE') {
    lines.push(
      `UNSTABLE ${name}: its inputs changed during the run. No stamp written.`,
      ...lists(),
      '    If the task writes these files, list them in "outputs" where the repo commits them. Otherwise exclude',
      '    them from "inputs" with a "!" pattern, and name them under "scratch".',
    );
  } else if (code === 'CHANGED') {
    lines.push(
      `CHANGED  ${name}: what was there before the run differs after it. No stamp written.`,
      ...lists(),
      '    An enforced task may write only under its "scratch", "outputs" and "results", but it can still',
      '    change the mode or times of a file it may read, as chmod and touch do, and another program may write',
      '    in the repo while the task runs. Leave the inputs as they are, and stop any such program.',
    );
  } else if (code === 'DIFFERS') {
    lines.push(`DIFFERS  ${name}  (no stamp written)`, `    ${OFF_COMMIT}`, ...lists());
  } else if (code === 'NO OUTPUT') {
    lines.push(`NO OUTPUT ${name}: the task passed, and git sees no file its "outputs" match. A file the repo's .gitignore files ignore cannot be an output. No stamp written.`);
  } else if (code === 'NO RESULT') {
    lines.push(`NO RESULT ${name}: the task passed, and wrote no file its "results" match that git sees. A file the repo's .gitignore files ignore cannot be a result. No stamp written.`);
  } else {
    const { stamp } = r;
    const how = stamp.enforced ? 'enforced' : 'unenforced';
    const wrote = stamp.outputs === undefined ? '' : `${Object.keys(stamp.outputs).length} outputs, `;
    const found = stamp.results === undefined ? '' : `${Object.keys(stamp.results).length} results, `;
    lines.push(`STAMPED  ${name}  (${Object.keys(stamp.files).length} files, ${wrote}${found}${how}, ${stamp.seconds}s)`);
  }
  return lines;
}

// ---------- the commands ----------

// The flags that are gone, by name, and the line each exits 2 with.
const ENFORCEMENT_GONE = 'enforcement is no longer a flag, and `stamp run --write` writes only enforced stamps';
const WHO_WRITES = 'Who may write .stamps is for STAMP_KEY: with it set, CI reruns any task whose stamp it did not sign';
const GONE = {
  '--require-enforced': `--require-enforced is gone: ${ENFORCEMENT_GONE}`,
  '--no-enforce': `--no-enforce is gone: ${ENFORCEMENT_GONE}`,
  '--require-traced': `--require-traced is gone: ${ENFORCEMENT_GONE}`,
  '--strict': `--strict is gone: ${ENFORCEMENT_GONE}`,
  '--no-trace': `--no-trace is gone: ${ENFORCEMENT_GONE}`,
  '--require-runner': `--require-runner is gone. ${WHO_WRITES}`,
  '--require-author': `--require-author is gone. ${WHO_WRITES}`,
};

const REMEMBERED = 'Remembered on this machine. stamp run --write writes the stamps the repo commits.';

function cli(root, argv) {
  // The signing key. It leaves the environment here, so no task, tool or discover run starts
  // with it, and no task's "env" can hash it. A task can still read it from the environment of
  // a process above it, as /proc shows, so the key is no safer than the tasks are reviewed.
  const key = process.env.STAMP_KEY || null;
  delete process.env.STAMP_KEY;
  const stampsDir = path.join(root, '.stamps');
  // The stamps this clone or worktree remembers, in its own git folder, where git never sees them.
  let localDir;
  const localStore = () => (localDir ??= path.join(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).trim(), 'stamps'));
  const stampPath = (name, local = false) => path.join(local ? localStore() : stampsDir, `${name}.json`);
  // The tree as the command reads it. Whatever runs a task drops what it holds.
  const tree = new Tree(root);
  // The stamp, or null where there is no file. A stamp that cannot be read, is not JSON or is
  // not an object, as one left with merge conflict markers, gives { unreadable: why }, and
  // `stuck` where the file itself cannot be read, so a new stamp could not be written over it.
  const readStamp = (name, local) => {
    let text;
    try {
      text = fs.readFileSync(stampPath(name, local), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      return { unreadable: e.message, stuck: true };
    }
    let stamp;
    try {
      stamp = JSON.parse(text);
    } catch (e) {
      // On one line: the message can quote the file's text, newlines and all.
      return { unreadable: `not valid JSON: ${e.message.replace(/\s+/g, ' ')}` };
    }
    if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return { unreadable: 'not a JSON object' };
    return { stamp };
  };
  // A stamp written to .stamps is signed where there is a key. A local one never is.
  // With `spending`, the copies of the task's results are spent with the stamp just before it
  // is written: see spend. Where the stamp cannot be written, they are back in place, or, where
  // even that fails, the next command puts them back.
  const writeStamp = (name, stamp, local, spending = false) => {
    const { signature, ...rest } = stamp;
    if (!local && key) rest.signature = signStamp(rest, name, key);
    stamp = rest;
    const to = stampPath(name, local);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const text = `${JSON.stringify(stamp, null, 2)}\n`;
    if (spending) spend(localStore(), name, text);
    try {
      placeWhole(to, text);
    } catch (e) {
      if (spending) {
        try {
          unspend(localStore(), name);
        } catch {
          // The next command puts the spent copies back: the stamp is not in .stamps.
        }
      }
      throw e;
    }
  };
  // Writes the file whole and renames it into place, so a command killed partway leaves the
  // file it had or the new one. It is written beside the local stamps, in the git folder, where
  // the stamp workflow's commit step does not look. Where that fails, as where the git folder is
  // on another file system the rename cannot cross, it is written beside `to`, and the next
  // command removes one a killed command left there.
  const placeWhole = (to, text) => {
    const tmp = path.join(localStore(), `.writing-${process.pid}`);
    let first;
    try {
      fs.mkdirSync(localStore(), { recursive: true });
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, to);
      return;
    } catch (e) {
      first = e;
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // the folder is not there to hold it
      }
    }
    const near = `${path.join(path.dirname(to), `.${path.basename(to)}`)}.writing-${process.pid}`;
    try {
      fs.writeFileSync(near, text);
      fs.renameSync(near, to);
    } catch (e) {
      try {
        fs.rmSync(near, { force: true });
      } catch {
        // nothing there to remove
      }
      throw new Error(`${e.message}, and in the git folder: ${first.message}`);
    }
  };
  const unreadableLine = (name, why) => `.stamps/${name}.json cannot be read: ${why}`;

  // How a stamp stands against a snapshot: fresh | unsigned | stale | missing | unreadable |
  // altered. An altered task's inputs match its stamp and its outputs do not, or, for a stamp
  // in .stamps, its results do not: one was edited, added or removed after the run that wrote
  // the stamp. A plain run puts back the results that were there before it, so a local stamp
  // is not held to them. With a key, a stamp in .stamps that
  // would be fresh and does not verify is unsigned. A local stamp is never asked for a signature.
  const judge = (read, snap, name, local) => {
    if (!read) return { state: 'missing', stamp: null };
    if (read.unreadable) return { state: 'unreadable', stamp: null, why: read.unreadable, stuck: Boolean(read.stuck) };
    const { stamp } = read;
    if (stamp.inputHash !== snap.inputHash) return { state: 'stale', stamp };
    if ((stamp.outputHash ?? null) !== snap.outputHash) return { state: 'altered', stamp };
    if (!local && (stamp.resultHash ?? null) !== snap.resultHash) return { state: 'altered', stamp };
    return { state: !local && key && !verifyStamp(stamp, name, key) ? 'unsigned' : 'fresh', stamp };
  };
  // The state of the stamp in .stamps, with `snap`, and with `local`, the state of the stamp
  // this machine remembers, where `here` is true. A local stamp that cannot be read is taken
  // for none: it is this machine's own record, and a run writes over it.
  const stateOf = (name, task, { here = false } = {}) => {
    const snap = snapshot(root, task, process.env, tree);
    const st = { ...judge(readStamp(name, false), snap, name, false), snap };
    if (!here) return st;
    const local = judge(readStamp(name, true), snap, name, true);
    return { ...st, local: local.state === 'unreadable' ? { state: 'missing', stamp: null } : local };
  };

  // The files the last commit holds, as a Map from the path to a list of { mode, raw }, `raw` the
  // name's bytes as git gives them, read once, or null in a repo with no commit yet. Two names
  // that are not UTF-8 can read as the same text, so a path can have more than one, in git's
  // order. Any other git failure ends the command.
  let head;
  const headEntries = () => {
    if (head !== undefined) return head;
    const r = spawnSync('git', ['ls-tree', '-r', '-z', 'HEAD'], { cwd: root, maxBuffer: 1 << 30 });
    if (r.status !== 0) {
      const v = spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root, encoding: 'utf8' });
      if (v.status === 1 && !v.stdout) return (head = null);
      die(`git ls-tree -r HEAD failed: ${(r.stderr?.toString() || r.error?.message || `exit ${r.status ?? r.signal}`).trim()}`);
    }
    head = new Map();
    for (const rec of nulRecords(r.stdout)) {
      const tab = rec.indexOf(9);
      const [mode] = rec.subarray(0, tab).toString('utf8').split(' ');
      const raw = rec.subarray(tab + 1);
      const f = raw.toString('utf8');
      if (!head.has(f)) head.set(f, []);
      head.get(f).push({ mode, raw });
    }
    return head;
  };
  // What a checkout of the last commit writes for each name, by its bytes in latin1, kept across
  // tasks: a file's hash as `snapshot` hashes it, or a link's text. git compares a file after its
  // clean filters, so a file it calls unchanged can still differ on the disk. git writes these
  // names into a folder of their own, through an index of its own, with the last commit's
  // .gitattributes, so its eol settings and filters give the bytes a fresh checkout gives. The
  // filter commands and core.autocrlf come from git's config, as they do for a checkout. A filter
  // marked required that fails, as git-lfs does without its objects, ends the command.
  const checkedOut = new Map();
  const checkOut = (list) => {
    if (!list.length) return;
    let tmp;
    try {
      tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-checkout-')));
      const env = { ...process.env, GIT_INDEX_FILE: path.join(tmp, 'index') };
      const git = (args, input) => {
        const r = spawnSync('git', args, { cwd: root, env, input, maxBuffer: 1 << 30 });
        if (r.status !== 0) die(`git ${args.join(' ')} failed: ${(r.stderr?.toString() || r.error?.message || `exit ${r.status ?? r.signal}`).trim()}`);
      };
      git(['read-tree', 'HEAD']);
      const into = path.join(tmp, 'tree');
      git(['--attr-source=HEAD', 'checkout-index', '-z', '--stdin', `--prefix=${into}/`], Buffer.concat(list.flatMap(({ raw }) => [raw, Buffer.from([0])])));
      for (const { mode, raw } of list) {
        const at = Buffer.concat([Buffer.from(`${into}/`), raw]);
        const st = fs.lstatSync(at);
        checkedOut.set(raw.toString('latin1'), st.isSymbolicLink() ? { link: fs.readlinkSync(at) } : { hash: hashFile(at, mode === '100755') });
      }
    } catch (e) {
      if (e instanceof UsageError) throw e;
      die(`the files the last commit holds could not be checked out to compare with the outputs: ${e.message}`);
    } finally {
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
  // The hash `snapshot` gives a name a checkout of the last commit writes. A link is hashed with
  // what it points at, which is in the working tree as it is now, so that part is not kept.
  const checkoutHash = ({ raw }) => {
    const { hash, link } = checkedOut.get(raw.toString('latin1'));
    if (hash) return hash;
    const here = Buffer.concat([Buffer.from(`${root}/`), raw]);
    return lstatOf(here)?.isSymbolicLink() && fs.readlinkSync(here) === link ? hashLink(here) : `symlink\0${link}`;
  };
  // The outputs of a task whose bytes in `snap` are not the ones a checkout of the last commit
  // writes, changed, added or removed, sorted, or null where there is no commit.
  const offCommit = (task, snap) => {
    if (!task.outputs.length) return [];
    const entries = headEntries();
    if (!entries) return null;
    const mine = [...entries].filter(([f, list]) => !ALWAYS_IGNORED(f) && task.isOutput(f) && list.some((e) => e.mode !== '160000'));
    checkOut(mine.flatMap(([, list]) => list).filter((e) => e.mode !== '160000' && !checkedOut.has(e.raw.toString('latin1'))));
    // Two names that read as the same text are folded as `snapshot` folds them.
    const want = (list) => list.filter((e) => e.mode !== '160000').map(checkoutHash).reduce((a, h) => (a === null ? h : sha(`${a}\0${h}`)), null);
    const off = new Set(mine.filter(([f, list]) => snap.outputs[f] !== want(list)).map(([f]) => f));
    for (const f of Object.keys(snap.outputs)) if (!entries.has(f)) off.add(f);
    return [...off].sort();
  };

  const check = (tasks) => {
    let bad = 0;
    for (const [name, task] of tasks) {
      const st = stateOf(name, task, { here: true });
      const { snap } = st;
      const { code, ok, shown } = verdict(st);
      const { state, stamp } = shown;
      if (!ok) bad++;
      if (code === 'fresh') {
        console.log(`fresh    ${name}  (${Object.keys(snap.files).length} files, passed ${stamp.passedAt})`);
      } else if (code === 'fresh (here)') {
        console.log(`fresh (here) ${name}  (passed on this machine, not yet in .stamps)`);
      } else if (code === 'UNENFORCED') {
        console.log(`UNENFORCED ${name}  (the stamp in .stamps was written by a run that did not enforce the task's globs)`);
      } else if (code === 'UNSIGNED') {
        console.log(`UNSIGNED ${name}  (the stamp in .stamps is not signed by this repo's key, so CI did not write it)`);
      } else if (code === 'UNREADABLE') {
        // `run --write` cannot write over a stamp it cannot read at all, so naming it would not help.
        const fix = st.stuck ? 'fix or delete it' : `fix or delete it, or have "stamp run --write ${name}" write a new one`;
        console.log(`UNREADABLE ${name}  (${unreadableLine(name, st.why)}, so ${fix})`);
      } else if (code === 'ALTERED') {
        console.log(`ALTERED  ${name}  (an output or a result is not the one the stamped run wrote)`);
        if ((stamp.outputHash ?? null) !== snap.outputHash) printList('outputs', fileDrift(stamp.outputs, snap.outputs));
        if (shown === st && (stamp.resultHash ?? null) !== snap.resultHash) printList('results', fileDrift(stamp.results, snap.results));
      } else {
        console.log(`${state.toUpperCase().padEnd(8)} ${name}`);
        if (stamp) printList('drift', describeDrift(stamp, snap, task));
      }
    }
    if (bad) console.log(`\n${bad} task(s) need "stamp run".`);
    return bad ? 1 : 0;
  };

  const run = (tasks, flags) => {
    const write = flags.has('--write');
    const gap = tasks.length > 0 ? enforcementGap() : null;
    if (gap) {
      const msg = `enforcing a task's globs needs ${gap}, and this machine lacks it`;
      if (write) {
        console.error(`stamp: ${msg}. stamp run --write writes only enforced stamps, so no task was run.`);
        return 1;
      }
      console.log(`note: ${msg}. Tasks run unenforced, and their stamps say so.\n`);
    }
    const canEnforce = gap === null;
    let remembered = false;
    // Runs one task unless it is fresh. Returns true where it is fresh or got a stamp.
    const runOne = (name, task, force) => {
      // run --write reads freshness from .stamps alone, and the local stamp only to copy it.
      const before = stateOf(name, task, { here: true });
      // No stamp could be written over a stamp in .stamps that cannot be read at all.
      if (write && before.stuck) {
        console.log(`UNREADABLE ${name}  (${unreadableLine(name, before.why)}). Not run, and no stamp written. Fix or delete the file.`);
        return false;
      }
      const p = plan(before, { write, force, canEnforce });
      if (p.skip) {
        console.log(`fresh    ${name}  (skipped)`);
        return true;
      }
      // A task that got no stamp in this run may have left, or removed, outputs no stamp vouches
      // for. A task whose inputs hold one, now or when it was stamped, would build on them, so it
      // does not run, nor has its local stamp copied. A later run runs it once the other task has a stamp.
      const inputs = new Set([...Object.keys(before.snap.files), ...Object.keys(before.stamp?.files ?? {}), ...Object.keys(before.local?.stamp?.files ?? {})]);
      const blocked = [...failed].flatMap((other) => {
        return [...inputs].filter(byName.get(other).isOutput).sort().map((f) => [other, f]);
      });
      const held = task.results.length > 0;
      // The stamp a plain run remembers vouches for the results it kept in the git folder, so
      // they go in the tree with the copied stamp. Where they are gone or differ, the task runs.
      const placeKept = () => {
        const { kept } = heldDirs(localStore(), name);
        if (!fs.existsSync(kept)) return false;
        setAside(root, localStore(), name, task);
        placeFiles(root, kept);
        tree.drop();
        if (snapshot(root, task, process.env, tree).resultHash === before.local.stamp.resultHash) return true;
        putBack(root, localStore(), name);
        tree.drop();
        return false;
      };
      if (p.copy && !blocked.length) {
        const off = offCommit(task, before.snap);
        if (off?.length) {
          for (const line of render({ code: 'DIFFERS', name, notes: [], lists: [{ label: 'outputs', items: off }] })) console.log(line);
          return false;
        }
        if (!held || placeKept()) {
          try {
            writeStamp(name, before.local.stamp, false, held);
          } catch (e) {
            if (held) putBack(root, localStore(), name);
            tree.drop();
            console.log(`UNWRITABLE ${name}: its stamp could not be written to .stamps: ${e.message}`);
            return false;
          }
          if (held) dropAside(localStore(), name);
          console.log(`COPIED   ${name}  (the stamp this machine remembers is fresh and enforced, so it is written to .stamps without a run)`);
          return true;
        }
      }
      if (write && before.state === 'unreadable') {
        console.log(`note: ${unreadableLine(name, before.why)}. ${name} runs as if it had no stamp.`);
      }
      // A tool that fails says nothing a stamp could hold, so the task is not run.
      if (before.snap.toolsFailed.length) {
        for (const [cmd, why] of before.snap.toolsFailed) console.log(`TOOL     ${name}: the tool "${cmd}" ${why}. Not run, and no stamp written.`);
        return false;
      }
      let facts;
      // Whether this run set the task's results aside, and so must put them back or drop the copies.
      let aside = false;
      // Puts the results that were there before the run back, where it set them aside.
      const settle = (keep) => {
        if (!aside) return null;
        let kept = null;
        if (keep && !write) kept = keepResults(root, localStore(), name, task);
        if (keep && write) dropAside(localStore(), name);
        else putBack(root, localStore(), name);
        tree.drop();
        return kept;
      };
      try {
        if (blocked.length) {
          facts = { blocked };
        } else {
          // A copy that could not be made runs the task, and only run --write copies.
          const enforce = p.run?.enforce ?? canEnforce;
          console.log(`RUN      ${name}: ${task.run}`);
          executed = true;
          if (held) {
            setAside(root, localStore(), name, task);
            aside = true;
            tree.drop();
          }
          facts = gatherRun(tree, task, name, { enforce });
          // run --write stamps outputs only where they are the bytes a checkout of the last commit writes.
          if (write && facts.after) facts.offCommit = offCommit(task, facts.after);
        }
      } catch (e) {
        settle(false);
        throw e;
      }
      const today = new Date().toISOString().slice(0, 10);
      const result = judgeRun(facts, { name, task, today, before });
      // The notes print before the stamp is written, and the outcome's lines after it.
      const lines = render(result);
      const shown = result.notes.length;
      for (const line of lines.slice(0, shown)) console.log(line);
      if (result.stamp) {
        try {
          writeStamp(name, result.stamp, !write, write && aside);
        } catch (e) {
          settle(false);
          console.log(`UNWRITABLE ${name}: the task passed, and its stamp could not be written: ${e.message}`);
          return false;
        }
        if (!write) remembered = true;
      }
      const kept = settle(result.code === 'STAMPED');
      for (const line of lines.slice(shown)) console.log(line);
      if (kept) console.log(`    The results this run wrote are kept in ${kept}, and the files there before the run are back in the tree.`);
      return result.code === 'STAMPED';
    };

    // Tasks run in the order the config lists them, and a task that reads what another writes
    // is listed after it, so each runs once. After each task, the files it made are held to the
    // same rules as the tree was before the run.
    const byName = new Map(tasks);
    const failed = new Set();
    const passed = [];
    let executed;
    for (const [name, task] of tasks) {
      executed = false;
      const ok = runOne(name, task, flags.has('--force'));
      if (ok) passed.push([name, task]);
      else failed.add(name);
      if (executed) refuseClashes(tree, all, { order: true });
    }
    // A later task may still have changed an earlier one's inputs through files its "outputs"
    // do not match, such as its scratch. The stamp then no longer holds, and the run fails.
    for (const [name, task] of passed) {
      const st = stateOf(name, task, { here: true });
      const { snap } = st;
      // The stamp the task stands on: the one in .stamps for --write, else either.
      const held = write ? st : verdict(st).ok ? null : st.local.state === 'stale' ? st.local : st;
      if (held?.state !== 'stale') continue;
      console.log(`STALE    ${name}: a task listed after it changed its inputs. Its stamp does not match them.`);
      printList('drift', describeDrift(held.stamp, snap, task));
      failed.add(name);
    }
    if (remembered) console.log(`\n${REMEMBERED}`);
    return failed.size ? 1 : 0;
  };

  // A task whose stamp in .stamps is not fresh and enforced cannot be audited, and that fails
  // the audit too: a hash that differs here, as when an env value is set only where stamps are
  // written, would otherwise pass with nothing rerun.
  const audit = (tasks) => {
    let lies = 0;
    let unaudited = 0;
    for (const [name, task] of tasks) {
      const { state, stamp, why } = stateOf(name, task);
      if (state !== 'fresh' || stamp.enforced !== true) {
        const reason = state === 'fresh' ? 'the stamp was written by a run that did not enforce the task\'s globs'
          : state === 'unsigned' ? 'the stamp is not signed by this repo\'s key'
          : state === 'unreadable' ? unreadableLine(name, why) : `the stamp does not match the ${state === 'altered' ? 'outputs or results' : 'inputs'} here`;
        console.log(`${(state === 'fresh' ? 'UNENFORCED' : state.toUpperCase()).padEnd(8)} ${name}  (not audited: ${reason})`);
        unaudited++;
        continue;
      }
      console.log(`AUDIT    ${name}: ${task.run}`);
      // The results are put back after the rerun, so the audit leaves them as it found them.
      const held = task.results.length > 0;
      if (held) {
        setAside(root, localStore(), name, task);
        tree.drop();
      }
      let res;
      let rerun;
      try {
        res = execute(root, task, { enforce: false });
        tree.drop();
        if (res.exit === 0) rerun = snapshot(root, task, process.env, tree);
      } finally {
        if (held) {
          putBack(root, localStore(), name);
          tree.drop();
        }
      }
      if (res.exit !== 0) {
        console.log(`DISAGREE ${name}: the stamp says pass, and the rerun exited ${res.exit}.`);
        lies++;
        continue;
      }
      // The rerun's outputs stay in the working tree, so `git diff` shows how they differ.
      if (rerun.outputHash !== (stamp.outputHash ?? null)) {
        console.log(`DISAGREE ${name}: the rerun wrote outputs that differ from the stamped ones.`);
        printList('outputs', fileDrift(stamp.outputs, rerun.outputs));
        lies++;
        continue;
      }
      // Results differ from run to run, so a rerun's are shown and do not fail the audit.
      console.log(`agree    ${name}`);
      if (held) printList('results that differ from the stamped ones', fileDrift(stamp.results, rerun.results));
    }
    if (unaudited) console.log(`\n${unaudited} task(s) not audited. Each needs "stamp run --write", or the same env and tools as where it was stamped.`);
    return lies || unaudited ? 1 : 0;
  };

  const list = (tasks) => {
    for (const [name, task] of tasks) {
      const st = stateOf(name, task, { here: true });
      const { snap } = st;
      const { code, shown: { stamp } } = verdict(st);
      const extra = stamp
        ? `${stamp.enforced ? 'enforced' : 'unenforced'}, passed ${stamp.passedAt}`
        : st.state === 'unreadable' ? unreadableLine(name, st.why) : 'never stamped';
      console.log(`${code.toLowerCase().padEnd(8)} ${name}  (${Object.keys(snap.files).length} files, ${extra})`);
    }
    return 0;
  };

  // The paths the "outputs" of the tasks fresh in .stamps match, among the files git sees, or
  // with --results the paths their "results" match. A tracked one the run removed is printed
  // too, so `git add -A` on the list stages the removal. A task whose stamp there is not fresh
  // and enforced prints none: no stamp in .stamps vouches for what a failed build left.
  const outputs = (tasks, flags) => {
    const key = flags.has('--results') ? 'isResult' : 'isOutput';
    const fresh = ([name, task]) => {
      try {
        return verdict(stateOf(name, task)).code === 'fresh';
      } catch (e) {
        // A task whose files cannot be looked at or read is not fresh, and the others still are.
        if (!(e instanceof UsageError)) throw e;
        console.error(`stamp: ${name}: ${e.message}`);
        return false;
      }
    };
    const isOutput = tasks.filter(fresh).map(([, task]) => task[key]);
    // A name is printed as git gives its bytes, so `git add` takes one that is not UTF-8.
    const paths = tree.files().filter((f) => !ALWAYS_IGNORED(f.path) && isOutput.some((m) => m(f.path)));
    const end = Buffer.from(flags.has('--nul') ? '\0' : '\n');
    process.stdout.write(Buffer.concat(paths.sort(byPath).flatMap((f) => [f.raw, end])));
    return 0;
  };

  // Runs one task unenforced under a trace, prints which repo files it read that its globs do
  // not declare and which declared ones it never read, and writes no stamp. It exits with the
  // task's exit status.
  const discover = (tasks) => {
    if (!straceAvailable(DISCOVER_STRACE)) die(`discover needs ${STRACE_NEEDED}, on Linux, and this machine lacks it`);
    const [[name, task]] = tasks;
    // A file the task matches that cannot be looked at ends the command here, before the task runs.
    const { files: declared } = snapshot(root, task, process.env, tree);
    console.log(`RUN      ${name}: ${task.run}  (discover: unenforced, and no stamp written)`);
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-')));
    try {
      // As an enforced run does: temporary files and Python's caches outside the repo.
      fs.mkdirSync(path.join(tmp, 'tmp'));
      const env = { ...process.env, PWD: root, GIT_OPTIONAL_LOCKS: '0', TMPDIR: path.join(tmp, 'tmp'), PYTHONPYCACHEPREFIX: path.join(tmp, 'pycache') };
      const held = task.results.length > 0;
      if (held) setAside(root, localStore(), name, task);
      let prep;
      let r;
      try {
        prep = prepare(root, task);
        const log = path.join(tmp, 'discover.log');
        r = spawnSync('strace', [...DISCOVER_STRACE, '-o', log, 'sh', '-c', task.run], { cwd: root, env, stdio: 'inherit' });
        tree.drop();
        const files = readDiscovery(linesOf(log), root).filter((f) => {
          const st = lstatOf(path.join(root, f));
          return st && !st.isDirectory();
        });
        const isDeclared = (f) => task.isInput(f) || task.isCovered(f) || task.isScratch(f) || task.isOutput(f) || task.isResult(f);
        for (const line of printDiscovery(name, files, isDeclared, Object.keys(declared))) console.log(line);
      } finally {
        prep?.done();
        if (held) putBack(root, localStore(), name);
      }
      return r.status ?? 1;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Each command's flags. A flag that takes a value is written --flag=value.
  const FLAGS = {
    check: {},
    run: { '--force': false, '--write': false },
    audit: {},
    list: {},
    outputs: { '--nul': false, '--results': false },
    discover: {},
  };
  const [cmd, ...rest] = argv;
  const commands = { check, run, audit, list, outputs, discover };
  if (!Object.hasOwn(commands, cmd)) {
    console.error('usage: stamp.mjs <check|run|audit|list|outputs|discover> [task...] [--force] [--write] [--nul] [--results]');
    return 2;
  }
  const flags = new Map();
  for (const a of rest.filter((x) => x.startsWith('--'))) {
    const eq = a.indexOf('=');
    const flag = eq < 0 ? a : a.slice(0, eq);
    if (Object.hasOwn(GONE, flag)) die(GONE[flag]);
    const takesValue = FLAGS[cmd][flag];
    if (takesValue === undefined) die(`${cmd} does not take ${a}`);
    if (takesValue && (eq < 0 || eq === a.length - 1)) die(`${flag} needs a value: ${flag}=<value>`);
    if (!takesValue && eq >= 0) die(`${flag} takes no value`);
    flags.set(flag, takesValue ? a.slice(eq + 1) : true);
  }
  // A command killed while a task ran left that task's results aside. They go back first.
  putBackAll(root, localStore(), stampsDir);
  const names = rest.filter((a) => !a.startsWith('--'));
  if (cmd === 'discover' && names.length !== 1) die('discover takes exactly one task name, and no flag');
  const all = loadTasks(root);
  for (const n of names) if (!Object.hasOwn(all, n)) die(`unknown task "${n}"`);
  // Named tasks run and are checked in the order the config lists them, each once.
  const selected = Object.entries(all).filter(([n]) => names.length === 0 || names.includes(n));
  if (cmd === 'run' || cmd === 'check') refuseClashes(tree, all, { order: cmd === 'run' });
  if (cmd === 'run' || cmd === 'audit' || cmd === 'discover') refuseTrackedScratch(root, selected);
  return commands[cmd](selected, flags);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let code;
  try {
    const top = spawnSync('git', ['rev-parse', '--show-toplevel']);
    if (top.status !== 0) die('this folder is in no git repo');
    const raw = top.stdout.subarray(0, top.stdout.at(-1) === 10 ? -1 : undefined);
    const text = raw.toString('utf8');
    // Every path here is text, so a repo path that is not UTF-8 names a folder that is not there.
    if (!Buffer.from(text).equals(raw)) die(`the repo's path ${JSON.stringify(text)} is not UTF-8, and stamp.mjs works only in a repo whose path is`);
    code = cli(fs.realpathSync(text), process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`stamp: ${e.message}`);
    code = 2;
  }
  process.exit(code);
}
