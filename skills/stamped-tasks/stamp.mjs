#!/usr/bin/env node
// stamp.mjs: record a slow command's passing result in git, and rerun the command only when
// its input files change. The command is a check, or a build whose outputs the repo commits.
//
//   check  [task...] [--require-enforced] [--require-runner=<name>]
//                                  Do the committed stamps still match the inputs, and the
//                                  committed outputs still match the stamps? Cheap. Where
//                                  no runner is named, a missing or stale stamp of a task
//                                  whose "local" is defer, and whose outputs are the ones
//                                  its stamp or git holds, prints DEFERRED and does not fail.
//                                  So does its fresh unenforced stamp under --require-enforced.
//                                  A stamp that is not a JSON object prints UNREADABLE and
//                                  fails, whatever "local" and STAMP_RUNNER say.
//   run    [task...] [--force] [--no-enforce] [--require-enforced]
//                                  Run stale tasks with the kernel enforcing their globs
//                                  (Landlock, with strace to read what it refused), and
//                                  write stamps. A task that read a file its globs do not
//                                  declare gets none, and so does one that changed what was
//                                  there before it ran, outside its "scratch", its "outputs"
//                                  and its "result". Scratch is emptied before the task runs.
//                                  A task listed before one whose "outputs" it reads exits 2.
//                                  Where enforcement is missing, the stamp says enforced:
//                                  false, and --require-enforced refuses to write it. A task
//                                  with "untraceable": true runs unenforced. A named runner
//                                  (STAMP_RUNNER) does with a fresh stamp another runner
//                                  wrote what the task's "ci" says: trust skips it, confirm
//                                  (the default) reruns it and fails where an output differs,
//                                  rebuild reruns it and keeps what the rerun wrote.
//                                  Where no runner is named, a task whose "local" is defer
//                                  is skipped while its stamp is missing or stale and its
//                                  outputs are the ones its stamp or git holds, unless the
//                                  task is named.
//   discover <task>                Run one task unenforced under strace, list the files it
//                                  read that its globs do not declare and the declared ones
//                                  it never read, and write no stamp. Exits with the task's
//                                  exit status.
//   audit  [task...]               Rerun fresh tasks and write no stamp. Fail if a stamp says
//                                  pass and the rerun fails, or the rerun writes an output
//                                  that differs from the stamped one, or a task's stamp is
//                                  stale, missing or unreadable, so it could not be audited. A result
//                                  that differs from the stamped one is printed and does not
//                                  fail.
//   list                           Show each task's state.
//   outputs [task...] [--nul]      Print each path the "outputs" of the fresh tasks match, one
//                                  a line, for a workflow to commit beside the stamps.
//
// Config: stamp.config.json at the repo root. Stamps: .stamps/<task>.json, committed.
// Needs Node 18 or later and git. Enforcing needs Linux with Landlock ABI 2 or later, python3,
// and strace 5.15 or later.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPolicy, enforced as underLandlock, landlockAbi } from './landlock.mjs';
import { DISCOVER_STRACE, REFUSAL_STRACE, printDiscovery, printRefusals, readDiscovery, readRefusals } from './refusals.mjs';

// The version of the hashing and coverage rules. It is part of every input hash, so raising
// it makes every stamp stale. Raise it only when a change here alters what a stamp vouches
// for: which files are hashed, how, or what a run accepts. A release that changes none of
// those leaves it alone, and existing stamps stay fresh. 12: the kernel enforces a task's
// globs in place of the trace reader, and a stamp says `enforced` in place of `traced`, so
// every stamp runs once under the new model.
export const FORMAT = 12;

// What a named runner does with a fresh stamp another runner wrote, by a task's "ci" key:
// skip it, rerun the task and fail where an output differs, or rerun it and keep its outputs.
const CI_VALUES = ['trust', 'confirm', 'rebuild'];
// Whether the check where no runner is named needs a task's stamp, by its "local" key: require
// it, or leave a missing or stale stamp to a named runner.
const LOCAL_VALUES = ['require', 'defer'];
const ALWAYS_IGNORED = (f) => f === '.git' || f.startsWith('.git/') || f === '.stamps' || f.startsWith('.stamps/');

const sha = (data) => createHash('sha256').update(data).digest('hex');
// A command the config or the arguments refuse. The CLI's entry prints it and exits 2.
class UsageError extends Error {}
const die = (msg) => {
  throw new UsageError(msg);
};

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
const TASK_KEYS = ['run', 'inputs', 'covered', 'scratch', 'outputs', 'env', 'tools', 'result', 'untraceable', 'ci', 'local'];
const GLOB_KEYS = ['inputs', 'covered', 'scratch', 'outputs'];

/**
 * A task as the rest of the script reads it, from its config as written, or exit 2 naming the
 * task and what is wrong. A leading ./ comes off each glob here, as a path never starts with
 * one, and nowhere else. The defaults are filled in here, and the matchers built. `definition`
 * holds the keys as the config writes them, with the defaults, for the input hash.
 */
export function buildTask(name, t) {
  if (!/^[\w.-]+$/.test(name)) die(`task name "${name}" must match [A-Za-z0-9_.-]+`);
  if (!isObject(t)) die(`task "${name}" must be an object`);
  for (const key of Object.keys(t)) {
    if (!TASK_KEYS.includes(key)) die(`task "${name}": "${key}" is not a key a task takes. It takes ${TASK_KEYS.map((k) => `"${k}"`).join(', ')}`);
  }
  if (typeof t.run !== 'string') die(`task "${name}" needs a "run" command`);
  if (!Array.isArray(t.inputs) || t.inputs.length === 0) die(`task "${name}" needs "inputs" globs`);
  for (const key of ['inputs', 'covered', 'scratch', 'env', 'tools', 'outputs']) {
    const v = t[key];
    if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
      die(`task "${name}": "${key}" must be a list of strings`);
    }
  }
  if (t.result !== undefined && typeof t.result !== 'string') die(`task "${name}": "result" must be a path`);
  // An empty "result" names no file, as it did before the check below. A trailing slash comes
  // off, as the file the task writes has none.
  const result = t.result ? path.posix.normalize(t.result).replace(/(.)\/+$/, '$1') : null;
  if (result !== null && (path.posix.isAbsolute(result) || result === '.' || result === '..' || result.startsWith('../') || ALWAYS_IGNORED(result))) {
    die(`task "${name}": "result" must be a path to a file in the repo, outside .git and .stamps, not ${JSON.stringify(t.result)}`);
  }
  if (t.untraceable !== undefined && typeof t.untraceable !== 'boolean') die(`task "${name}": "untraceable" must be true or false`);
  if (t.ci !== undefined && !CI_VALUES.includes(t.ci)) die(`task "${name}": "ci" must be "trust", "confirm" or "rebuild", not ${JSON.stringify(t.ci)}`);
  if (t.local !== undefined && !LOCAL_VALUES.includes(t.local)) die(`task "${name}": "local" must be "require" or "defer", not ${JSON.stringify(t.local)}`);
  const globs = Object.fromEntries(GLOB_KEYS.map((key) => [key, (t[key] ?? []).map((g) => g.replace(/^(!?)(?:\.\/)+/, '$1'))]));
  for (const key of ['scratch', 'outputs']) {
    // The kernel grants a folder whole or not at all, so an entry names one as P/**, or a file.
    const odd = globs[key].find((g) => g.startsWith('!') || (hasWildcard(g) && !(g.endsWith('/**') && g.length > 3 && !hasWildcard(g.slice(0, -3)))));
    if (odd !== undefined) die(`task "${name}": "${key}" entry ${JSON.stringify(odd)}: scratch and outputs name a whole folder as P/** or a file by its name, since the kernel grants a folder whole or not at all`);
    // An enforced task may not write under .git or .stamps, so no glob may say it does.
    const bad = globs[key].find((g) => ALWAYS_IGNORED(g.slice(0, g.search(/[*?]|$/)).replace(/\/+$/, '')));
    if (bad !== undefined) die(`task "${name}": "${key}" may not name a path under .git or .stamps, as ${JSON.stringify(bad)} does`);
  }
  return {
    name,
    run: t.run,
    ...globs,
    env: t.env ?? [],
    tools: t.tools ?? [],
    result,
    untraceable: t.untraceable === true,
    ci: t.ci ?? 'confirm',
    local: t.local ?? 'require',
    isInput: matcher(globs.inputs),
    isCovered: matcher(globs.covered),
    isScratch: matcher(globs.scratch),
    isOutput: matcher(globs.outputs),
    definition: {
      run: t.run,
      inputs: t.inputs,
      covered: t.covered ?? [],
      scratch: t.scratch ?? [],
      env: t.env ?? [],
      tools: t.tools ?? [],
      result: t.result ?? null,
      outputs: t.outputs ?? [],
      // Only when set, so a task without the key keeps the hash it had before the key existed.
      ...(t.untraceable && { untraceable: true }),
    },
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
  const out = execFileSync('git', args, { cwd: root, maxBuffer: 1 << 30 });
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
 * Tracked files plus untracked ones git does not ignore, each as { path, raw, abs }. An ignored
 * file cannot be an input. `raw` is the name's bytes as git gives them and `abs` the bytes of
 * where it is, so a name that is not UTF-8 is read where it is. `path` is the text the bytes
 * decode to, as scanTree keys the same name, so a traced read of it matches.
 */
const repoFiles = (root) => {
  // git lists a path in conflict once for each stage of it.
  const seen = new Set();
  return gitRecords(root, ['ls-files', '-co', '--exclude-standard', '-z'])
    .filter((raw) => !seen.has(raw.toString('latin1')) && seen.add(raw.toString('latin1')))
    .map((raw) => ({ path: raw.toString('utf8'), raw, abs: Buffer.concat([Buffer.from(`${root}/`), raw]) }));
};

/**
 * Exit 2 where the "outputs" of two tasks match one file git sees, naming both and the file.
 * With `order`, exit 2 too where a task's "outputs" match a file that the "inputs" of a task
 * listed before it match, since that task would read the file before it is written.
 */
function refuseClashes(tree, all, { order }) {
  const tasks = Object.entries(all);
  const files = tree.files()
    .filter((f) => !ALWAYS_IGNORED(f.path) && fs.lstatSync(f.abs, { throwIfNoEntry: false }))
    .map((f) => f.path)
    .sort();
  for (const f of files) {
    const writers = tasks.filter(([, task]) => task.isOutput(f)).map(([name]) => name);
    if (writers.length > 1) die(`the "outputs" of ${writers[0]} and ${writers[1]} both match ${f}. A file may be the output of one task only`);
    if (!order || writers.length === 0) continue;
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
 * A submodule, by the commit its checkout is at and by what `git status` shows changed in it,
 * with the bytes of each file it lists, so a second edit to a changed file shows too. One that
 * is not checked out is hashed by the commit git records for it.
 */
function hashSubmodule(root, rel, abs, recorded) {
  if (!abs.equals(Buffer.from(path.join(root, rel)))) die(`the submodule at ${rel} has a path that is not UTF-8, so git cannot be run in it`);
  const dir = path.join(root, rel);
  // A checkout at the recorded commit with nothing changed hashes as one not checked out does.
  const h = createHash('sha256').update('submodule\0');
  if (!fs.existsSync(path.join(dir, '.git'))) return h.update(`commit ${recorded}\0`).digest('hex');
  const git = (...args) => execFileSync('git', args, { cwd: dir, maxBuffer: 1 << 30 });
  h.update(`commit ${git('rev-parse', 'HEAD').toString('utf8').trim()}\0`);
  const listed = gitRecords(dir, ['status', '--porcelain', '-z', '--untracked-files=all']);
  for (let i = 0; i < listed.length; i++) {
    const rec = listed[i];
    h.update(rec).update('\0');
    // A rename or a copy is followed by the name it came from.
    if (/[RC]/.test(rec.subarray(0, 2).toString('latin1'))) h.update(listed[++i] ?? '').update('\0');
    const at = Buffer.concat([Buffer.from(`${dir}/`), rec.subarray(3)]);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (st?.isFile()) h.update(hashFile(at, st.mode & 0o100));
    else if (st?.isSymbolicLink()) h.update(fs.readlinkSync(at));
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
 * The tree as one command reads it until a task runs: git's list of files, which of them differ
 * from the last commit, what git's index records, whether git reads the executable bit from the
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
    this.changed = undefined;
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
 * one hash over those, null for a task that declares none. A file "outputs" matches is never
 * one of the same task's inputs, so a build does not make itself stale.
 */
export function snapshot(root, task, env = process.env, tree = new Tree(root)) {
  const files = {};
  const outputs = {};
  const recorded = (f) => tree.recorded(f);
  for (const { path: f, abs } of [...tree.files()].sort(byPath)) {
    if (ALWAYS_IGNORED(f)) continue;
    const into = task.isOutput(f) ? outputs : task.isInput(f) ? files : null;
    if (!into) continue;
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    let hash = null;
    if (st?.isFile()) {
      // Where git does not read the bit from the disk, it is the one git records.
      hash = tree.hash(f, st, () => hashFile(abs, tree.fileMode() ? st.mode & 0o100 : recorded(f)?.mode === '100755'));
    } else if (st?.isSymbolicLink()) hash = tree.hash(f, st, () => hashLink(abs));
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
  return { inputHash, files, tools, toolsFailed, outputs, outputHash };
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
 * The places a task may change, from its scratch globs, `before`, the tree from before the
 * run, and `files`, paths that are scratch whatever the globs say, with all under them, as
 * the result file is.
 * `has` says whether a path is in one. A folder is in one when a glob takes everything under
 * it, so `tmp/**` takes `tmp` too and `tmp/*` does not, and when nothing it held before the
 * run is left out, as a "!" pattern leaves a path out of every glob.
 * `areas` gives the globs a path is in, each with the files it `holds`.
 */
export function scratchOf(globs = [], before = new Map(), files = []) {
  const not = globs.filter((g) => g.startsWith('!')).map((g) => globToRe(g.slice(1)));
  const out = (f) => not.some((r) => r.test(f));
  // Names no glob spells out, one, two and three folders down: a glob that takes all three
  // under a folder takes whatever the folder may hold.
  const under = ['\u0001', '\u0001/\u0002', '\u0001/\u0002/\u0003'];
  const areas = globs.filter((g) => !g.startsWith('!')).map((g) => {
    const re = globToRe(g);
    const folder = (f) => (before.get(f)?.kind ?? 'd') === 'd' && under.every((u) => re.test(`${f}/${u}`));
    return { within: (f) => !out(f) && (re.test(f) || folder(f)), holds: (f) => re.test(f) && !out(f) };
  });
  for (const file of files) {
    const takes = (f) => f === file || f.startsWith(`${file}/`);
    areas.push({ within: takes, holds: takes });
  }
  // The folders that held, before the run, something no glob takes.
  const keeps = new Set();
  if (areas.length) {
    for (const rel of before.keys()) {
      if (ALWAYS_IGNORED(rel) || areas.some((a) => a.within(rel))) continue;
      for (let d = path.posix.dirname(rel); d !== '.' && !keeps.has(d); d = path.posix.dirname(d)) keeps.add(d);
    }
  }
  const known = new Map();
  const has = (f) => {
    if (!known.has(f)) known.set(f, !keeps.has(f) && areas.some((a) => a.within(f)));
    return known.get(f);
  };
  return { has, areas: (f) => areas.filter((a) => a.within(f)) };
}

// ---------- tracing ----------

// What stands at `abs`, for the trace's reader to ask once the run is over.
function lookAt(abs) {
  try {
    const st = fs.lstatSync(abs);
    return st.isSymbolicLink() ? { kind: 'l', link: fs.readlinkSync(abs) } : { kind: st.isDirectory() ? 'd' : 'f' };
  } catch {
    return null;
  }
}

/**
 * The program the kernel runs the file at `abs` with, where it runs it with one: the program
 * a script's "#!" line names, or the loader a 64-bit little-endian ELF program asks for.
 */
export function runsWith(abs) {
  let fd;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return null;
    const head = Buffer.alloc(256);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    if (head.toString('latin1', 0, 2) === '#!') return head.toString('utf8', 2, n).split('\n')[0].trim().split(/[ \t]/)[0] || null;
    if (n < 64 || head.toString('latin1', 0, 6) !== '\x7fELF\x02\x01') return null;
    const at = Number(head.readBigUInt64LE(32));
    const size = head.readUInt16LE(54);
    const header = Buffer.alloc(56);
    for (let i = 0; i < head.readUInt16LE(56); i++) {
      if (fs.readSync(fd, header, 0, 56, at + i * size) < 56) break;
      if (header.readUInt32LE(0) !== 3) continue;
      const name = Buffer.alloc(Math.min(Number(header.readBigUInt64LE(32)), 4096));
      fs.readSync(fd, name, 0, name.length, Number(header.readBigUInt64LE(8)));
      return name.toString('utf8').split('\0')[0] || null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The strace `run` puts on a task. fchdir moves a process, setns, fsmount and mount_setattr
// can give it other mounts, unshare can give a thread a folder of its own, and
// open_by_handle_at opens a file by no path, and none of them is in a class of calls. In a
// pid namespace a fork returns the child's id there, so strace is asked to print its own id
// for the child beside it. A process that ends is printed, so that a call it was in the
// middle of does not wait for a return that never comes.
// strace does not show a file opened through io_uring, so the task is told the kernel has
// none: setting one up fails with ENOSYS, and a program falls back to plain calls.
export const STRACE = [
  '-f', '-q', '-y', '--pidns-translation',
  '-e', 'trace=%file,%process,fchdir,setns,unshare,open_by_handle_at,fsmount,mount_setattr,io_uring_setup',
  '-e', 'inject=io_uring_setup:error=ENOSYS',
];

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

/**
 * What of `differs`, from changedSince, still counts once the trace is read. A file that
 * only gained or lost a name was not written. Where the task read a name it hard linked in
 * from outside the repo, the file from before the run with that name's inode is the one it
 * read, and is added to the trace's reads. A name that is gone cannot be matched, so the
 * files stay listed.
 */
export function settleLinked(root, before, differs, trace) {
  if (trace.aliasLost) return differs;
  const id = (st) => `${st.dev}:${st.ino}`;
  const names = new Set();
  for (const alias of trace.aliases) {
    try {
      names.add(id(fs.lstatSync(path.join(root, alias), { bigint: true })));
    } catch {
      return differs;
    }
  }
  for (const d of differs) if (d.what === 'linked' && names.has(id(before.get(d.path)))) trace.reads.add(d.path);
  return differs.filter((d) => d.what !== 'linked');
}

/**
 * The files from before the run, in `before`, under `root`, that are the file at each path in
 * `paths` once the run is over: a file outside the repo may be a second name for one in it. A
 * path that is gone by then, or holds a file the repo held none of, gives none. Neither does a
 * file `exempt` takes, as scratch is: a package manager links its store into a scratch folder,
 * and a read of the store is a read outside the repo. An inode number freed in the run may be
 * given to a new file, so a match counts only where the file was born when the one from
 * before the run was, or where a name in the repo still holds it.
 */
export function sameFiles(root, before, paths, exempt = () => false) {
  const id = (st) => `${st.dev}:${st.ino}`;
  const named = new Map();
  for (const [rel, was] of before) {
    if (was.kind !== 'f' || !(was.nlink >= 2n) || exempt(rel)) continue;
    const key = id(was);
    if (!named.has(key)) named.set(key, []);
    named.get(key).push(rel);
  }
  const out = new Set();
  if (named.size === 0) return out;
  const holds = (rel, st) => {
    try {
      return id(fs.lstatSync(path.join(root, rel), { bigint: true })) === id(st);
    } catch {
      return false;
    }
  };
  for (const abs of paths) {
    let st;
    try {
      st = fs.lstatSync(abs, { bigint: true });
    } catch {
      continue;
    }
    const rels = st.isFile() ? named.get(id(st)) : undefined;
    if (!rels) continue;
    const born = before.get(rels[0]).btime;
    const same = born ? st.birthtimeNs === born : rels.some((rel) => holds(rel, st));
    if (same) for (const rel of rels) out.add(rel);
  }
  return out;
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

/** Whether strace is STRACE_MIN or later, on Linux, and can run `true` with `flags`, the reader's by default. */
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

// ---------- scratch and the result, before a task's command runs ----------

const hasWildcard = (g) => /[*?]/.test(g);
// What lstat says of a path, or undefined where nothing can be there, as under a file.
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

/** The folders P that a task's `P/**` or `P/` globs name, with a literal P. */
export function wholeFolders(globs) {
  return globs.filter((g) => !g.startsWith('!'))
    .map((g) => (g.endsWith('/') ? `${g}**` : g))
    .filter((g) => g.endsWith('/**') && g.length > 3 && !hasWildcard(g.slice(0, -3)))
    .map((g) => g.slice(0, -3));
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
    const glob = task.scratch.find((g) => !g.startsWith('!') && globToRe(g).test(file));
    die(`task "${name}": its "scratch" glob ${JSON.stringify(glob)} matches ${file}, which git tracks. A task's scratch is emptied before it runs, so a scratch glob may match no tracked file`);
  }
}

/**
 * Removes every file the task's "scratch" globs match, links as links, then every folder under
 * a `P/**` folder that this leaves empty. P itself stays, or is made. A file a "!" pattern
 * leaves out stays. Nothing under .git or .stamps is touched, and no link is followed.
 */
export function emptyScratch(root, task) {
  if (!task.scratch.length) return;
  const starts = [...new Set(task.scratch.filter((g) => !g.startsWith('!')).map((g) => {
    const lit = g.slice(0, g.search(/[*?]|$/));
    return lit.includes('/') ? lit.slice(0, lit.lastIndexOf('/')) : '';
  }))].sort();
  const roots = starts.filter((d, i) => !starts.slice(0, i).some((o) => o === '' || d === o || d.startsWith(`${o}/`)));
  const remove = (rel) => {
    const abs = path.join(root, rel);
    const st = lstatOf(abs);
    if (!st) return;
    if (st.isDirectory()) {
      if (abs !== root && !realFolder(abs)) return;
      let names;
      try {
        names = fs.readdirSync(abs);
      } catch {
        return; // a folder that cannot be listed holds nothing this can remove
      }
      for (const name of names) {
        const child = rel ? `${rel}/${name}` : name;
        // A nested repo's git folder is never scratch, whatever a glob such as **/logs/** matches.
        if (!ALWAYS_IGNORED(child) && name !== '.git') remove(child);
      }
    } else if (task.isScratch(rel)) {
      fs.unlinkSync(abs);
    }
  };
  for (const start of roots) remove(start);
  for (const p of wholeFolders(task.scratch)) {
    const abs = path.join(root, p);
    const prune = (dir) => {
      let ents;
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        if (!e.isDirectory() || e.name === '.git') continue;
        const sub = path.join(dir, e.name);
        prune(sub);
        if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
      }
    };
    if (realFolder(abs)) prune(abs);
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
 * makes its "result" file empty whether or not it was there, and makes empty each file its
 * "scratch" or "outputs" names with no wildcard that is not there, so a policy can grant it.
 * Gives `made`, the files it made, and `done()`, which removes each the task left empty, and
 * the folders made for them where they are empty.
 */
function prepare(root, task) {
  emptyScratch(root, task);
  const made = [];
  const folders = [];
  const ready = (rel, empty) => {
    const abs = path.join(root, rel);
    const st = lstatOf(abs);
    if (st) {
      if (empty && st.isFile()) fs.closeSync(fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW));
      return;
    }
    const dirs = makeFolder(root, path.posix.dirname(rel));
    if (dirs === null) return;
    folders.push(...dirs);
    fs.closeSync(fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644));
    // Older than any input, so a make-style build does not take the empty file for a fresh one.
    fs.utimesSync(abs, 0, 0);
    made.push(rel);
  };
  if (task.result) ready(task.result, true);
  for (const g of [...task.scratch, ...task.outputs]) {
    if (!g.startsWith('!') && !g.endsWith('/') && !hasWildcard(g) && !ALWAYS_IGNORED(g)) ready(g, false);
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

const OPEN = new Set(['open', 'openat', 'openat2', 'creat']);
const PROBE = new Set([
  'stat', 'lstat', 'stat64', 'lstat64', 'newfstatat', 'fstatat64', 'statx',
  'access', 'faccessat', 'faccessat2', 'readlink', 'readlinkat',
]);
const FORK = new Set(['clone', 'clone3', 'fork', 'vfork']);
// Calls that give a file a second name, or a new one. For each, where its source and its
// destination sit in the argument list: [dirfd index or -1, path index].
const RENAME = {
  rename: [[-1, 0], [-1, 1]],
  renameat: [[0, 1], [2, 3]],
  renameat2: [[0, 1], [2, 3]],
  link: [[-1, 0], [-1, 1]],
  linkat: [[0, 1], [2, 3]],
  symlink: [[-1, 0], [-1, 1]],
  symlinkat: [[-1, 0], [1, 2]],
};
// Calls that take a name away. For each, [dirfd index or -1, path index].
const UNLINK = { unlink: [-1, 0], unlinkat: [0, 1], rmdir: [-1, 0] };
// Calls that make a folder, or a name that is no link. For each, [dirfd index or -1, path index].
const MKDIR = { mkdir: [-1, 0], mkdirat: [0, 1], mknod: [-1, 0], mknodat: [0, 1] };
const UNFINISHED = '<unfinished ...>';
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** Decodes a string as strace prints it. A byte it will not show as itself is a C escape: é is \303\251. */
export function unescapeStrace(s) {
  if (!s.includes('\\')) return s;
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') {
      const cp = s.codePointAt(i);
      if (cp > 0xffff) i++;
      bytes.push(...Buffer.from(String.fromCodePoint(cp), 'utf8'));
      continue;
    }
    const n = s[++i];
    const oct = s.slice(i).match(/^[0-7]{1,3}/);
    const hex = s.slice(i).match(/^x([0-9a-fA-F]{2})/);
    if (oct) {
      bytes.push(parseInt(oct[0], 8) & 0xff);
      i += oct[0].length - 1;
    } else if (hex) {
      bytes.push(parseInt(hex[1], 16));
      i += 2;
    } else bytes.push(ESCAPES[n] ?? n.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}

// Splits a call's arguments at the commas between them, not those inside a string, an
// array, a struct or a directory strace prints after a file descriptor. The arguments end at
// the first bracket that closes none they opened, and `end` is where it stands.
function splitArgs(args) {
  const out = [];
  let cur = '';
  let depth = 0;
  let i = 0;
  for (; i < args.length; i++) {
    const c = args[i];
    if (c === '"') {
      const str = args.slice(i).match(/^"(?:[^"\\]|\\.)*"/)?.[0] ?? args.slice(i);
      cur += str;
      i += str.length - 1;
      continue;
    }
    // The path strace -y prints after a descriptor is taken whole: a bracket or a comma in a
    // folder's name is not syntax. strace escapes a '>' in the name, so the next one ends it.
    if (c === '<' && /^(?:AT_FDCWD|-?\d+)$/.test(cur.trim())) {
      const end = args.indexOf('>', i);
      const fd = end < 0 ? args.slice(i) : args.slice(i, end + 1);
      cur += fd;
      i += fd.length - 1;
      continue;
    }
    // An angle bracket is no bracket: strace prints "=>" between what a struct held before
    // a call and after it.
    if (c === ')' && depth === 0) break;
    if ('[{('.includes(c)) depth++;
    else if (']})'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur.trim());
  return { args: out, end: i };
}

// A name the task brought in from outside the repo, which the trace did not see made. A hard
// link is a file or a link. A renamed name may be a folder too.
class Outside {
  constructor(hard) {
    this.hard = hard;
  }
}
// A link that the task moved, or hard linked, out of scratch to outside the repo, with the
// scratch path it came from.
class Fled {
  constructor(from, link) {
    this.from = from;
    this.link = link;
  }
}
const OWN = Symbol('no name, in a folder the task made');
const FOREIGN = Symbol('a name not known, in a folder from outside the repo');
// Where a name leads depends on the process that asks.
const SYSTEM = /^\/(?:proc|sys)(?:\/|$)/;
// A name that leads where a process's own state says: to one of its open files, to the folder
// it is in, to its root or to its program.
const MAGIC = /^\/(?:proc\/[^/]+\/(?:task\/[^/]+\/)?(?:fd\/[^/]+|cwd|root|exe)|dev\/(?:fd\/[^/]+|stdin|stdout|stderr))$/;
// Calls that change which file a path names.
const REMOUNT = new Set(['mount', 'umount', 'umount2', 'pivot_root', 'move_mount', 'fsmount', 'mount_setattr']);
// The namespaces a process may join with no change to which file a path names.
const OTHER_NS = /^CLONE_NEW(?:NET|IPC|UTS|PID|USER|CGROUP|TIME)(?:\|CLONE_NEW(?:NET|IPC|UTS|PID|USER|CGROUP|TIME))*$/;
const EXEC = new Set(['execve', 'execveat']);
const OTHER = new Set(['chdir', 'fchdir', 'chroot', 'setns']);
// Calls that give a process another place to start from, or another set of mounts.
const SPLIT = new Set(['unshare', 'open_tree', 'open_by_handle_at']);
// The calls the trace's reader acts on.
const acts = (sys) => OPEN.has(sys) || PROBE.has(sys) || EXEC.has(sys) || REMOUNT.has(sys) || OTHER.has(sys) || SPLIT.has(sys) || Boolean(RENAME[sys] || UNLINK[sys] || MKDIR[sys]);

/**
 * A tree of names from the file system's root, which a rename moves a part of in one step.
 * `at` gives the node for a path, making it where `make` is set. `cut` takes a node out, with
 * all under it, and with it the nodes above that are left with nothing under them and that
 * `bare` says hold nothing. `graft` puts a node in at a path. `pathOf` gives a node's path,
 * or null for one that was cut out.
 */
function nameTree(bare = () => false) {
  const top = { name: '', up: null, kids: new Map() };
  const split = (abs) => abs.split('/').filter(Boolean);
  const at = (abs, make = false) => {
    let n = top;
    for (const p of split(abs)) {
      let k = n.kids.get(p);
      if (!k) {
        if (!make) return null;
        n.kids.set(p, (k = { name: p, up: n, kids: new Map() }));
      }
      n = k;
    }
    return n;
  };
  const cut = (abs) => {
    const n = at(abs);
    if (!n?.up) return null;
    let up = n.up;
    up.kids.delete(n.name);
    n.up = null;
    while (up.up && up.kids.size === 0 && bare(up)) {
      const above = up.up;
      above.kids.delete(up.name);
      up.up = null;
      up = above;
    }
    return n;
  };
  const graft = (n, abs) => {
    if (!n) return;
    const names = split(abs);
    n.name = names.pop();
    n.up = at(`/${names.join('/')}`, true);
    n.up.kids.set(n.name, n);
  };
  const pathOf = (n) => {
    const names = [];
    for (; n.up; n = n.up) names.push(n.name);
    return n === top ? `/${names.reverse().join('/')}` : null;
  };
  return { top, at, cut, graft, pathOf };
}

/**
 * Reads an strace log, made with the STRACE arguments, against `before`, the tree scanTree
 * gave before the task ran. `text` is the log, or anything that gives its lines one by one.
 * Returns repo-relative paths: `reads` (files and links from before the run that the task
 * read), `writes` (names the task made), and `probes` (paths it looked for that were not
 * there), with `outside`, the files outside the repo it read or ran, and a count of opens
 * that left the repo.
 *
 * A traced task may make new names anywhere. It may not remove, rename, replace, write or
 * hard link anything that was there before the run, outside .git, .stamps and what the
 * `scratch` globs and the `result` file match. So until the first call that does, every name
 * from before the run is where it was. That call ends the reading: `refused` says what it
 * did, to which path and by which call, and no later call is read.
 *
 * - The file an open reads is the path strace prints for the descriptor it returns, which
 *   the kernel resolved through every link and from whatever folder. A path in `before` is a
 *   read of that file. Any other is a name the task made, and a read of it is no read.
 * - The links crossed on the way come from walking the call's path over `before`. A link
 *   from before the run that a read, an exec, a chdir, a readlink or an open of a folder
 *   crosses is a read of the link. A link the task made is followed and is no read: the
 *   links it made are kept by name, and move with a rename of the link or of a folder above
 *   it. Nothing is kept for a file.
 * - A call that prints no descriptor, as a failing call, an exec, a chdir and a rename do,
 *   is read by the walk alone. The walk starts from the folder the process is in: the one
 *   strace prints for AT_FDCWD, or the one its chdir and fchdir calls and its parent's left,
 *   under the name the task's renames have given it since. A process that no fork in the
 *   trace made is in no known folder until a call says where it is.
 * - A name neither `before` nor the trace accounts for is one outside the repo, or one the
 *   task brought in from there. `look` says what stands at such a path once the run is over:
 *   { kind: 'l', link }, { kind: 'd' }, { kind: 'f' }, or null for nothing. A call with no
 *   descriptor to say where it led rests on that look, so the name has to be the same thing
 *   at the end: a call that removes it as a file, or puts another name over it, is refused
 *   as `unfollowed`. A folder that rmdir removes was a folder, and a name that is renamed is
 *   looked at where it stands at the end. With no `look`, a call that passes a name renamed
 *   into the repo is refused the same way.
 * - An exec runs a script by the program its first line names, and a program by the loader
 *   it asks for, with no call the trace shows. `runs` gives that path for a file, or null.
 * - Where the walk cannot be trusted, the call is refused as `unfollowed` too: an open whose
 *   walk ends in the repo somewhere other than the descriptor's path, or outside it, by
 *   names a look answered for, while the descriptor's path is in it; a read of, an exec of or a chdir to a repo path that was
 *   not there before the run and that the trace does not show the task making, as a program
 *   that is not traced leaves; a path through one of a process's open files, which only a
 *   descriptor can place; and a call that another call overlaps in the trace, where that one
 *   renames, removes or makes a link or a folder on its path, so that which came first is
 *   not known. A path that ends outside the repo, or under .git, .stamps or scratch, is not
 *   held to the first two.
 * - A mount, a change of root and a move to another mount namespace change which file a path
 *   names, and the trace does not show how. A mount and such a move are refused as
 *   `remounted`. So is a call that passes in a process whose root has changed, other than a
 *   stat, or an open from a folder the process held open.
 * - Under .git and .stamps nothing is read and anything may change. The links there before
 *   the run are kept by name and followed, as the links under scratch are.
 * - Under scratch a name may be changed, so the tree from before the run does not say what
 *   is there. Links are still followed: those under scratch before the run are kept by name
 *   beside the ones the task made. A file there is not known to be the task's own, so a read
 *   of one, or through a link there, is a read of every file the glob held before the run,
 *   and of what any glob held that a name was moved or linked from. A rename or a hard link
 *   from scratch to outside it is refused, since what it carries is not known.
 * - `aliases` are the names the task hard linked into the repo from outside it and then
 *   read, where each ended up. One may be a second name for a file from before the run.
 *   `aliasLost` says one of them was gone by the end.
 */
export function parseTrace(text, root, before, options = {}) {
  const { scratch = [], result, look = () => undefined, runs = () => null } = options;
  const area = options.area ?? scratchOf(scratch, before, result ? [result] : []);
  const toRel = (abs) => {
    if (abs === root) return '';
    if (!abs.startsWith(`${root}/`)) return null;
    return abs.slice(root.length + 1);
  };
  const exempt = (rel) => ALWAYS_IGNORED(rel) || area.has(rel);
  // Whether `rel` names something from before the run that the task may not change.
  const held = (rel) => Boolean(rel) && before.has(rel) && !exempt(rel);

  const reads = new Set();
  const writes = new Set();
  const probes = new Set();
  // The files outside the repo that the task read or ran, by the kernel's path.
  const outside = new Set();
  let external = 0;
  let refused = null;
  const refuse = (why, rel, call) => {
    refused ??= { why, path: rel, call };
  };
  // Whether the task made what is at `rel`: the name, or a folder above it.
  const mine = (rel) => {
    for (let r = rel; r !== '.' && r !== ''; r = path.posix.dirname(r)) if (writes.has(r)) return true;
    return false;
  };

  // The names whose place the tree from before the run does not give, each under the name it
  // has at this point of the run: a tree of path parts from the file system's root.
  // - A string is a link's text: a link the task made, or one that was under scratch, .git or
  //   .stamps, where the task may move it.
  // - A Map in `own` is a folder or a file the task made outside the repo, or under a folder
  //   from outside it. It is no link, and a folder is known for all it holds.
  // - An Outside is a name the task brought in from outside the repo.
  // - A Map in `foreign` is such a name that `look` found to be a folder. What it holds is
  //   looked at too.
  // - Any other Map is only the way to a name under it.
  const made = new Map();
  const own = new WeakSet();
  const foreign = new WeakSet();
  const known = () => {
    const m = new Map();
    own.add(m);
    return m;
  };
  // A file or folder the task moved, or hard linked, out of scratch to outside the repo, with
  // the scratch path it came from. It is the task's own, but not known to hold only what the
  // task wrote, so a read of it is a read of scratch, and it may not come back in elsewhere.
  const fledMaps = new WeakMap();
  const parts = (abs) => abs.split('/').filter(Boolean);
  // The scratch path that what is at `abs`, or a folder above it, left from.
  const fledFrom = (abs) => {
    let node = made;
    for (const p of parts(abs)) {
      if (!(node instanceof Map)) return undefined;
      node = node.get(p);
      if (node instanceof Fled) return node.from;
      if (node instanceof Map && fledMaps.has(node)) return fledMaps.get(node);
      if (node === undefined) return undefined;
    }
    return undefined;
  };
  // What is at `abs`, or OWN or FOREIGN for a name that is not there, by the folder it would be in.
  const seek = (abs) => {
    if (made.size === 0) return undefined;
    let node = made;
    for (const p of parts(abs)) {
      if (!(node instanceof Map)) return undefined;
      const next = node.get(p);
      if (next === undefined) return own.has(node) ? OWN : foreign.has(node) ? FOREIGN : undefined;
      node = next;
    }
    return node;
  };
  const drop = (abs) => {
    const ps = parts(abs);
    let node = made;
    for (const p of ps.slice(0, -1)) {
      node = node.get(p);
      if (!(node instanceof Map)) return;
    }
    node.delete(ps.at(-1));
  };
  // A folder on the way to a name, in a folder the task made, is the task's too.
  const set = (abs, v) => {
    const ps = parts(abs);
    let node = made;
    for (const p of ps.slice(0, -1)) {
      let next = node.get(p);
      if (next instanceof Outside) return;
      if (!(next instanceof Map)) node.set(p, (next = own.has(node) ? known() : new Map()));
      node = next;
    }
    node.set(ps.at(-1), v);
  };
  for (const [rel, was] of before) if (was.kind === 'l' && exempt(rel)) set(`${root}/${rel}`, was.link);
  // Whether the name at `abs` is one that no path leads through to anywhere the trace has
  // to follow: a file or an empty folder the task made, or a repo name nothing is kept for.
  const plain = (abs) => {
    const got = seek(abs);
    if (got === undefined) return toRel(abs) !== null;
    return got === OWN || (got instanceof Map && own.has(got) && got.size === 0);
  };

  // What `look` found at each name asked of it, and the names the reading rests on, as a
  // tree that follows the task's renames. A node's `r` holds the kind the look found, the
  // link's text, and whether a call that passed needed the name there.
  const looked = new Map();
  const marks = nameTree((n) => !n.r);
  let carried = false;
  // A link is rested on wherever it stands in a path. Any other last name is left out for a
  // failing call, which may have named something that was not there, and for an open that is
  // `proven`: the descriptor's path says a name that led to it was no link.
  const rely = (way, ok, proven = false) => {
    for (const [abs, last] of way.looked) {
      const found = looked.get(abs);
      if (last && (!ok || (proven && found?.kind !== 'l'))) continue;
      const n = marks.at(abs, true);
      n.r ??= { kind: found?.kind ?? null, link: found?.link, ok: false };
      if (ok) n.r.ok = true;
    }
  };
  // The outside names that calls still open in the trace rest on, with how many rest on each.
  // Until such a call returns, none of them may be removed, replaced or renamed.
  const resting = new Map();
  const restsOn = (abs, sys) => {
    for (const name of resting.keys()) {
      if (name === abs || name.startsWith(`${abs}/`)) {
        refuse('unfollowed', toRel(abs) || abs, sys);
        return true;
      }
    }
    return false;
  };
  // A name a call makes is known from then on by the trace, whatever a look found there.
  const make = (abs, v, sys) => {
    if (sys && resting.size) restsOn(abs, sys);
    marks.cut(abs);
    if (v !== undefined) set(abs, v);
  };
  // Takes the name at `abs` away, for a call that removes it as a file or a link ('file'), as
  // a folder ('dir'), or puts another name over it ('onto'). A name the reading rests on is
  // then not what the look after the run found. A folder that rmdir removed was a folder, as
  // every look but one that found a link took it to be. A rename onto a name says nothing
  // was there, so it counts only where a call that passed needed the name.
  const take = (abs, sys, how) => {
    if (resting.size) restsOn(abs, sys);
    const n = marks.at(abs);
    if (n && (how === 'dir' ? n.r?.kind === 'l' : how === 'onto' ? n.r?.ok : true)) refuse('unfollowed', toRel(abs) || abs, sys);
    marks.cut(abs);
    drop(abs);
  };
  // Moves what the reading rests on with each rename, to be looked at where it ends up. A
  // link the look found at the old name is not the thing that was renamed away from it.
  const carry = (pairs, sys) => {
    if (resting.size) for (const [src] of pairs) restsOn(src, sys);
    const cut = pairs.map(([src]) => {
      const n = marks.cut(src);
      if (!n) return null;
      if (n.r?.kind === 'l') refuse('unfollowed', toRel(src) || src, sys);
      n.moved = { sys, from: toRel(src) || src };
      carried = true;
      return n;
    });
    pairs.forEach(([, dst], i) => marks.graft(cut[i], dst));
  };
  // At the end, each name that was renamed after the reading came to rest on it has to be
  // what the reading took it for: no link where it took none, and the same link where it
  // followed one. A name only a failing call passed may be gone.
  const settle = (n, at, moved) => {
    moved = n.moved ?? moved;
    if (moved && n.r) {
      const found = looked.has(at) ? looked.get(at) : look(at);
      const same = n.r.kind === 'l' ? found?.kind === 'l' && found.link === n.r.link : found ? found.kind !== 'l' : found === null && !n.r.ok;
      if (!same) refuse('unfollowed', moved.from, moved.sys);
    }
    for (const k of n.kids.values()) settle(k, `${at}/${k.name}`, moved);
  };

  // The folder each process is in, as a place in a tree that follows the task's renames, so
  // a rename of a folder moves every process under it. Processes that share their folder
  // hold the same cell. A cell with no place is in a folder the trace has not shown, and a
  // `jailed` one has a root of its own. `now` is the process whose call is being read, and
  // `first` the one the trace starts with, which starts in the repo.
  const places = nameTree();
  const cwd = new Map();
  let first = null;
  let now = null;
  // A cell also holds the calls of its processes that are moving it and have not returned,
  // and a count of its moves.
  const fresh = (from) => ({ at: from?.at ?? null, jailed: from?.jailed ?? false, moving: new Set(), moves: 0 });
  const cell = (pid) => {
    let c = cwd.get(pid);
    if (!c) cwd.set(pid, (c = fresh({ at: pid === first ? places.at(root, true) : null })));
    return c;
  };
  // Where a process is, for the call `call` of it. While another call of one of its processes
  // is moving it, that is not known.
  let reading = null;
  const here = (pid) => {
    const c = cell(pid);
    for (const m of c.moving) if (m !== reading) return null;
    return c.at && places.pathOf(c.at);
  };
  const place = (pid, node) => {
    const c = cell(pid);
    if (c.at !== node) {
      c.at = node;
      c.moves++;
    }
  };
  const enter = (pid, abs) => place(pid, places.at(abs, true));

  // Scratch paths the task removed or renamed. What `before` says of one, or of a path under
  // one, no longer holds.
  const stale = new Set();
  const unchanged = (rel) => {
    for (let r = rel; r !== '.' && r !== ''; r = path.posix.dirname(r)) if (stale.has(r)) return false;
    return true;
  };
  // The names a call is renaming, removing or making while other calls are printed between
  // its start and its end, where a path through one leads somewhere else after it.
  const flux = new Set();
  // The names that are folders, as far as the trace shows: those under scratch from before the
  // run and those the task made, each where its renames put it. An open with no O_DIRECTORY
  // says nothing of what it opened, and a scratch folder the task removed and made again is
  // not the one `before` gives. Opening a folder reads no file.
  const folders = nameTree((n) => !n.d);
  for (const [rel, was] of before) if (was.kind === 'd' && area.has(rel) && !ALWAYS_IGNORED(rel)) folders.at(`${root}/${rel}`, true).d = true;

  /**
   * Where `p` leads from the folder `from`, as the kernel walks it: a link on the way is
   * followed, and a `..` leaves the folder it reached. The last part is followed only when
   * `last` is set. Returns the path as `abs`, the links from before the run it crossed as
   * `crossed`, the links under scratch it crossed as `scratch`, and the names it looked at
   * as `looked`, each with whether it was the last.
   * - `unsure` says it passed a name no look vouches for, or started in a folder that is not
   *   known, and `astray` that it then went on to where no descriptor's path can vouch for.
   * - `magic` says it ended at a name that leads where a process's own state says: 'exe'
   *   for the program of a process in the trace, true for any other.
   * - `flux` says it met a name in `flux`: 1 on the way, 2 at the end.
   */
  const walk = (from, p, last = true) => {
    const way = { abs: '', crossed: [], scratch: [], looked: [], unsure: false, astray: false, viaFd: false, magic: false, flux: 0 };
    const traced = (who) => who === 'self' || who === 'thread-self' || cwd.has(who);
    // /proc/<pid>/cwd and /proc/<pid>/root are links to the folder a process is in and to the
    // file system's root. `self` and `thread-self` are the process making the call.
    const procLink = (who, name) => {
      if (!traced(who)) return null;
      // The root of a process that changed its root is not the file system's.
      if (name === 'root') return (who === 'self' || who === 'thread-self' ? cell(now) : cwd.get(who))?.jailed ? null : [];
      const at = name === 'cwd' ? here(cwd.has(who) ? who : now) : null;
      return at ? parts(at) : null;
    };
    let cur = [];
    if (!p.startsWith('/')) {
      if (from === null) way.unsure = way.astray = true;
      else cur = parts(from);
    }
    const todo = p.split('/').reverse();
    let hops = 0;
    while (todo.length) {
      const c = todo.pop();
      if (c === '' || c === '.') continue;
      if (c === '..') {
        if (way.unsure) way.astray = true;
        cur.pop();
        continue;
      }
      cur.push(c);
      const end = todo.length === 0;
      if (end && !last) break;
      const jump = cur.length === 3 && cur[0] === 'proc' ? procLink(cur[1], c) : null;
      if (jump) {
        cur = jump;
        continue;
      }
      const abs = `/${cur.join('/')}`;
      if (flux.size && flux.has(abs)) way.flux |= end ? 2 : 1;
      if (MAGIC.test(abs)) {
        if (end) way.magic = cur.length === 3 && cur[0] === 'proc' && c === 'exe' && traced(cur[1]) ? 'exe' : true;
        else {
          // Only a descriptor the call returns can say where such a path led.
          if (!way.unsure) way.viaFd = true;
          way.unsure = way.astray = true;
        }
        continue;
      }
      if (SYSTEM.test(abs)) continue;
      const rel = toRel(abs);
      // Outside scratch, a name from before the run is what it was then.
      const was = rel && !exempt(rel) ? before.get(rel) : undefined;
      let link;
      if (was) {
        if (was.kind !== 'l') continue;
        way.crossed.push(rel);
        link = was.link;
      } else {
        const got = seek(abs);
        if (got instanceof Fled) {
          link = got.link;
          way.scratch.push(got.from);
        } else if (typeof got === 'string') {
          link = got;
          if (rel && area.has(rel)) way.scratch.push(rel);
          else if (rel === null && fledFrom(abs) !== undefined) way.scratch.push(fledFrom(abs));
        } else if (got instanceof Map ? foreign.has(got) || (rel === null && !own.has(got)) : got instanceof Outside || got === FOREIGN || (rel === null && got !== OWN)) {
          // A name neither the tree from before the run nor the trace accounts for.
          if (!looked.has(abs)) looked.set(abs, look(abs));
          const found = looked.get(abs);
          way.looked.push([abs, end]);
          if (found?.kind === 'l') link = found.link;
          else if (found?.kind === 'd' && got instanceof Outside) {
            const folder = new Map();
            foreign.add(folder);
            set(abs, folder);
          } else if (!found && rel !== null && !(found === undefined && got.hard)) way.unsure = true;
        }
      }
      if (typeof link !== 'string' || ++hops > 40) continue;
      cur.pop();
      if (link.startsWith('/')) cur = [];
      todo.push(...link.split('/').reverse());
    }
    way.abs = `/${cur.join('/')}`;
    return way;
  };
  // The way to a file a descriptor names: the kernel's own path, with no link on it.
  const direct = (abs) => ({ abs, crossed: [], scratch: [], looked: [], unsure: false, astray: false, magic: false, flux: 0 });
  const sig = (way) => JSON.stringify([way.abs, way.crossed, way.scratch, way.unsure, way.astray, way.magic]);

  // A read under scratch reads every file each glob that takes `rel` held before the run.
  // Which of the files there now are from before it is not known. A glob that a name was
  // moved or linked into from another holds what that one held too.
  const readArea = (a) => {
    if (a.read) return;
    a.read = true;
    for (const [f, was] of before) if (was.kind !== 'd' && !ALWAYS_IGNORED(f) && a.holds(f)) reads.add(f);
    for (const other of a.also ?? []) readArea(other);
  };
  const scratchRead = (rel) => area.areas(rel).forEach(readArea);
  const joins = (src, dst) => {
    if (!src || !dst || !area.has(src) || !area.has(dst)) return;
    for (const a of area.areas(dst)) {
      for (const other of area.areas(src)) {
        if (other === a) continue;
        (a.also ??= new Set()).add(other);
        if (a.read) readArea(other);
      }
    }
  };
  // A read through `way`: the links from before the run on it, and the scratch whose links
  // it crossed.
  const readWay = (way) => {
    for (const l of way.crossed) reads.add(l);
    for (const l of way.scratch) scratchRead(l);
  };
  // A read of the file at `rel`, a repo path the kernel or the walk gave.
  const readFile = (rel) => {
    if (rel === '' || ALWAYS_IGNORED(rel)) return;
    if (area.has(rel)) scratchRead(rel);
    else if (before.has(rel) && before.get(rel).kind !== 'd') reads.add(rel);
  };
  // The names hard linked in from outside the repo that the task read.
  const used = new Set();
  const alias = (abs) => {
    const got = seek(abs);
    if (got instanceof Outside && got.hard) used.add(got);
  };

  /**
   * Reads one call. A call that other lines came between is read twice: with `mode` 'start'
   * where it starts and 'end' where it returns. A call that changes names is taken to act
   * where it starts, so that a name it makes is there for whatever uses it next, and any
   * other where it returns. Either way its paths are walked at both ends, and a walk that
   * leads somewhere else at the end is refused: a call in between changed the way.
   */
  const step = (c, mode) => {
    const { pid, sys, ok, errno, args, fd, from } = c;
    now = pid;
    reading = c;
    if (from && mode !== 'end') cwd.set(pid, cell(from));
    if (!sys) {
      if (!c.child) return;
      // A child made with no trace on it does what the trace does not show.
      if (c.untraced) return refuse('unfollowed', '.', c.fork);
      const parent = cell(pid);
      const kid = cwd.get(c.child);
      if (mode === 'end') {
        // A child that copied its parent's folder while a call moved the parent is in a folder
        // the trace does not show, unless it has since gone somewhere itself.
        if (!c.shares && kid && kid.moves === 0 && (c.wasMoving || parent.moving.size || parent.moves !== c.base)) kid.at = null;
        return;
      }
      // Threads, and any other child made with CLONE_FS, share the folder they are in.
      cwd.set(c.child, c.shares ? parent : fresh(parent.moving.size ? { jailed: parent.jailed } : parent));
      Object.assign(c, { base: parent.moves, wasMoving: parent.moving.size > 0 });
      return;
    }
    const me = cell(pid);
    // A call that moves a process is read where it returns. Until then, where the processes
    // that share its folder are is not known.
    if ((sys === 'chdir' || sys === 'fchdir' || sys === 'chroot') && ok) {
      if (mode === 'start') {
        me.moving.add(c);
        c.moving = me;
      } else c.moving?.moving.delete(c);
    }
    if (SPLIT.has(sys)) {
      if (mode === 'start' || !ok) return;
      if (sys === 'unshare') {
        // A thread that takes a folder of its own, or mounts of its own, leaves the others.
        if (/\bCLONE_(?:FS|NEWNS)\b/.test(args[0] ?? '')) cwd.set(pid, fresh(me));
      } else if (sys === 'open_tree') {
        // A copy of a tree, taken out of its place, has no path the trace can follow.
        if (/\bOPEN_TREE_CLONE\b/.test(args[2] ?? '')) refuse('remounted', '.', sys);
      } else {
        // A file opened by its handle has only the descriptor's path to say which it is.
        const at = fd?.startsWith('/') ? toRel(fd.replace(/ \(deleted\)$/, '')) : undefined;
        if (at === undefined) refuse('unfollowed', '.', sys);
        else if (/\bO_(?:WRONLY|TRUNC)\b/.test(args[2] ?? '')) {
          if (held(at)) refuse('wrote', at, sys);
        } else if (at !== null) readFile(at);
        else outside.add(fd.replace(/ \(deleted\)$/, ''));
      }
      return;
    }
    if (me.jailed) {
      // In a root of its own a process finds only what that root holds. A call of its that
      // passes names a file the trace cannot place. A stat that passes reads nothing, and an
      // open from a folder it held open is placed by the descriptor the open returns.
      const held = OPEN.has(sys) && /^\d+</.test(args[0] ?? '') && /^"[^/]/.test(args[1] ?? '') && Boolean(fd?.startsWith('/'));
      if (!held) {
        if (mode !== 'start' && ok && !OTHER.has(sys) && !(PROBE.has(sys) && !sys.startsWith('readlink'))) refuse('remounted', '.', 'chroot');
        return;
      }
    } else if (REMOUNT.has(sys) || (OTHER.has(sys) && sys !== 'chdir')) {
      if (mode === 'start' || !ok) return;
      if (sys === 'chroot') Object.assign(me, { jailed: true, at: null });
      else if (sys === 'fchdir') {
        // A folder strace gives no path for is one the trace does not show.
        const d = args[0]?.match(/^\d+<(.*)>(?:\(deleted\))?$/);
        if (d) enter(pid, unescapeStrace(d[1]));
        else place(pid, null);
      } else if (!(sys === 'setns' && OTHER_NS.test(args[1] ?? ''))) refuse('remounted', '.', sys);
      return;
    }
    const isExec = EXEC.has(sys);
    const isReadlink = sys === 'readlink' || sys === 'readlinkat';
    const isStat = PROBE.has(sys) && !isReadlink;
    const str = (i) => {
      const q = args[i]?.match(/^"((?:[^"\\]|\\.)*)"$/);
      return q ? unescapeStrace(q[1]) : null;
    };
    // The path strace prints for the descriptor at `i`.
    const fdPath = (i) => {
      const d = args[i]?.match(/^\d+<(.*)>(?:\(deleted\))?$/);
      return d ? unescapeStrace(d[1]) : null;
    };
    // A directory descriptor is AT_FDCWD</cwd> or fd</dir> under strace -y, with "(deleted)"
    // after it where the folder's name is gone. What it prints for AT_FDCWD is where the
    // process is, as the kernel has it, whatever was read before. There the kernel puts
    // " (deleted)" in the name itself. strace prints it where the call starts, so at the end
    // of a call that other lines came between the folder is where the renames since left it.
    const dirOf = (i) => {
      const d = i < 0 ? null : args[i]?.match(/^(AT_FDCWD|\d+)<(.*)>(?:\(deleted\))?$/);
      // A descriptor strace prints no path for, as for a process it cannot read, is a folder
      // the trace does not show.
      if (!d) return /^\d+$/.test(args[i] ?? '') ? null : here(pid);
      let dir = unescapeStrace(d[2]);
      if (d[1] !== 'AT_FDCWD') return dir;
      if (mode === 'end') return here(pid) ?? dir;
      // A folder whose own name ends so, where the process is, keeps it.
      if (dir.endsWith(' (deleted)') && here(pid) !== dir && !before.has(toRel(dir) ?? '')) dir = dir.slice(0, -' (deleted)'.length);
      enter(pid, dir);
      return dir;
    };
    // A walk of one of the call's paths. At the end of a call that other lines came between,
    // it has to lead where it led at the start.
    const led = mode === 'end' ? (c.led ?? []) : null;
    const leads = mode === 'start' ? (c.led = []) : null;
    let nth = 0;
    const go = (dir, p, last) => {
      const way = walk(dir, p, last);
      leads?.push(sig(way));
      if (led && nth < led.length && led[nth] !== sig(way) && !(ok && isStat)) refuse('unfollowed', toRel(way.abs) || way.abs, sys);
      nth++;
      return way;
    };
    const unflux = () => {
      for (const name of c.flux ?? []) flux.delete(name);
    };
    // A call that prints no descriptor went where the walk says, unless the walk passed a
    // name that may be a link no look vouches for, or ended where only a descriptor can say.
    const blind = (way, rel) => {
      const bad = way.unsure || way.magic === true;
      if (bad) refuse('unfollowed', rel ?? way.abs, sys);
      return bad;
    };
    // A call that changes the name at the end of `way`. It cannot be read where the way to
    // the name is not known, or where a call that is still running is changing it.
    const cannot = (way) => {
      const bad = way.unsure || way.flux > 0 || flux.has(way.abs);
      if (bad) refuse('unfollowed', toRel(way.abs) || way.abs, sys);
      return bad;
    };
    // The names this call changes that are held in `flux` until it returns. A new file or
    // folder leads a path nowhere it did not lead before, so a call that makes one holds none.
    const hold = (names) => {
      if (mode !== 'start') return;
      c.flux = names.filter((name) => !plain(name));
      for (const name of c.flux) flux.add(name);
    };

    if (RENAME[sys]) {
      if (!ok) return;
      const [[fromDir, fromPath], [toDir, toPath]] = RENAME[sys];
      const source = str(fromPath);
      const to = str(toPath);
      // A path strace could not read, as for a process it cannot read, is not known.
      if (source === null || to === null) return refuse('unfollowed', '.', sys);
      if (!to) return;
      const isSymlink = sys.startsWith('symlink');
      const isLink = sys.startsWith('link');
      // Each call acts on the name itself, not on a link it names. A hard link with no path
      // names the file its descriptor is open on.
      const toWay = go(dirOf(toDir), to, false);
      let fromWay = null;
      if (!isSymlink) {
        if (source !== '') fromWay = go(dirOf(fromDir), source, sys === 'linkat' && /\bAT_SYMLINK_FOLLOW\b/.test(args[4] ?? ''));
        else if (isLink && fdPath(fromDir)) fromWay = direct(fdPath(fromDir));
        else return refuse('unfollowed', '.', sys);
      }
      const dst = toWay.abs;
      const dstRel = toRel(dst);
      const src = fromWay?.abs;
      const srcRel = fromWay && toRel(src);
      // RENAME_EXCHANGE swaps the two names, so it moves what is at each.
      const swap = sys === 'renameat2' && /\bRENAME_EXCHANGE\b/.test(args[4] ?? '');
      if (mode === 'end') {
        unflux();
        // A process that went into the folder while it was being renamed is not known to be
        // in it under the old name or the new.
        if (!isLink && !isSymlink && !swap && places.at(src)) refuse('unfollowed', srcRel || src, sys);
        return;
      }
      rely(toWay, true);
      if (cannot(toWay)) return;
      if (isSymlink) {
        hold([dst]);
        drop(dst);
        make(dst, source, sys);
        if (dstRel) writes.add(dstRel);
        return;
      }
      rely(fromWay, true);
      if (cannot(fromWay)) return;
      // A rename of a name onto itself does nothing.
      if (src === dst) return;
      // Out of scratch, to a place in the repo where a read counts or where the name could come
      // out again unseen, as it could from under .git. A name may leave for outside the repo,
      // and is then held to the same.
      const fled = srcRel === null ? fledFrom(src) : srcRel && area.has(srcRel) && !ALWAYS_IGNORED(srcRel) ? srcRel : undefined;
      const leaves = (a, b) => Boolean(a) && area.has(a) && !ALWAYS_IGNORED(a) && b !== null && !area.has(b);
      const back = fled !== undefined && srcRel === null && dstRel !== null && !area.has(dstRel);
      // What leaves scratch for outside the repo carries where it came from.
      const mark = (v, from) => {
        if (from === undefined) return v;
        if (typeof v === 'string') return new Fled(from, v);
        if (v instanceof Fled) return new Fled(from, v.link);
        const m = v instanceof Map ? v : known();
        if (!fledMaps.has(m)) fledMaps.set(m, from);
        return m;
      };
      // What moves with the name at `abs`: the links kept at it and under it. A name the
      // trace accounts for stays known, in the repo or out of it. Any other is from outside.
      const brought = (abs, rel, toRepo, hard) => {
        const got = seek(abs);
        if (got === FOREIGN || (rel === null && (got === undefined || (got instanceof Map && !own.has(got))))) return new Outside(hard);
        if (got instanceof Map && !foreign.has(got)) own.add(got);
        return got === OWN || got === undefined ? (toRepo ? undefined : known()) : got;
      };
      if (isLink) {
        if (held(srcRel)) refuse('hard linked', srcRel, sys);
        else if (leaves(srcRel, dstRel)) refuse('moved out', srcRel, sys);
        else if (back) refuse('moved out', fled, sys);
        else {
          hold([dst]);
          const v = brought(src, srcRel, dstRel !== null, true);
          if (dstRel === null && fled !== undefined) make(dst, mark(v instanceof Map ? undefined : v, fled), sys);
          else make(dst, v instanceof Map ? undefined : v, sys);
          if (dstRel) writes.add(dstRel);
          joins(srcRel, dstRel);
        }
        return;
      }
      // The repo's own folder, or one above it.
      const holdsRepo = (abs) => abs === root || root.startsWith(`${abs}/`);
      if (holdsRepo(src) || holdsRepo(dst)) refuse('renamed', '.', sys);
      else if (held(srcRel)) refuse('renamed', srcRel, sys);
      else if (held(dstRel)) refuse(swap ? 'renamed' : 'replaced', dstRel, sys);
      else if (leaves(srcRel, dstRel)) refuse('moved out', srcRel, sys);
      else if (swap && leaves(dstRel, srcRel)) refuse('moved out', dstRel, sys);
      else if (back) refuse('moved out', fled, sys);
      else if (swap && dstRel === null && srcRel !== null && !area.has(srcRel) && fledFrom(dst) !== undefined) refuse('moved out', fledFrom(dst), sys);
      else {
        hold([src, dst]);
        let a = brought(src, srcRel, dstRel !== null, false);
        let b = swap ? brought(dst, dstRel, srcRel !== null, false) : undefined;
        if (dstRel === null && srcRel !== null) a = mark(a, fled);
        if (swap && srcRel === null && dstRel !== null && area.has(dstRel) && !ALWAYS_IGNORED(dstRel)) b = mark(b, dstRel);
        if (!swap) take(dst, sys, 'onto');
        carry(swap ? [[src, dst], [dst, src]] : [[src, dst]], sys);
        drop(src);
        drop(dst);
        if (a !== undefined) set(dst, a);
        if (b !== undefined) set(src, b);
        // The processes in a folder go with it. One in a folder that the rename put another
        // over is in a folder with no name.
        const there = places.cut(src);
        const other = places.cut(dst);
        places.graft(there, dst);
        if (swap) places.graft(other, src);
        const dir = folders.cut(src);
        const otherDir = folders.cut(dst);
        folders.graft(dir, dst);
        if (swap) folders.graft(otherDir, src);
        for (const r of [srcRel, dstRel]) if (r && area.has(r)) stale.add(r);
        if (dstRel) writes.add(dstRel);
        if (swap && srcRel) writes.add(srcRel);
        joins(srcRel, dstRel);
        if (swap) joins(dstRel, srcRel);
      }
      return;
    }

    if (UNLINK[sys] || MKDIR[sys]) {
      if (!ok) return;
      const [dir, at] = UNLINK[sys] ?? MKDIR[sys];
      const name = str(at);
      if (name === null) return refuse('unfollowed', '.', sys);
      if (!name) return;
      // Each acts on the name itself, not on what a link there points at.
      const way = go(dirOf(dir), name, false);
      if (mode === 'end') return unflux();
      rely(way, true);
      if (cannot(way)) return;
      const rel = toRel(way.abs);
      if (MKDIR[sys]) {
        if (rel) writes.add(rel);
        const got = seek(way.abs);
        make(way.abs, got === FOREIGN || (got === undefined && rel === null) ? known() : undefined, sys);
        if (sys.startsWith('mkdir')) folders.at(way.abs, true).d = true;
      } else if (held(rel)) refuse('removed', rel, sys);
      else {
        hold([way.abs]);
        take(way.abs, sys, sys === 'rmdir' || /\bAT_REMOVEDIR\b/.test(args[2] ?? '') ? 'dir' : 'file');
        folders.cut(way.abs);
        if (rel && area.has(rel)) stale.add(rel);
      }
      return;
    }

    // An *at call starts with a directory descriptor, and the path follows it.
    const isAt = /^(?:AT_FDCWD|-?\d+)(?:<.*>)?(?:\(deleted\))?$/.test(args[0]);
    const p = str(isAt ? 1 : 0);
    // An open's flags are their own argument, after the path. Text in the path is not a flag.
    const flags = !OPEN.has(sys) ? '' : sys === 'creat' ? 'O_WRONLY|O_CREAT|O_TRUNC' : (args[isAt ? 2 : 1] ?? '');
    const has = (f) => new RegExp(`\\bO_${f}\\b`).test(flags);
    // readlink reads the link it names, and so does an open with O_NOFOLLOW. Every other
    // call here goes through it. An exec with no path runs the file its descriptor is open on.
    const follow = !isReadlink && !has('NOFOLLOW');
    let way;
    if (p) way = go(dirOf(isAt ? 0 : -1), p, follow);
    else if (p === '' && isExec && isAt && fdPath(0)) way = direct(fdPath(0));
    else {
      // A call that passed by a path strace could not read, or a file it could not name.
      if (ok && !isStat && (p === null || isExec)) refuse('unfollowed', '.', sys);
      return;
    }
    // A call that prints no descriptor rests on the outside names it passed until it returns.
    // One that failed did not reach the last.
    if (mode === 'start' && (ok ? !isStat && !OPEN.has(sys) : errno === 'ENOENT')) {
      c.rest = way.looked.filter(([, last]) => ok || !last).map(([name]) => name);
      for (const name of c.rest) resting.set(name, (resting.get(name) ?? 0) + 1);
    } else if (mode === 'end') {
      for (const name of c.rest ?? []) {
        const n = resting.get(name) - 1;
        if (n) resting.set(name, n);
        else resting.delete(name);
      }
    }
    // An open that may make a name acts where it starts, as the other calls that make one do.
    if (mode === (has('CREAT') ? 'end' : 'start')) return;
    let rel = toRel(way.abs);
    // A repo path a call found something at. Where nothing was there before the run and the
    // trace shows the task making nothing there, a call the trace did not show put it there,
    // as the work of a process that is not traced does. Under scratch any name may stand.
    const lost = (at = rel) => {
      if (at === null || at === '' || exempt(at) || before.has(at) || mine(at)) return false;
      refuse('unfollowed', at, sys);
      return true;
    };
    // A path that was not there. Where the walk cannot say which path that is, it is not known.
    const probe = () => {
      if (errno !== 'ENOENT') return;
      rely(way, false);
      if (way.astray) refuse('unfollowed', way.abs, sys);
      else if (rel && !exempt(rel) && !before.has(rel)) probes.add(rel);
    };
    if (!ok) {
      // An open that would have made the name looked for nothing.
      if (!(OPEN.has(sys) && (has('TMPFILE') || ['WRONLY', 'RDWR', 'CREAT', 'TRUNC', 'APPEND'].some(has)))) probe();
      return;
    }
    // A stat that passes reads nothing.
    if (isStat) return;
    // A name on the way that a call still running is changing leads one way before that call
    // and another after it. At the end of a path it is the same, but for an open, whose
    // descriptor says where it led.
    const opened = OPEN.has(sys) && Boolean(fd?.startsWith('/'));
    if (way.flux & 1 || (way.flux & 2 && !opened)) return refuse('unfollowed', rel || way.abs, sys);

    if (sys === 'chdir') {
      rely(way, true);
      if (blind(way, rel) || lost()) return;
      enter(pid, way.abs);
      readWay(way);
    } else if (isReadlink) {
      rely(way, true);
      if (blind(way, rel) || lost()) return;
      readWay(way);
      if (held(rel) && before.get(rel).kind === 'l') reads.add(rel);
      else if (rel && area.has(rel)) scratchRead(rel);
      else if (rel === null && fledFrom(way.abs) !== undefined) scratchRead(fledFrom(way.abs));
    } else if (isExec) {
      // The program a process in the trace is running was read when it was run.
      if (way.magic === 'exe') return;
      rely(way, true);
      // The file the call names, then the program the kernel runs it with, and that one's.
      for (let at = way, depth = 0; at && depth < 6; depth++) {
        const file = toRel(at.abs);
        if (blind(at, file) || lost(file)) break;
        readWay(at);
        if (file !== null) readFile(file);
        else {
          if (depth === 0) external++;
          outside.add(at.abs);
          if (fledFrom(at.abs) !== undefined) scratchRead(fledFrom(at.abs));
        }
        alias(at.abs);
        const loader = SYSTEM.test(at.abs) ? null : runs(at.abs);
        at = loader ? walk(here(pid), loader) : null;
        if (at) rely(at, true);
      }
    } else {
      // O_TMPFILE names a folder and makes an unnamed file in it: a write that reads nothing.
      if (has('TMPFILE')) return;
      // The file is the one the kernel reached. Where strace prints no path for it, the walk's.
      // The kernel adds " (deleted)" to the path where the name was gone when strace looked.
      const reached = !opened || fd === `${way.abs} (deleted)` ? way.abs : fd;
      // A last name that the look after the run found to be a link, where the descriptor says
      // the call opened the name itself: the link took the name's place after the call.
      if (reached !== way.abs && way.looked.at(-1)?.[1]) {
        const flat = walk(dirOf(isAt ? 0 : -1), p, false);
        if (flat.abs === reached) {
          way = flat;
          rel = toRel(way.abs);
        }
      }
      const at = toRel(reached);
      const off = reached !== way.abs;
      // A walk that ends in the repo ends where the kernel did, and one that ends outside it
      // did not lead into it. Where either fails, a link the trace did not show was on the
      // way. What the task did under .git is not known, so a path that ends there is not
      // held to this, and neither is one that ends at a name only a descriptor can place.
      const inRepo = (r) => r !== null && !ALWAYS_IGNORED(r);
      // With no look to say what stands outside the repo, a walk that ends there says nothing.
      const seen = !SYSTEM.test(way.abs) && !way.magic && !way.viaFd && way.looked.every(([name]) => looked.get(name) !== undefined);
      // A path through one of a process's open files is placed by the descriptor alone.
      const astray = way.astray && !(way.viaFd && opened);
      if (astray || (off && (inRepo(rel) || (inRepo(at) && seen)))) return refuse('unfollowed', (at ?? rel) || '.', sys);
      // A walk that ends at the descriptor's path, with no link the look found on it, is
      // proven by the descriptor, and rests on no look.
      if (off || way.looked.some(([name]) => looked.get(name)?.kind === 'l')) rely(way, true, true);
      const inScratch = Boolean(at) && area.has(at);
      const was = at && (!inScratch || unchanged(at)) ? before.get(at) : undefined;
      const folder = has('DIRECTORY') || was?.kind === 'd' || Boolean(folders.at(reached)?.d);
      const readIntent = !has('WRONLY') && !has('TRUNC') && !(has('CREAT') && has('EXCL'));
      const writeIntent = ['WRONLY', 'RDWR', 'CREAT', 'TRUNC', 'APPEND'].some(has);
      // An open that finds a name, outside scratch, that nothing the trace shows put there.
      if (!has('CREAT') && (folder || readIntent) && lost(at)) return;
      // A link crossed on the way to a folder, or to a file read, is read. One crossed only to
      // write a file is not: where the output went is the task's own business.
      if (folder || readIntent) readWay(way);
      if (has('CREAT')) {
        // What the kernel reached is a file and no link. With O_EXCL the name the call gave is
        // the one it made, whatever the way there. Outside the repo, and under a folder from
        // outside it, that is kept, should the name move later.
        const mint = (name) => {
          const got = seek(name);
          return got === FOREIGN || (got === undefined && toRel(name) === null) ? known() : undefined;
        };
        if (has('EXCL')) make(way.abs, mint(way.abs), sys);
        const file = reached !== way.abs || !has('EXCL') ? mint(reached) : undefined;
        if (file) set(reached, file);
      }
      if (at === null) {
        external++;
        if (readIntent && !folder) outside.add(reached);
        // A file the task moved out of scratch is read as scratch.
        if ((folder || readIntent) && fledFrom(reached) !== undefined) scratchRead(fledFrom(reached));
      }
      if (folder || !at || ALWAYS_IGNORED(at)) return;
      if (readIntent) alias(reached);
      if (inScratch) {
        if (readIntent) scratchRead(at);
        if (writeIntent) writes.add(at);
      } else if (was) {
        // A read-write open is a read. If the task then writes, the file's times show it after.
        if (has('WRONLY') || has('TRUNC')) refuse('wrote', at, sys);
        else reads.add(at);
      } else if (writeIntent) writes.add(at);
    }
  };

  // The calls to read, in the order they start. A call that strace prints in two parts holds
  // its place from the first, and is `open` until the second fills it in. A fork is read
  // where it starts: strace can print a child's first calls before the fork returns.
  const queue = [];
  let head = 0;
  const pending = new Map();
  const drain = (all) => {
    for (; head < queue.length && !refused && (all || !queue[head].open); head++) {
      const item = queue[head];
      if (item.end) step(item.end, 'end');
      else step(item, item.spans ? 'start' : undefined);
    }
    if (head === queue.length) queue.length = head = 0;
  };
  const feed = (raw) => {
    const m = raw.match(/^(\d+)\s+(.*)$/);
    if (!m) return;
    const pid = m[1];
    first ??= pid;
    let rest = m[2];
    const wait = (who, text, slot, from) => {
      const stuck = pending.get(who)?.slot;
      if (stuck) stuck.open = false;
      pending.set(who, { text, slot, from });
    };
    // An exec by a thread that is not the first ends under the first thread's id. strace
    // says so where the call starts, or on a line of its own where another line came first.
    const changed = rest.match(/^(.*) <pid changed to (\d+) \.\.\.>$/);
    if (changed) {
      const slot = { pid: changed[2], open: true };
      queue.push(slot);
      return wait(changed[2], changed[1], slot, pid);
    }
    const superseded = rest.match(/^\+\+\+ superseded by execve in pid (\d+) \+\+\+$/);
    if (superseded) {
      const begun = pending.get(superseded[1]);
      if (!begun) return;
      pending.delete(superseded[1]);
      return wait(pid, begun.text, begun.slot, superseded[1]);
    }
    // A process that ends leaves the call it was in with no return.
    if (rest.startsWith('+++ ')) {
      const stuck = pending.get(pid)?.slot;
      if (stuck) stuck.open = false;
      return void pending.delete(pid);
    }
    if (rest.endsWith(UNFINISHED)) {
      const sys = rest.match(/^\w+/)?.[0];
      let slot = null;
      if (FORK.has(sys) || acts(sys)) queue.push((slot = { pid, open: true }));
      return wait(pid, rest.slice(0, -UNFINISHED.length), slot);
    }
    let begun;
    const resumed = rest.match(/^<\.\.\. \w+ resumed>(.*)$/);
    if (resumed) {
      begun = pending.get(pid);
      pending.delete(pid);
      rest = (begun?.text ?? '') + resumed[1];
    }
    let slot = begun?.slot ?? null;
    if (slot) slot.open = false;
    else if (pending.has(pid)) {
      // A process that makes a new call is out of the one it was in, which will not return.
      const stuck = pending.get(pid).slot;
      if (stuck) stuck.open = false;
      pending.delete(pid);
    }
    // The arguments end where their brackets do, not at the last ") = " on the line: a path
    // may hold that, and so may the one strace prints for the descriptor a call returns.
    const name = rest.match(/^(\w+)\(/);
    if (!name) return;
    const sys = name[1];
    const { args, end } = splitArgs(rest.slice(name[0].length));
    const argText = rest.slice(name[0].length, name[0].length + end);
    const tail = rest.slice(name[0].length + end).match(/^\)\s+= (-?\d+|\?)(?:<([^>]*)>)?(?: (\w+))?/);
    if (!tail) return;
    const [, ret, fd, errno] = tail;
    const ok = ret !== '?' && Number(ret) >= 0;
    if (FORK.has(sys)) {
      if (!slot) queue.push((slot = { pid }));
      // In a pid namespace the call returns the child's id there, and strace adds its own.
      const child = tail.input.match(/^\)\s+= \d+ \/\* (\d+) in strace's PID NS \*\//)?.[1] ?? ret;
      if (ok && Number(ret) > 0) Object.assign(slot, { child, fork: sys, shares: /\bCLONE_FS\b/.test(argText), untraced: /\bCLONE_UNTRACED\b/.test(argText) });
      // A fork that other lines came between is read at both ends, as any other call is.
      if (queue.at(-1) !== slot) {
        slot.spans = true;
        queue.push({ end: slot });
      }
      return;
    }
    if (!acts(sys)) return;
    const read = { pid, sys, ok, errno, args, fd: fd === undefined ? null : unescapeStrace(fd), from: begun?.from };
    if (!slot) return queue.push(read);
    // With nothing between its two parts, the call is one line.
    const spans = queue.at(-1) !== slot;
    Object.assign(slot, read, { spans });
    if (spans) queue.push({ end: slot });
  };
  for (const raw of typeof text === 'string' ? text.split('\n') : text) {
    feed(raw);
    drain(false);
    if (refused) break;
  }
  drain(true);
  if (carried && !refused) settle(marks.top, '', null);
  for (const w of writes) probes.delete(w);
  // Where each name in `used` ended up in the repo.
  const aliases = [];
  const found = new Set();
  const sweep = (node, rel) => {
    for (const [name, v] of node) {
      const at = rel ? `${rel}/${name}` : name;
      if (used.has(v)) {
        aliases.push(at);
        found.add(v);
      } else if (v instanceof Map) sweep(v, at);
    }
  };
  const top = used.size ? seek(root) : null;
  if (top instanceof Map) sweep(top, '');
  return { reads, writes, probes, outside, external, refused, aliases: aliases.sort(), aliasLost: found.size < used.size };
}

/**
 * Compares what a traced run read and made with what the task declares. `files` is the
 * snapshot's file map. A probe that an input or covered glob would match is no hole, because
 * creating that file changes the hash or is pinned already.
 *
 * `made` lists the files git sees once the run has ended that were not there before it. Each
 * is one the repo would commit, so the task names it: in "outputs", in "scratch", or as its
 * "result". An input it made has changed the hash already, and the run ends UNSTABLE first.
 */
export function checkCoverage(task, files, trace, { made = [] } = {}) {
  const { isInput, isCovered, isOutput, isScratch, result } = task;
  const isResult = (f) => result !== null && (f === result || f.startsWith(`${result}/`));
  return {
    undeclared: [...trace.reads].filter((f) => !Object.hasOwn(files, f) && !isCovered(f)).sort(),
    probes: [...trace.probes].filter((f) => !isInput(f) && !isCovered(f)).sort(),
    unused: Object.keys(files).filter((f) => !trace.reads.has(f)),
    unlisted: made.filter((f) => !isOutput(f) && !isScratch(f) && !isResult(f)).sort(),
  };
}

/** An undeclared read or a new file no glob names always blocks the stamp. A probe blocks it only under --strict. */
export const blocksStamp = (coverage, { strict }) =>
  coverage.undeclared.length > 0 || coverage.unlisted.length > 0 || (strict && coverage.probes.length > 0);

// ---------- what run does, and what check and list say ----------
//
// `st` is a task's state: `state` (fresh, stale, missing, unreadable or altered), `stamp`
// (its `runner`, `enforced` and `untraceable`, or null) and `vouched`, true where each file its
// outputs match is one its stamp or git holds. `vouched` is read only for a missing or stale
// stamp of a task whose "local" is defer, where no runner is named. `ctx.runner` is the runner
// named in STAMP_RUNNER, or 'local'. Neither function reads a file, the process or the env.

/** Where no runner is named, a deferred task's missing or stale stamp is left to a named runner while its outputs are vouched for. */
const leftToRunner = (task, st, runner) =>
  runner === 'local' && task.local === 'defer' && (st.state === 'missing' || st.state === 'stale') && st.vouched;

/**
 * What `run` does with a task: `{ skip: code }`, where code is DEFERRED, fresh or trust, or
 * `{ run: { enforce, confirm } }`. `ctx.named` is true where the command named the task, and
 * `ctx.canEnforce` where this run enforces the globs of a task not marked untraceable. A run
 * that confirms writes no stamp where an output differs from the one the other runner stamped.
 */
export function plan(task, st, { runner, named, force, canEnforce }) {
  const enforce = canEnforce && !task.untraceable;
  const deferred = runner === 'local' && task.local === 'defer' && !named;
  if (deferred && leftToRunner(task, st, runner)) return { skip: 'DEFERRED' };
  if (st.state !== 'fresh') return { run: { enforce, confirm: false } };
  // A fresh stamp is rerun where this environment can vouch for more than the one that wrote
  // it: it can enforce and the stamp is unenforced, or it is a named runner, another runner
  // wrote the stamp, and the task's "ci" is not trust.
  const foreign = runner !== 'local' && st.stamp.runner !== runner;
  const upgrade = (enforce && !st.stamp.enforced) || (foreign && task.ci !== 'trust');
  // With no task named, a deferred task is not rerun for enforcement or for --force either:
  // the named runner reruns an unenforced stamp, and this machine may not be able to run it.
  if (deferred && (upgrade || force)) return { skip: 'DEFERRED' };
  if (!upgrade && !force) return { skip: foreign ? 'trust' : 'fresh' };
  return { run: { enforce, confirm: foreign && task.ci !== 'rebuild' } };
}

/**
 * What `check` and `list` say about a task: `{ code, ok }`. The code is fresh, DEFERRED,
 * UNENFORCED, UNTRUSTED, UNREADABLE, ALTERED, MISSING, STALE, or UNVOUCHED for a missing or
 * stale stamp a deferred task cannot leave, as an output is not one its stamp or git holds.
 * `ctx.requireRunner` is the runner --require-runner wants to have written a fresh stamp, or
 * null. A task whose "ci" is trust is exempt: its author's stamp is meant to stay.
 */
export function verdict(task, st, { runner, requireEnforced, requireRunner }) {
  const local = runner === 'local' && task.local === 'defer';
  if (st.state === 'fresh') {
    // A task whose config says it cannot be traced runs unenforced and passes. The key is in
    // the hash, so taking it out makes the stamp stale, and the stamp must say it was written so.
    const untraceable = task.untraceable && st.stamp.untraceable === true;
    const unenforced = requireEnforced && !st.stamp.enforced && !untraceable;
    // Where no runner is named, run leaves an unenforced deferred stamp to the named runner.
    if (unenforced && !local) return { code: 'UNENFORCED', ok: false };
    if (requireRunner && task.ci !== 'trust' && st.stamp.runner !== requireRunner) return { code: 'UNTRUSTED', ok: false };
    return unenforced ? { code: 'DEFERRED', ok: true } : { code: 'fresh', ok: true };
  }
  if (st.state === 'unreadable' || st.state === 'altered') return { code: st.state.toUpperCase(), ok: false };
  if (leftToRunner(task, st, runner)) return { code: 'DEFERRED', ok: true };
  return { code: local ? 'UNVOUCHED' : st.state.toUpperCase(), ok: false };
}

// ---------- running a task, and what run makes of it ----------
//
// After `plan` says to run a task, gatherRun runs it and finds the facts, judgeRun decides the
// outcome from them, and render gives the lines `run` prints. BLOCKED stops the task before it
// runs, and so do UNLISTED, LINKED and a helper that refused to start (REFUSED). After a run,
// the first of these that applies decides the outcome: FAILED, REFUSED (a refused read),
// UNSTABLE, CHANGED, DIFFERS (only when confirming), NO OUTPUT, else STAMPED. Neither judgeRun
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
  const folders = [['scratch', wholeFolders(task.scratch)], ['outputs', wholeFolders(task.outputs)]];
  const single = (f) => (f === task.result ? '"result"' : [...task.scratch, ...task.outputs].includes(f) ? `"${task.scratch.includes(f) ? 'scratch' : 'outputs'}"` : null);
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
      notes.push(`${name}: the task tried to remove or replace ${f}, which its ${single(f)} names. An enforced task may write or empty such a file in place, and may not remove it or rename another file over it. Put the file in a folder the task owns, as "result": "out/result.json" with "scratch": ["out/**"].`);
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
      // What the run itself may change: the result file, the run's own folder where the temp
      // folder is in the repo, and a file in the repo that this command's own output goes to.
      const own = task.result ? [task.result] : [];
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
      // A task may change its outputs as it may change its scratch. A file that only gained or
      // lost a name was not written: under Landlock the task cannot link a repo file, so
      // another program did it.
      const area = scratchOf([...task.scratch, ...task.outputs], before, own);
      const differs = changedSince(root, before, area.has).filter((d) => d.what !== 'linked');
      return { ...done, refusals, policy, differs };
    } finally {
      prep.done();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Why the "result" a task names was not read, or null where it was, or it names none. The file
// is made empty before the run, so one left empty is one the task did not write.
function resultProblem(root, task) {
  if (!task.result) return null;
  try {
    return fs.readFileSync(path.join(root, task.result)).length === 0 ? 'the run did not write it' : null;
  } catch (e) {
    return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'the run did not write it' : `it cannot be read: ${e.message}`;
  }
}
function readResult(root, task) {
  if (!task.result) return null;
  try {
    const text = fs.readFileSync(path.join(root, task.result), 'utf8');
    if (text === '') return null;
    try {
      return JSON.parse(text);
    } catch {
      return text.trim().slice(0, 2000);
    }
  } catch {
    return null;
  }
}

/**
 * Runs a task and finds the facts judgeRun reads: `unlisted` where the tree could not be read,
 * `linked` where an undeclared file has a second name, else `exit` and `seconds`, and then
 * `refusedToStart` where the helper would not start the task, `unread` where the task removed
 * the record of what the kernel refused, and `refusals` from an enforced
 * run, as judgeRefusals gives them. A run that exited 0 with no refused read adds `after`, the
 * task's snapshot, `differs`, `enforced`, and the "result" the run wrote as `result` and `lost`.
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
    result: readResult(root, task),
    lost: resultProblem(root, task),
  };
}

/**
 * What run makes of a task it ran, from the facts gatherRun found or `{ blocked }`, the inputs
 * of the task that hold outputs of a task that got no stamp in this run, as [task, file] pairs.
 * `ctx` holds the task's `name` and `task`, `confirm`, the `runner`, `today` as YYYY-MM-DD, and
 * `before`, the task's state before the run. Returns `{ code, lists, notes, stamp }` and what
 * render needs besides: `notes` print before the outcome's line and `lists` after it, and
 * `stamp` is the stamp to write, or null where none is written.
 */
export function judgeRun(facts, { name, task, confirm, runner, today, before }) {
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
  if (confirm && after.outputHash !== (before.stamp.outputHash ?? null)) {
    return out('DIFFERS', { runner: before.stamp.runner, lists: [{ label: 'outputs', items: fileDrift(before.stamp.outputs, after.outputs) }] });
  }
  if (after.outputHash !== null && Object.keys(after.outputs).length === 0) return out('NO OUTPUT');
  const stamp = {
    task: name,
    format: FORMAT,
    inputHash: after.inputHash,
    enforced: Boolean(facts.enforced),
    ...(task.untraceable && { untraceable: true }),
    runner,
    passedAt: today,
    seconds: Math.round(facts.seconds),
    run: task.run,
    tools: after.tools,
    definition: task.definition,
    result: facts.result,
    files: shorten(after.files),
  };
  if (after.outputHash !== null) Object.assign(stamp, { outputHash: after.outputHash, outputs: shorten(after.outputs) });
  return out('STAMPED', { stamp, lost: facts.lost, resultPath: task.result });
}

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
      '    An enforced task may write only under its "scratch" and "outputs" and its "result", but it can still',
      '    change the mode or times of a file it may read, as chmod and touch do, and another program may write',
      '    in the repo while the task runs. Leave the inputs as they are, and stop any such program.',
    );
  } else if (code === 'DIFFERS') {
    lines.push(
      `DIFFERS  ${name}: the rerun wrote outputs that differ from the ones runner "${r.runner}" stamped. No stamp written.`,
      ...lists(),
      '    The stamp is as it was and the rerun\'s outputs are in the working tree, so `git diff` shows how they',
      '    differ. Make the build give the same bytes everywhere, or set the task\'s "ci" to "rebuild" where',
      '    CI should build the outputs that ship. To have CI build them once, remove the stamp from the branch.',
    );
  } else if (code === 'NO OUTPUT') {
    lines.push(`NO OUTPUT ${name}: the task passed, and git sees no file its "outputs" match. A file git ignores cannot be an output. No stamp written.`);
  } else {
    const { stamp } = r;
    const how = stamp.enforced ? 'enforced' : stamp.untraceable ? 'unenforced, as its config says it cannot be traced' : 'unenforced';
    const wrote = stamp.outputs === undefined ? '' : `${Object.keys(stamp.outputs).length} outputs, `;
    lines.push(`STAMPED  ${name}  (${Object.keys(stamp.files).length} files, ${wrote}${how}, ${stamp.seconds}s)`);
    if (r.lost) lines.push(`note: ${name} names "${r.resultPath}" as its "result", and ${r.lost}. The stamp holds null.`);
  }
  return lines;
}

// ---------- the commands ----------

function cli(root, argv, { runner }) {
  const stampsDir = path.join(root, '.stamps');
  const stampPath = (name) => path.join(stampsDir, `${name}.json`);
  // The tree as the command reads it. Whatever runs a task drops what it holds.
  const tree = new Tree(root);
  // The stamp, or null where there is no file. A stamp that cannot be read, is not JSON or is
  // not an object, as one left with merge conflict markers, gives { unreadable: why }, and
  // `stuck` where the file itself cannot be read, so a new stamp could not be written over it.
  const readStamp = (name) => {
    let text;
    try {
      text = fs.readFileSync(stampPath(name), 'utf8');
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
  const unreadableLine = (name, why) => `.stamps/${name}.json cannot be read: ${why}`;

  // state: fresh | stale | missing | unreadable | altered. An altered task's inputs match its
  // stamp and its outputs do not: one was edited, added or removed after the run that wrote
  // the stamp. An unreadable stamp vouches for nothing, and no runner can leave it.
  const stateOf = (name, task) => {
    const snap = snapshot(root, task, process.env, tree);
    const read = readStamp(name);
    if (!read) return { state: 'missing', snap, stamp: null };
    if (read.unreadable) return { state: 'unreadable', snap, stamp: null, why: read.unreadable, stuck: Boolean(read.stuck) };
    const { stamp } = read;
    if (stamp.inputHash !== snap.inputHash) return { state: 'stale', snap, stamp };
    return { state: (stamp.outputHash ?? null) === snap.outputHash ? 'fresh' : 'altered', snap, stamp };
  };

  // The files git sees that differ from the last commit, or null where there is none. The tree
  // keeps them until a task runs. Any other git failure ends the command: it would change which
  // tasks are left to a runner.
  const uncommitted = () => {
    if (tree.changed !== undefined) return tree.changed;
    const git = (...args) => {
      const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 });
      return { ok: r.status === 0, status: r.status, out: r.stdout ?? '', why: (r.stderr || r.error?.message || `exit ${r.status ?? r.signal}`).trim() };
    };
    // With renames shown, a rename out of the globs would list only the new path.
    const calls = [['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--'], ['ls-files', '-o', '--exclude-standard', '-z']];
    const found = [];
    for (const args of calls) {
      const r = git(...args);
      if (!r.ok) {
        const head = git('rev-parse', '--verify', '-q', 'HEAD');
        if (head.status === 1 && !head.out) return (tree.changed = null);
        die(`git ${args.join(' ')} failed: ${r.why}`);
      }
      found.push(...r.out.split('\0').filter(Boolean));
    }
    return (tree.changed = found);
  };

  // The paths the outputs of a task with a missing or stale stamp match that nothing vouches
  // for. A stale stamp vouches for a file it holds as it stands, and not for one that differs
  // from it or is gone. Any other file, and every file where there is no stamp, is vouched for
  // where git has it committed as it stands, and not where a failed run left it. A path the
  // task's outputs no longer match is not compared, so narrowing them leaves the task deferred.
  const unvouched = (task, { state, snap, stamp }) => {
    if (!task.outputs.length) return [];
    const { isOutput } = task;
    const held = (state === 'stale' && stamp.outputs) || {};
    const now = shorten(snap.outputs);
    const changed = uncommitted() ?? Object.keys(snap.outputs); // no commit yet, so nothing is committed
    const off = [
      ...Object.keys(held).filter((f) => held[f] !== now[f]),
      ...changed.filter((f) => !Object.hasOwn(held, f)),
    ];
    return [...new Set(off.filter((f) => !ALWAYS_IGNORED(f) && isOutput(f)))].sort();
  };

  // The state plan and verdict take, with `off`, the outputs nothing vouches for. Those are
  // looked for only where the two read `vouched`, since that asks git which files changed.
  // `run` with the task named never leaves it, so it does not look.
  const judged = (task, st, named = false) => {
    const off = !named && runner === 'local' && task.local === 'defer' && (st.state === 'missing' || st.state === 'stale') ? unvouched(task, st) : [];
    return { ...st, off, vouched: off.length === 0 };
  };
  const DEFERS = 'its "local" is defer, so a named runner such as CI runs it';

  const check = (tasks, flags) => {
    let bad = 0;
    const requireRunner = flags.get('--require-runner') ?? null;
    for (const [name, task] of tasks) {
      const st = judged(task, stateOf(name, task));
      const { state, snap, stamp, off } = st;
      const { code, ok } = verdict(task, st, { runner, requireEnforced: flags.has('--require-enforced'), requireRunner });
      if (!ok) bad++;
      if (code === 'UNENFORCED') {
        console.log(`UNENFORCED ${name}  (the stamp was written by a run that did not enforce the task's globs)`);
      } else if (code === 'UNTRUSTED') {
        const by = stamp.runner === undefined ? 'the stamp names no runner' : `runner "${stamp.runner}" wrote the stamp`;
        console.log(`UNTRUSTED ${name}  (${by}, not "${requireRunner}")`);
      } else if (code === 'fresh') {
        const mark = !stamp.enforced && task.untraceable && stamp.untraceable === true ? ', UNTRACEABLE: nothing enforced its globs' : '';
        console.log(`fresh    ${name}  (${Object.keys(snap.files).length} files, passed ${stamp.passedAt}${mark})`);
      } else if (code === 'UNREADABLE') {
        // `run` cannot write over a stamp it cannot read at all, so naming the task would not help.
        const fix = st.stuck ? 'fix or delete it' : `fix or delete it, or run "stamp run ${name}"`;
        console.log(`UNREADABLE ${name}  (${unreadableLine(name, st.why)}, so ${fix})`);
      } else if (code === 'ALTERED') {
        console.log(`ALTERED  ${name}  (an output is not the one the stamped run wrote)`);
        printList('outputs', fileDrift(stamp.outputs, snap.outputs));
      } else if (code === 'DEFERRED' && state === 'fresh') {
        console.log(`DEFERRED ${name}  (fresh and unenforced: ${DEFERS})`);
      } else {
        if (code === 'DEFERRED') {
          console.log(`DEFERRED ${name}  (${state}: ${DEFERS})`);
        } else if (code === 'UNVOUCHED') {
          const kept = stamp ? 'its stamp or git' : 'git';
          console.log(`${state.toUpperCase().padEnd(8)} ${name}  (its "local" is defer, and an output is not the one ${kept} holds, so it is not left to a named runner)`);
        } else {
          console.log(`${state.toUpperCase().padEnd(8)} ${name}`);
        }
        if (stamp) printList('drift', describeDrift(stamp, snap, task));
        if (off.length) printList('outputs', off);
      }
    }
    if (bad) console.log(`\n${bad} task(s) need "stamp run"${requireRunner ? ' in CI' : ''}.`);
    return bad ? 1 : 0;
  };

  // A task named on the command line runs whatever its "local" says.
  const run = (tasks, flags, named) => {
    const requireEnforced = flags.has('--require-enforced');
    if (requireEnforced && flags.has('--no-enforce')) die('--require-enforced refuses to stamp a run that was not enforced, so it cannot take --no-enforce');
    // A task whose config says it cannot be traced runs unenforced, whatever the flags, so only
    // the other tasks need what enforcement needs.
    const enforceable = tasks.filter(([, task]) => !task.untraceable);
    const gap = !flags.has('--no-enforce') && enforceable.length > 0 ? enforcementGap() : null;
    const canEnforce = !flags.has('--no-enforce') && enforceable.length > 0 && gap === null;
    if (gap) {
      const msg = `enforcing a task's globs needs ${gap}, and this machine lacks it`;
      if (requireEnforced) die(`${msg}, and --require-enforced refuses to stamp a run that was not enforced`);
      console.log(`note: ${msg}. Tasks run unenforced, and their stamps say so.\n`);
    }
    const SKIPPED = 'skipped';
    const STUCK = 'stuck'; // a deferred task that fails the run and blocks no other
    // Runs one task unless its stamp is fresh, or it is deferred and not named. Returns false
    // when it ran and got no stamp, and SKIPPED when it was deferred. A deferred task got no
    // stamp in this run and left its outputs as its stamp or git holds them, so it blocks no
    // task that reads them.
    const runOne = (name, task, force) => {
      const before = stateOf(name, task);
      const skip = (why, then = 'Name the task to run it here.') => {
        console.log(`DEFERRED ${name}  (${why}, not run: ${DEFERS}. ${then})`);
        return SKIPPED;
      };
      // An unreadable stamp is run over as a missing one is, and so left to a named runner as one is.
      const st = judged(task, before.state === 'unreadable' ? { ...before, state: 'missing' } : before, named);
      const p = plan(task, st, { runner, named, force, canEnforce });
      // No stamp could be written over a stamp that cannot be read at all, so no runner can fix
      // it, and the run fails. A deferred task left its outputs as git holds them, so it blocks
      // no task that reads them.
      if (before.stuck) {
        console.log(`UNREADABLE ${name}  (${unreadableLine(name, before.why)}). Not run, and no stamp written. Fix or delete the file.`);
        return p.skip === 'DEFERRED' ? STUCK : false;
      }
      if (p.skip === 'DEFERRED' && before.state === 'unreadable') {
        return skip(unreadableLine(name, before.why), 'Fix or delete the file, or name the task to run it here and write a new stamp.');
      }
      if (p.skip === 'DEFERRED' && before.state !== 'fresh') return skip(before.state);
      if (before.state === 'unreadable') {
        console.log(`note: ${unreadableLine(name, before.why)}. ${name} runs as if it had no stamp.`);
      }
      // A tool that fails says nothing a stamp could hold, so the task is not run.
      if (before.snap.toolsFailed.length) {
        for (const [cmd, why] of before.snap.toolsFailed) console.log(`TOOL     ${name}: the tool "${cmd}" ${why}. Not run, and no stamp written.`);
        return false;
      }
      if (p.skip === 'DEFERRED') return skip('fresh');
      if (p.skip) {
        console.log(`fresh    ${name}  (skipped${p.skip === 'trust' ? `: its "ci" is trust, and runner "${before.stamp.runner}" wrote the stamp` : ''})`);
        return true;
      }
      // A named runner that reruns another runner's fresh stamp, for whatever reason, writes no
      // stamp where an output the rerun wrote differs from the stamped one, unless the task says
      // rebuild. The rerun's outputs stay in the working tree, so `git diff` shows how.
      const { enforce, confirm } = p.run;
      // A task that got no stamp in this run may have left, or removed, outputs no stamp vouches
      // for. A task whose inputs hold one, now or when it was stamped, would build on them, so it
      // does not run. A later run runs it once the other task has a stamp.
      const inputs = new Set([...Object.keys(before.snap.files), ...Object.keys(before.stamp?.files ?? {})]);
      const blocked = [...failed].flatMap((other) => {
        return [...inputs].filter(byName.get(other).isOutput).sort().map((f) => [other, f]);
      });
      let facts;
      if (blocked.length) {
        facts = { blocked };
      } else {
        const why = confirm ? `  (confirm: its outputs must come out as runner "${before.stamp.runner}" stamped them)` : '';
        console.log(`RUN      ${name}: ${task.run}${task.untraceable ? '  (untraceable: run unenforced, as its config says)' : ''}${why}`);
        executed = true;
        facts = gatherRun(tree, task, name, { enforce });
      }
      const today = new Date().toISOString().slice(0, 10);
      const result = judgeRun(facts, { name, task, confirm, runner, today, before });
      // The notes print before the stamp is written, and the outcome's lines after it.
      const lines = render(result);
      const shown = result.notes.length;
      for (const line of lines.slice(0, shown)) console.log(line);
      if (result.stamp) {
        fs.mkdirSync(stampsDir, { recursive: true });
        fs.writeFileSync(stampPath(name), `${JSON.stringify(result.stamp, null, 2)}\n`);
      }
      for (const line of lines.slice(shown)) console.log(line);
      return result.code === 'STAMPED';
    };

    // Tasks run in the order the config lists them, and a task that reads what another writes
    // is listed after it, so each runs once. After each task, the files it made are held to the
    // same rules as the tree was before the run.
    const byName = new Map(tasks);
    const failed = new Set();
    const stuck = new Set();
    const passed = [];
    let executed;
    for (const [name, task] of tasks) {
      executed = false;
      const ok = runOne(name, task, flags.has('--force'));
      if (!ok) failed.add(name);
      if (ok === STUCK) stuck.add(name);
      if (ok === true) passed.push([name, task]);
      if (executed) refuseClashes(tree, all, { order: true });
    }
    // A later task may still have changed an earlier one's inputs through files its "outputs"
    // do not match, such as its scratch. The stamp then no longer holds, and the run fails.
    for (const [name, task] of passed) {
      const { state, stamp, snap } = stateOf(name, task);
      if (state !== 'stale') continue;
      console.log(`STALE    ${name}: a task listed after it changed its inputs. Its stamp does not match them.`);
      printList('drift', describeDrift(stamp, snap, task));
      failed.add(name);
    }
    return failed.size || stuck.size ? 1 : 0;
  };

  // A task whose stamp is stale or missing cannot be audited, and that fails the audit too:
  // a hash that differs here, as when an env value is set only where stamps are written,
  // would otherwise pass with nothing rerun.
  const audit = (tasks) => {
    let lies = 0;
    let unaudited = 0;
    for (const [name, task] of tasks) {
      const { state, stamp, why } = stateOf(name, task);
      if (state !== 'fresh') {
        const reason = state === 'unreadable' ? unreadableLine(name, why) : `the stamp does not match the ${state === 'altered' ? 'outputs' : 'inputs'} here`;
        console.log(`${state.toUpperCase().padEnd(8)} ${name}  (not audited: ${reason})`);
        unaudited++;
        continue;
      }
      console.log(`AUDIT    ${name}: ${task.run}`);
      const res = execute(root, task, { enforce: false });
      tree.drop();
      if (res.exit !== 0) {
        console.log(`DISAGREE ${name}: the stamp says pass, and the rerun exited ${res.exit}.`);
        lies++;
        continue;
      }
      // The rerun's outputs stay in the working tree, so `git diff` shows how they differ.
      const rerun = snapshot(root, task, process.env, tree);
      if (rerun.outputHash !== (stamp.outputHash ?? null)) {
        console.log(`DISAGREE ${name}: the rerun wrote outputs that differ from the stamped ones.`);
        printList('outputs', fileDrift(stamp.outputs, rerun.outputs));
        lies++;
        continue;
      }
      const now = JSON.stringify(readResult(root, task));
      const then = JSON.stringify(stamp.result ?? null);
      console.log(`agree    ${name}${now !== then ? `\n    the result differs: stamped ${then}\n                        now     ${now}` : ''}`);
    }
    if (unaudited) console.log(`\n${unaudited} task(s) not audited. Each needs "stamp run", or the same env and tools as where it was stamped.`);
    return lies || unaudited ? 1 : 0;
  };

  const list = (tasks) => {
    for (const [name, task] of tasks) {
      const st = judged(task, stateOf(name, task));
      const { snap, stamp } = st;
      const { code } = verdict(task, st, { runner, requireEnforced: false, requireRunner: null });
      const state = code === 'DEFERRED' ? 'deferred' : st.state;
      const extra = stamp
        ? `${stamp.enforced ? 'enforced' : stamp.untraceable ? 'untraceable' : 'unenforced'}, passed ${stamp.passedAt}`
        : st.state === 'unreadable' ? unreadableLine(name, st.why) : 'never stamped';
      console.log(`${state.padEnd(8)} ${name}  (${Object.keys(snap.files).length} files, ${extra})`);
    }
    return 0;
  };

  // The paths the "outputs" of the fresh tasks match, among the files git sees. A tracked one
  // the run removed is printed too, so `git add -A` on the list stages the removal. A task
  // whose stamp is not fresh prints none: no stamp vouches for what a failed build left.
  const outputs = (tasks, flags) => {
    const isOutput = tasks.filter(([name, task]) => stateOf(name, task).state === 'fresh').map(([, task]) => task.isOutput);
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
    console.log(`RUN      ${name}: ${task.run}  (discover: unenforced, and no stamp written)`);
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-')));
    try {
      // As an enforced run does: temporary files and Python's caches outside the repo.
      fs.mkdirSync(path.join(tmp, 'tmp'));
      const env = { ...process.env, PWD: root, GIT_OPTIONAL_LOCKS: '0', TMPDIR: path.join(tmp, 'tmp'), PYTHONPYCACHEPREFIX: path.join(tmp, 'pycache') };
      const prep = prepare(root, task);
      let r;
      try {
        const log = path.join(tmp, 'discover.log');
        r = spawnSync('strace', [...DISCOVER_STRACE, '-o', log, 'sh', '-c', task.run], { cwd: root, env, stdio: 'inherit' });
        tree.drop();
        const files = readDiscovery(linesOf(log), root).filter((f) => {
          const st = lstatOf(path.join(root, f));
          return st && !st.isDirectory();
        });
        const snap = snapshot(root, task, process.env, tree);
        const isDeclared = (f) => task.isInput(f) || task.isCovered(f) || task.isScratch(f) || task.isOutput(f) || f === task.result;
        for (const line of printDiscovery(name, files, isDeclared, Object.keys(snap.files))) console.log(line);
      } finally {
        prep.done();
      }
      return r.status ?? 1;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Each command's flags. A flag that takes a value is written --flag=value.
  const FLAGS = {
    check: { '--require-enforced': false, '--require-runner': true },
    run: { '--force': false, '--no-enforce': false, '--require-enforced': false },
    audit: {},
    list: {},
    outputs: { '--nul': false },
    discover: {},
  };
  // Flags a command took once, and the one that replaced each.
  const RENAMED = {
    check: {
      '--require-author': 'use --require-runner=<name>, which reads the runner the stamp names',
      '--require-traced': 'use --require-enforced, which refuses a stamp from a run that did not enforce the task\'s globs',
    },
    run: {
      '--no-trace': 'use --no-enforce',
      '--strict': 'use --require-enforced, which refuses to stamp a run that was not enforced',
    },
  };
  const [cmd, ...rest] = argv;
  const commands = { check, run, audit, list, outputs, discover };
  if (!Object.hasOwn(commands, cmd)) {
    console.error('usage: stamp.mjs <check|run|audit|list|outputs|discover> [task...] [--force] [--no-enforce] [--require-enforced] [--require-runner=<name>] [--nul]');
    return 2;
  }
  const flags = new Map();
  for (const a of rest.filter((x) => x.startsWith('--'))) {
    const eq = a.indexOf('=');
    const flag = eq < 0 ? a : a.slice(0, eq);
    if (RENAMED[cmd]?.[flag]) die(`${cmd} no longer takes ${flag}: ${RENAMED[cmd][flag]}`);
    const takesValue = FLAGS[cmd][flag];
    if (takesValue === undefined) die(`${cmd} does not take ${a}`);
    if (takesValue && (eq < 0 || eq === a.length - 1)) die(`${flag} needs a value: ${flag}=<value>`);
    if (!takesValue && eq >= 0) die(`${flag} takes no value`);
    flags.set(flag, takesValue ? a.slice(eq + 1) : true);
  }
  const names = rest.filter((a) => !a.startsWith('--'));
  if (cmd === 'discover' && names.length !== 1) die('discover takes exactly one task name, and no flag');
  const all = loadTasks(root);
  for (const n of names) if (!Object.hasOwn(all, n)) die(`unknown task "${n}"`);
  // Named tasks run and are checked in the order the config lists them, each once.
  const selected = Object.entries(all).filter(([n]) => names.length === 0 || names.includes(n));
  if (cmd === 'run' || cmd === 'check') refuseClashes(tree, all, { order: cmd === 'run' });
  if (cmd === 'run' || cmd === 'audit' || cmd === 'discover') refuseTrackedScratch(root, selected);
  return commands[cmd](selected, flags, names.length > 0);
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
    code = cli(fs.realpathSync(text), process.argv.slice(2), { runner: process.env.STAMP_RUNNER || 'local' });
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`stamp: ${e.message}`);
    code = 2;
  }
  process.exit(code);
}
