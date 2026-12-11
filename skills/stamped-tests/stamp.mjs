#!/usr/bin/env node
// stamp.mjs: record a slow check's passing result in git, and rerun the check only when its
// input files change.
//
//   check  [task...] [--require-traced] [--require-author=<name or email>]
//                                  Do the committed stamps still match the inputs? Cheap.
//   run    [task...] [--force] [--no-trace] [--strict]
//                                  Run stale tasks under a file-access trace, check that the
//                                  declared globs cover what was read, and write stamps. A
//                                  traced task that removes, renames, replaces or writes what
//                                  was there before it ran, outside its "scratch", gets none.
//                                  --strict refuses --no-trace. A task with "untraceable":
//                                  true runs with no trace, with or without --strict.
//   audit  [task...]               Rerun fresh tasks and write nothing. Fail if a stamp says
//                                  pass and the rerun fails, or a task's stamp is stale or
//                                  missing, so it could not be audited. A result that differs
//                                  from the stamped one is printed and does not fail.
//   list                           Show each task's state.
//
// Config: stamp.config.json at the repo root. Stamps: .stamps/<task>.json, committed.
// Needs Node 18 or later and git. Tracing needs strace, so Linux.

import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The version of the hashing and coverage rules. It is part of every input hash, so raising
// it makes every stamp stale. Raise it only when a change here alters what a stamp vouches
// for: which files are hashed, how, or what the trace accepts. A release that changes none
// of those leaves it alone, and existing stamps stay fresh.
export const FORMAT = 9;

const RUNNER = process.env.STAMP_RUNNER || 'local';
const ALWAYS_IGNORED = (f) => f === '.git' || f.startsWith('.git/') || f === '.stamps' || f.startsWith('.stamps/');

const sha = (data) => createHash('sha256').update(data).digest('hex');
const die = (msg) => {
  console.error(`stamp: ${msg}`);
  process.exit(2);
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
  return new RegExp(`^${re}$`);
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
  for (const [name, t] of Object.entries(tasks)) {
    if (!/^[\w.-]+$/.test(name)) die(`task name "${name}" must match [A-Za-z0-9_.-]+`);
    if (!isObject(t)) die(`task "${name}" must be an object`);
    if (typeof t.run !== 'string') die(`task "${name}" needs a "run" command`);
    if (!Array.isArray(t.inputs) || t.inputs.length === 0) die(`task "${name}" needs "inputs" globs`);
    for (const key of ['inputs', 'covered', 'scratch', 'env', 'tools']) {
      const v = t[key];
      if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
        die(`task "${name}": "${key}" must be a list of strings`);
      }
    }
    if (t.result !== undefined && typeof t.result !== 'string') die(`task "${name}": "result" must be a path`);
    if (t.untraceable !== undefined && typeof t.untraceable !== 'boolean') die(`task "${name}": "untraceable" must be true or false`);
  }
  return tasks;
}

// Tracked files plus untracked ones git does not ignore. An ignored file cannot be an input.
const repoFiles = (root) =>
  execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 })
    .split('\0')
    .filter(Boolean);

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

/** The task's inputs as they stand: a hash per file, each tool's output, and one hash over all of it. */
export function snapshot(root, task, env = process.env) {
  const match = matcher(task.inputs);
  const files = {};
  for (const f of repoFiles(root).sort()) {
    if (ALWAYS_IGNORED(f) || !match(f)) continue;
    const abs = path.join(root, f);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue; // tracked, and deleted in the working tree
    }
    if (st.isFile()) files[f] = sha(fs.readFileSync(abs));
    else if (st.isSymbolicLink()) files[f] = hashLink(abs);
  }
  const envHashes = {};
  for (const name of task.env ?? []) envHashes[name] = env[name] === undefined ? null : sha(env[name]);
  const tools = {};
  for (const cmd of task.tools ?? []) {
    try {
      tools[cmd] = execSync(cmd, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch (e) {
      tools[cmd] = `ERROR: ${String(e.message).split('\n')[0]}`;
    }
  }
  const definition = {
    run: task.run,
    inputs: task.inputs,
    covered: task.covered ?? [],
    scratch: task.scratch ?? [],
    env: task.env ?? [],
    tools: task.tools ?? [],
    result: task.result ?? null,
    // Only when set, so a task without the key keeps the hash it had before the key existed.
    ...(task.untraceable && { untraceable: true }),
  };
  const inputHash = sha(JSON.stringify({ format: FORMAT, definition, files, env: envHashes, tools }));
  return { inputHash, files, tools };
}

const shorten = (files) => Object.fromEntries(Object.entries(files).map(([f, h]) => [f, h.slice(0, 12)]));

function describeDrift(stamp, snap) {
  const out = [];
  const old = stamp.files ?? {};
  const now = shorten(snap.files);
  for (const f of Object.keys(now)) {
    if (!(f in old)) out.push(`added    ${f}`);
    else if (old[f] !== now[f]) out.push(`changed  ${f}`);
  }
  for (const f of Object.keys(old)) if (!(f in now)) out.push(`removed  ${f}`);
  for (const [cmd, v] of Object.entries(snap.tools)) {
    if ((stamp.tools ?? {})[cmd] !== v) out.push(`tool     ${cmd}: ${(stamp.tools ?? {})[cmd]} -> ${v}`);
  }
  if (stamp.format !== undefined && stamp.format !== FORMAT) out.push(`format   ${stamp.format} -> ${FORMAT}`);
  if (out.length === 0) out.push('the task definition or an env value changed');
  return out;
}

function printList(label, items, max = 15) {
  if (items.length === 0) return;
  console.log(`    ${label} (${items.length}):`);
  for (const i of items.slice(0, max)) console.log(`      ${i}`);
  if (items.length > max) console.log(`      ... and ${items.length - max} more`);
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
        const entry = { kind, ino: st.ino, size: st.size, mtime: st.mtimeNs, ctime: st.ctimeNs, nlink: st.nlink };
        if (kind === 'l') entry.link = fs.readlinkSync(at(raw));
        if (!raw.equals(Buffer.from(rel))) entry.raw = raw;
        tree.set(rel, entry);
        if (kind === 'd') todo.push({ rel, raw });
      } catch {
        // gone between the listing and the look
      }
    }
  }
  return tree;
}

/**
 * What in `before`, a tree from scanTree, is not now as it was, as { path, what }, leaving
 * out the paths `exempt` takes. A file or a link is held to its inode, size, times and link
 * count, so a write, a new mode, a hard link and a move away and back all show. A folder's
 * times change when a name is added to it, so a folder is held only to being the same folder.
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
    else if (kind !== 'd' && (st.size !== was.size || st.mtimeNs !== was.mtime || st.ctimeNs !== was.ctime || st.nlink !== was.nlink)) {
      out.push({ path: rel, what: 'changed' });
    }
  }
  return out;
}

/**
 * The places a task may change, from its scratch globs and `before`, the tree from before the
 * run. `has` says whether a path is in one. A folder is in one when a glob takes everything
 * under it, so `tmp/**` takes `tmp` too and `tmp/*` does not, and when nothing it held before
 * the run is left out, as a "!" pattern leaves a path out of every glob.
 * `areas` gives the globs a path is in, each with the files it `holds`.
 */
export function scratchOf(globs = [], before = new Map()) {
  const not = globs.filter((g) => g.startsWith('!')).map((g) => globToRe(g.slice(1)));
  const out = (f) => not.some((r) => r.test(f));
  const areas = globs.filter((g) => !g.startsWith('!')).map((g) => {
    const re = globToRe(g);
    return { within: (f) => (re.test(f) || re.test(`${f}/x/x`)) && !out(f), holds: (f) => re.test(f) && !out(f) };
  });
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

// A task's scratch globs. Its result file is one: the task writes it on every run.
const scratchGlobs = (task) => [...(task.scratch ?? []), ...(task.result ? [path.posix.normalize(task.result)] : [])];

// ---------- tracing ----------

export function straceAvailable() {
  if (process.platform !== 'linux') return false;
  return spawnSync('strace', ['-f', '-qq', '-e', 'trace=execve', '-o', os.devNull, 'true']).status === 0;
}

// The strace `run` puts on a task. fchdir moves a process and is in neither class of calls.
export const STRACE = ['-f', '-qq', '-y', '-e', 'trace=%file,%process,fchdir'];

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
// array, a struct or a directory strace prints after a file descriptor.
function splitArgs(args) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < args.length; i++) {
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
    if ('[{(<'.includes(c)) depth++;
    else if (']})>'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur.trim());
  return out;
}

const FROM_OUTSIDE = Symbol('a name that came from outside the repo');

/**
 * Reads the text of an strace log, made with the STRACE arguments, against `before`, the tree
 * scanTree gave before the task ran. Returns repo-relative paths: `reads` (files and links
 * from before the run that the task read), `writes` (names the task made), and `probes`
 * (paths it looked for that were not there), with a count of opens that left the repo.
 *
 * A traced task may make new names anywhere. It may not remove, rename, replace, write or
 * hard link anything that was there before the run, outside .git, .stamps and what the
 * `scratch` globs match. So until the first call that does, every name from before the run
 * is where it was. That call ends the reading: `refused` says what it did, to which path and
 * by which call, and no later call is read.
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
 *   strace prints for AT_FDCWD, or the one its chdir and fchdir calls and its parent's left.
 * - Where the walk cannot be trusted, the call is refused as `unfollowed`: an open whose
 *   walk ends somewhere other than the descriptor's path, any other call whose path passes
 *   a name brought in from outside the repo, which may be a link, and a read of, an exec of
 *   or a chdir to a repo path that was not there before the run and that the trace does not
 *   show the task making. A rename the walk could not place, by a path that reaches the repo
 *   from outside it, leaves such a path. A path that ends outside the repo, or under .git or
 *   .stamps, is not held to this.
 * - Under .git and .stamps nothing is read and anything may change. The links there before
 *   the run are kept by name and followed, as the links under scratch are.
 * - Under scratch a name may be changed, so the tree from before the run does not say what
 *   is there. Links are still followed: those under scratch before the run are kept by name
 *   beside the ones the task made. A file there is not known to be the task's own, so a read
 *   of one, or through a link there, is a read of every file the glob held before the run.
 *   A rename or a hard link from scratch to outside it is refused, since what it carries is
 *   not known.
 */
export function parseTrace(text, root, before, { scratch = [] } = {}) {
  const toRel = (abs) => {
    if (abs === root) return '';
    if (!abs.startsWith(`${root}/`)) return null;
    return abs.slice(root.length + 1);
  };
  const area = scratchOf(scratch, before);
  const exempt = (rel) => ALWAYS_IGNORED(rel) || area.has(rel);
  // Whether `rel` names something from before the run that the task may not change.
  const held = (rel) => Boolean(rel) && before.has(rel) && !exempt(rel);

  // The calls the parser acts on, read from the text once. A fork is put where it starts,
  // not where it returns: strace can print a child's first calls between the two.
  const calls = [];
  const pending = new Map();
  for (const raw of text.split('\n')) {
    const m = raw.match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = m[1];
    let rest = m[2];
    let slot = null;
    if (rest.endsWith(UNFINISHED)) {
      if (FORK.has(rest.match(/^\w+/)?.[0])) calls.push((slot = { pid }));
      pending.set(pid, { text: rest.slice(0, -UNFINISHED.length), slot });
      continue;
    }
    const resumed = rest.match(/^<\.\.\. \w+ resumed>(.*)$/);
    if (resumed) {
      rest = (pending.get(pid)?.text ?? '') + resumed[1];
      slot = pending.get(pid)?.slot ?? null;
      pending.delete(pid);
    }
    const call = rest.match(/^(\w+)\((.*)\)\s+= (-?\d+|\?)(?:<([^>]*)>)?(?: (\w+))?/);
    if (!call) continue;
    const [, sys, argText, ret, fd, errno] = call;
    const ok = ret !== '?' && Number(ret) >= 0;
    if (FORK.has(sys)) {
      if (!slot) calls.push((slot = { pid }));
      // Threads, and any other child made with CLONE_FS, share the folder they are in.
      if (ok && Number(ret) > 0) Object.assign(slot, { child: ret, shares: /\bCLONE_FS\b/.test(argText) });
      continue;
    }
    const isExec = sys === 'execve' || sys === 'execveat';
    if (!OPEN.has(sys) && !PROBE.has(sys) && !isExec && sys !== 'chdir' && sys !== 'fchdir' && !RENAME[sys] && !UNLINK[sys] && !MKDIR[sys]) continue;
    calls.push({ pid, sys, ok, errno, args: splitArgs(argText), fd: fd === undefined ? null : unescapeStrace(fd) });
  }

  // The folder each process is in. Processes that share it hold the same cell. `now` is the
  // process whose call is being read.
  let now = null;
  const cwd = new Map();
  const cell = (pid) => {
    if (!cwd.has(pid)) cwd.set(pid, { dir: root });
    return cwd.get(pid);
  };
  const reads = new Set();
  const writes = new Set();
  const probes = new Set();
  let external = 0;
  let refused = null;
  const refuse = (why, rel, call) => {
    refused = { why, path: rel, call };
  };
  // Whether the task made what is at `rel`: the name, or a folder above it.
  const mine = (rel) => {
    for (let r = rel; r !== '.' && r !== ''; r = path.posix.dirname(r)) if (writes.has(r)) return true;
    return false;
  };

  // The links whose place the tree from before the run does not give, each under the name it
  // has at this point of the run: a tree of path parts from the file system's root, where a
  // string is a link's text. They are the links the task made, and the links that were under
  // scratch, .git and .stamps, where the task may move them. A name the task brought in from outside the repo
  // is in it too, as FROM_OUTSIDE, since it may be a link, and a name the task made outside
  // the repo is a Map, since it is none. Such a Map is in `own`. A Map that is not is only
  // the way to a name under it: a folder the task did not make, with what else it holds unknown.
  const made = new Map();
  const own = new WeakSet();
  const known = () => {
    const m = new Map();
    own.add(m);
    return m;
  };
  const parts = (abs) => abs.split('/').filter(Boolean);
  const madeAt = (abs) => {
    if (made.size === 0) return undefined;
    let node = made;
    for (const p of parts(abs)) {
      if (!(node instanceof Map)) return undefined;
      node = node.get(p);
      if (node === undefined) return undefined;
    }
    return node;
  };
  const take = (abs) => {
    if (made.size === 0) return undefined;
    const ps = parts(abs);
    let node = made;
    for (const p of ps.slice(0, -1)) {
      node = node.get(p);
      if (!(node instanceof Map)) return undefined;
    }
    const v = node.get(ps.at(-1));
    node.delete(ps.at(-1));
    return v;
  };
  const put = (abs, v) => {
    if (v === undefined) return;
    const ps = parts(abs);
    let node = made;
    for (const p of ps.slice(0, -1)) {
      let next = node.get(p);
      // What is under a name from outside the repo stays unknown.
      if (next === FROM_OUTSIDE) return;
      if (!(next instanceof Map)) node.set(p, (next = new Map()));
      node = next;
    }
    node.set(ps.at(-1), v);
  };
  // The folders on the way to `abs` are no longer known for all they hold.
  const disown = (abs) => {
    let node = made;
    for (const p of parts(abs)) {
      node = node.get(p);
      if (!(node instanceof Map)) return;
      own.delete(node);
    }
  };
  for (const [rel, was] of before) if (was.kind === 'l' && exempt(rel)) put(`${root}/${rel}`, was.link);
  // Scratch paths the task removed or renamed. What `before` says of one, or of a path under
  // one, no longer holds.
  const stale = new Set();
  const unchanged = (rel) => {
    for (let r = rel; r !== '.' && r !== ''; r = path.posix.dirname(r)) if (stale.has(r)) return false;
    return true;
  };

  /**
   * Where `p` leads from the folder `from`, as the kernel walks it: a link on the way is
   * followed, and a `..` leaves the folder it reached. The last part is followed only when
   * `last` is set. Returns the path as `abs`, the links from before the run it crossed as
   * `crossed`, and the links under scratch it crossed as `scratch`. `unsure` says it passed
   * a name from outside the repo, which may have been a link, and `astray` that a `..` came
   * after one, which no descriptor's path can vouch for.
   */
  const walk = (from, p, last = true) => {
    const way = { abs: '', crossed: [], scratch: [], unsure: false, astray: false };
    // /proc/<pid>/cwd and /proc/<pid>/root are links to the folder a process is in and to the
    // file system's root. `self` and `thread-self` are the process making the call.
    const procLink = (who, name) => {
      const at = who === 'self' || who === 'thread-self' ? cell(now) : cwd.get(who);
      return at && (name === 'cwd' ? parts(at.dir) : name === 'root' ? [] : null);
    };
    let cur = p.startsWith('/') ? [] : parts(from);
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
      if (todo.length === 0 && !last) break;
      const jump = cur.length === 3 && cur[0] === 'proc' ? procLink(cur[1], c) : null;
      if (jump) {
        cur = jump;
        continue;
      }
      const abs = `/${cur.join('/')}`;
      const rel = toRel(abs);
      // Outside scratch, a name from before the run is what it was then.
      const was = rel && !exempt(rel) ? before.get(rel) : undefined;
      let link;
      if (was) {
        if (was.kind !== 'l') continue;
        way.crossed.push(rel);
        link = was.link;
      } else {
        link = madeAt(abs);
        if (typeof link === 'string' && rel && area.has(rel)) way.scratch.push(rel);
      }
      if (link === FROM_OUTSIDE) way.unsure = true;
      if (typeof link !== 'string' || ++hops > 40) continue;
      cur.pop();
      if (link.startsWith('/')) cur = [];
      todo.push(...link.split('/').reverse());
    }
    way.abs = `/${cur.join('/')}`;
    return way;
  };

  // A read under scratch reads every file each glob that takes `rel` held before the run.
  // Which of the files there now are from before it is not known.
  const scratchRead = (rel) => {
    for (const a of area.areas(rel)) {
      if (a.read) continue;
      a.read = true;
      for (const [f, was] of before) if (was.kind !== 'd' && !ALWAYS_IGNORED(f) && a.holds(f)) reads.add(f);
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
  const probe = (way) => {
    const rel = toRel(way.abs);
    if (rel && !exempt(rel) && !before.has(rel)) probes.add(rel);
  };

  for (const { pid, sys, ok, errno, args, child, shares, fd } of calls) {
    if (refused) break;
    now = pid;
    if (!sys) {
      if (child) cwd.set(child, shares ? cell(pid) : { dir: cell(pid).dir });
      continue;
    }
    const isExec = sys === 'execve' || sys === 'execveat';
    const isReadlink = sys === 'readlink' || sys === 'readlinkat';
    const str = (i) => {
      const q = args[i]?.match(/^"((?:[^"\\]|\\.)*)"$/);
      return q ? unescapeStrace(q[1]) : null;
    };
    // A directory descriptor is AT_FDCWD</cwd> or fd</dir> under strace -y. What it prints for
    // AT_FDCWD is where the process is, as the kernel has it, whatever was read before.
    const dirOf = (i) => {
      const d = i < 0 ? null : args[i]?.match(/^(AT_FDCWD|\d+)<(.*)>$/);
      if (!d) return cell(pid).dir;
      const dir = unescapeStrace(d[2]);
      if (d[1] === 'AT_FDCWD') cell(pid).dir = dir;
      return dir;
    };
    // A call that prints no descriptor went where the walk says, unless the walk passed a
    // name that may be a link the trace never showed.
    const blind = (way, rel) => {
      if (way.unsure) refuse('unfollowed', rel ?? way.abs, sys);
      return way.unsure;
    };

    if (sys === 'fchdir') {
      const d = args[0]?.match(/^\d+<(.*)>$/);
      if (ok && d) cell(pid).dir = unescapeStrace(d[1]);
      continue;
    }

    if (RENAME[sys]) {
      if (!ok) continue;
      const [[fromDir, fromPath], [toDir, toPath]] = RENAME[sys];
      const from = str(fromPath);
      const to = str(toPath);
      if (!from || !to) continue;
      // Each call acts on the name itself, not on a link it names.
      const toWay = walk(dirOf(toDir), to, false);
      const dst = toWay.abs;
      const dstRel = toRel(dst);
      if (blind(toWay, dstRel)) continue;
      if (sys.startsWith('symlink')) {
        take(dst);
        put(dst, from);
        if (dstRel) writes.add(dstRel);
        continue;
      }
      const fromWay = walk(dirOf(fromDir), from, sys === 'linkat' && /\bAT_SYMLINK_FOLLOW\b/.test(args[4] ?? ''));
      const src = fromWay.abs;
      const srcRel = toRel(src);
      if (blind(fromWay, srcRel)) continue;
      // A rename of a name onto itself does nothing.
      if (src === dst) continue;
      // Out of scratch, to a place where a read counts. Under .git and .stamps none does.
      const leaves = (a, b) => Boolean(a) && area.has(a) && !ALWAYS_IGNORED(a) && !(b && exempt(b));
      // What moves with a name: the links kept at it and under it. A name the task takes out
      // of the repo is kept, so it is known when it comes back. Any other name from outside
      // the repo may be a link, once it is inside.
      const brought = (abs, rel, to, toRepo) => {
        const v = madeAt(abs);
        if (rel !== null) {
          // A repo name is known, with the links kept under it.
          if (v instanceof Map) own.add(v);
          return v ?? (toRepo ? undefined : known());
        }
        if (v !== undefined && !(v instanceof Map && !own.has(v))) return v;
        // A name from outside the repo that the task did not make. A folder that takes it in
        // is no longer known for all it holds.
        if (!toRepo) disown(to);
        return toRepo ? FROM_OUTSIDE : undefined;
      };
      if (sys.startsWith('link')) {
        if (held(srcRel)) refuse('hard linked', srcRel, sys);
        else if (leaves(srcRel, dstRel)) refuse('moved out', srcRel, sys);
        else {
          const v = brought(src, srcRel, dst, dstRel !== null);
          if (!(v instanceof Map)) put(dst, v);
          if (dstRel) writes.add(dstRel);
        }
        continue;
      }
      // RENAME_EXCHANGE swaps the two names, so it moves what is at each.
      const swap = sys === 'renameat2' && /\bRENAME_EXCHANGE\b/.test(args[4] ?? '');
      if (held(srcRel)) refuse('renamed', srcRel, sys);
      else if (held(dstRel)) refuse(swap ? 'renamed' : 'replaced', dstRel, sys);
      else if (leaves(srcRel, dstRel)) refuse('moved out', srcRel, sys);
      else if (swap && leaves(dstRel, srcRel)) refuse('moved out', dstRel, sys);
      else {
        const a = brought(src, srcRel, dst, dstRel !== null);
        const b = swap ? brought(dst, dstRel, src, srcRel !== null) : undefined;
        take(src);
        take(dst);
        put(dst, a);
        if (swap) put(src, b);
        for (const r of [srcRel, dstRel]) if (r && area.has(r)) stale.add(r);
        if (dstRel) writes.add(dstRel);
        if (swap && srcRel) writes.add(srcRel);
      }
      continue;
    }

    if (UNLINK[sys] || MKDIR[sys]) {
      if (!ok) continue;
      const [dir, at] = UNLINK[sys] ?? MKDIR[sys];
      const name = str(at);
      if (!name) continue;
      // Each acts on the name itself, not on what a link there points at.
      const way = walk(dirOf(dir), name, false);
      const rel = toRel(way.abs);
      if (blind(way, rel)) continue;
      if (MKDIR[sys]) {
        if (rel) writes.add(rel);
        else if (madeAt(way.abs) === undefined) put(way.abs, known());
      } else if (held(rel)) refuse('removed', rel, sys);
      else {
        take(way.abs);
        if (rel && area.has(rel)) stale.add(rel);
      }
      continue;
    }

    // An *at call starts with a directory descriptor, and the path follows it.
    const isAt = /^(?:AT_FDCWD|-?\d+)(?:<.*>)?$/.test(args[0]);
    const p = str(isAt ? 1 : 0);
    if (!p) continue;
    // An open's flags are their own argument, after the path. Text in the path is not a flag.
    const flags = !OPEN.has(sys) ? '' : sys === 'creat' ? 'O_WRONLY|O_CREAT|O_TRUNC' : (args[isAt ? 2 : 1] ?? '');
    const has = (f) => new RegExp(`\\bO_${f}\\b`).test(flags);
    // readlink reads the link it names, and so does an open with O_NOFOLLOW. Every other
    // call here goes through it.
    const way = walk(dirOf(isAt ? 0 : -1), p, !isReadlink && !has('NOFOLLOW'));
    const rel = toRel(way.abs);
    // A repo path a call found something at. Where nothing was there before the run and the
    // trace shows the task making nothing there, a call the trace did not show, or one the
    // walk could not place, put it there: a rename by a path that reaches the repo from
    // outside it, or the work of a process that is not traced.
    const lost = (at = rel) => {
      if (at === null || at === '' || ALWAYS_IGNORED(at) || before.has(at) || mine(at)) return false;
      refuse('unfollowed', at, sys);
      return true;
    };

    if (sys === 'chdir') {
      if (!ok || blind(way, rel) || lost()) continue;
      cell(pid).dir = way.abs;
      readWay(way);
    } else if (isReadlink) {
      if (ok) {
        if (blind(way, rel) || (!(rel && area.has(rel)) && lost())) continue;
        readWay(way);
        if (held(rel) && before.get(rel).kind === 'l') reads.add(rel);
        else if (rel && area.has(rel)) scratchRead(rel);
      } else if (errno === 'ENOENT') probe(way);
    } else if (isExec) {
      if (!ok || blind(way, rel) || lost()) continue;
      readWay(way);
      if (rel === null) external++;
      else readFile(rel);
    } else if (OPEN.has(sys)) {
      // O_TMPFILE names a folder and makes an unnamed file in it: a write that reads nothing.
      if (has('TMPFILE')) continue;
      const writeIntent = ['WRONLY', 'RDWR', 'CREAT', 'TRUNC', 'APPEND'].some(has);
      if (!ok) {
        if (errno === 'ENOENT' && !writeIntent) probe(way);
        continue;
      }
      // The file is the one the kernel reached. Where strace prints no path for it, the walk's.
      // strace adds " (deleted)" where the name was gone by the time it looked.
      const reached = !fd?.startsWith('/') || fd === `${way.abs} (deleted)` ? way.abs : fd;
      const at = toRel(reached);
      // A walk that ends in the repo ends where the kernel did. Where it does not, a link
      // the trace did not show was on the way. What the task did under .git is not known,
      // so a path that ends there is not held to this.
      if (way.astray || (rel !== null && !ALWAYS_IGNORED(rel) && reached !== way.abs)) {
        refuse('unfollowed', at ?? rel, sys);
        continue;
      }
      const inScratch = Boolean(at) && area.has(at);
      const was = at && (!inScratch || unchanged(at)) ? before.get(at) : undefined;
      const folder = has('DIRECTORY') || was?.kind === 'd';
      const readIntent = !has('WRONLY') && !has('TRUNC') && !(has('CREAT') && has('EXCL'));
      // An open that finds a name, outside scratch, that nothing the trace shows put there.
      if (!has('CREAT') && !inScratch && (folder || readIntent) && lost(at)) continue;
      // A link crossed on the way to a folder, or to a file read, is read. One crossed only to
      // write a file is not: where the output went is the task's own business.
      if (folder || readIntent) readWay(way);
      if (at === null) {
        external++;
        // A file the task makes outside the repo is no link, should it move in later.
        if (has('CREAT') && reached === way.abs && madeAt(reached) === undefined) put(reached, known());
      }
      if (folder || !at || ALWAYS_IGNORED(at)) continue;
      if (inScratch) {
        if (readIntent) scratchRead(at);
        if (writeIntent) writes.add(at);
      } else if (was) {
        // A read-write open is a read. If the task then writes, the file's times show it after.
        if (has('WRONLY') || has('TRUNC')) refuse('wrote', at, sys);
        else reads.add(at);
      } else if (writeIntent) writes.add(at);
    } else if (!ok && errno === 'ENOENT') probe(way);
  }
  for (const w of writes) probes.delete(w);
  return { reads, writes, probes, external, refused };
}

/**
 * Compares what a traced run read with what the task declares. `files` is the snapshot's
 * file map. A probe that an input or covered glob would match is no hole, because creating
 * that file changes the hash or is pinned already.
 */
export function checkCoverage(task, files, trace) {
  const isInput = matcher(task.inputs);
  const isCovered = matcher(task.covered ?? []);
  return {
    undeclared: [...trace.reads].filter((f) => !(f in files) && !isCovered(f)).sort(),
    probes: [...trace.probes].filter((f) => !isInput(f) && !isCovered(f)).sort(),
    unused: Object.keys(files).filter((f) => !trace.reads.has(f)),
  };
}

/** An undeclared read always blocks the stamp. A probe blocks it only under --strict. */
export const blocksStamp = (coverage, { strict }) => coverage.undeclared.length > 0 || (strict && coverage.probes.length > 0);

// ---------- the commands ----------

function cli(root, argv) {
  const stampsDir = path.join(root, '.stamps');
  const stampPath = (name) => path.join(stampsDir, `${name}.json`);
  const readStamp = (name) => {
    try {
      return JSON.parse(fs.readFileSync(stampPath(name), 'utf8'));
    } catch {
      return null;
    }
  };

  // state: fresh | stale | missing
  const stateOf = (name, task) => {
    const snap = snapshot(root, task);
    const stamp = readStamp(name);
    if (!stamp) return { state: 'missing', snap, stamp };
    return { state: stamp.inputHash === snap.inputHash ? 'fresh' : 'stale', snap, stamp };
  };

  const execute = (task, { trace }) => {
    const started = Date.now();
    // The task starts in the repo's real folder, and PWD says so. A shell takes PWD for where
    // it is, and one that names the repo through a link outside it would lead the task to use
    // paths the trace cannot place.
    const env = { ...process.env, PWD: root };
    if (!trace) {
      const r = spawnSync(task.run, { cwd: root, env, shell: true, stdio: 'inherit' });
      return { exit: r.status ?? 1, seconds: (Date.now() - started) / 1000, trace: null };
    }
    // The tree as it stands before the run. The trace is read against it, and it is compared
    // with the tree after, which shows what the trace cannot, such as a write through a mapping.
    const unlisted = [];
    const before = scanTree(root, unlisted);
    if (unlisted.length) return { unlisted };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
    const log = path.join(tmp, 'trace.log');
    const r = spawnSync('strace', [...STRACE, '-o', log, 'sh', '-c', task.run], { cwd: root, env, stdio: 'inherit' });
    const scratch = scratchGlobs(task);
    const parsed = parseTrace(fs.readFileSync(log, 'utf8'), root, before, { scratch });
    const differs = parsed.refused ? [] : changedSince(root, before, scratchOf(scratch, before).has);
    fs.rmSync(tmp, { recursive: true, force: true });
    return { exit: r.status ?? 1, seconds: (Date.now() - started) / 1000, trace: parsed, differs };
  };

  const readResult = (task) => {
    if (!task.result) return null;
    try {
      const text = fs.readFileSync(path.join(root, task.result), 'utf8');
      try {
        return JSON.parse(text);
      } catch {
        return text.trim().slice(0, 2000);
      }
    } catch {
      return null;
    }
  };

  // Who last committed the stamp file: its whole author name or its whole email must be the
  // one wanted. This catches a stamp written outside CI by accident. A git author name can be
  // set to anything, so it does not stop a deliberate liar.
  const stampAuthorProblem = (name, wanted) => {
    const rel = `.stamps/${name}.json`;
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    if (git('status', '--porcelain', '--', rel)) return 'the stamp has uncommitted changes';
    const [authorName, email] = git('log', '-1', '--format=%an%x00%ae', '--', rel).split('\0');
    if (authorName === wanted || email === wanted) return null;
    return `the stamp was last committed by "${authorName} <${email}>", not "${wanted}"`;
  };

  const check = (tasks, flags) => {
    let bad = 0;
    const wantAuthor = flags.get('--require-author');
    if (wantAuthor) {
      const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: root, encoding: 'utf8' }).trim();
      if (shallow === 'true') die('--require-author needs full history (fetch-depth: 0 in actions/checkout)');
    }
    for (const [name, task] of tasks) {
      const { state, snap, stamp } = stateOf(name, task);
      const authorProblem = state === 'fresh' && wantAuthor ? stampAuthorProblem(name, wantAuthor) : null;
      // A task whose config says it cannot run under a trace passes untraced. The key is in the
      // hash, so taking it out makes the stamp stale, and the stamp must say it was written so.
      const untraceable = state === 'fresh' && !stamp.traced && task.untraceable === true && stamp.untraceable === true;
      if (state === 'fresh' && flags.has('--require-traced') && !stamp.traced && !untraceable) {
        console.log(`UNTRACED ${name}  (the stamp was written without a file-access trace)`);
        bad++;
      } else if (authorProblem) {
        console.log(`UNTRUSTED ${name}  (${authorProblem})`);
        bad++;
      } else if (state === 'fresh') {
        const mark = untraceable ? ', UNTRACEABLE: no trace checked its inputs' : '';
        console.log(`fresh    ${name}  (${Object.keys(snap.files).length} files, passed ${stamp.passedAt}${mark})`);
      } else {
        console.log(`${state.toUpperCase().padEnd(8)} ${name}`);
        if (stamp) printList('drift', describeDrift(stamp, snap));
        bad++;
      }
    }
    if (bad) console.log(`\n${bad} task(s) need "stamp run"${wantAuthor ? ' in CI' : ''}.`);
    return bad ? 1 : 0;
  };

  const run = (tasks, flags) => {
    const strict = flags.has('--strict');
    if (strict && flags.has('--no-trace')) die('--strict refuses to stamp an untraced run, so it cannot take --no-trace');
    // A task whose config says it cannot run under a trace runs without one, whatever the
    // flags, so only the other tasks need strace.
    const traceable = tasks.filter(([, task]) => !task.untraceable);
    const canTrace = !flags.has('--no-trace') && traceable.length > 0 && straceAvailable();
    if (!canTrace && !flags.has('--no-trace') && traceable.length > 0) {
      const msg = 'strace is unavailable (it needs Linux with ptrace allowed)';
      if (strict) die(`${msg}, and --strict refuses to stamp an untraced run`);
      console.log(`note: ${msg}. Stamps will be marked untraced.\n`);
    }
    let failed = 0;
    for (const [name, task] of tasks) {
      const before = stateOf(name, task);
      const trace = canTrace && !task.untraceable;
      // Rerun a fresh stamp when this environment can vouch for more than the one that wrote
      // it: it can trace and the stamp is untraced, or it is a named runner (STAMP_RUNNER,
      // set in CI) and another runner wrote the stamp.
      const upgrade =
        before.state === 'fresh' &&
        ((trace && !before.stamp.traced) || (RUNNER !== 'local' && before.stamp.runner !== RUNNER));
      if (before.state === 'fresh' && !upgrade && !flags.has('--force')) {
        console.log(`fresh    ${name}  (skipped)`);
        continue;
      }
      console.log(`RUN      ${name}: ${task.run}${task.untraceable ? '  (untraceable: run with no trace, as its config says)' : ''}`);
      const res = execute(task, { trace });
      if (res.unlisted) {
        console.log(`UNLISTED ${name}: a folder could not be listed, so what it holds is not known. The task was not run, and no stamp is written.`);
        printList('folders', res.unlisted);
        failed++;
        continue;
      }
      if (res.exit !== 0) {
        console.log(`FAILED   ${name}  (exit ${res.exit}). No stamp written.`);
        failed++;
        continue;
      }
      const RULE = [
        '    A traced task may make new files anywhere. It may not remove, rename, replace, write or hard link what',
        '    was there before it ran, or change its mode or times. Name what it rewrites under "scratch", and',
        '    nothing may leave there by a rename or a link.',
      ];
      // The first call that broke the rule says more than an input that changed, so it comes first.
      if (res.trace?.refused) {
        const { why, path: at, call } = res.trace.refused;
        if (why === 'unfollowed') {
          console.log(`UNFOLLOWED ${name}: the trace does not show where a path the task used leads, at ${at} (${call}). No stamp written.`);
          console.log('    The path passed a name brought into the repo from outside it, which may be a link, or it names');
          console.log('    something the trace does not show the task making, as after a rename by a path that reaches the');
          console.log('    repo through a link outside it. What the task read is not known.');
        } else {
          if (why === 'moved out') {
            console.log(`CHANGED  ${name}: the task ${call.startsWith('link') ? 'linked' : 'moved'} ${at} out of its scratch (${call}). No stamp written.`);
          } else {
            const did = why === 'hard linked' ? 'made a hard link to' : why;
            console.log(`CHANGED  ${name}: the task ${did} ${at}, which was there before the run (${call}). No stamp written.`);
          }
          console.log(RULE.join('\n'));
        }
        failed++;
        continue;
      }
      const after = snapshot(root, task);
      if (after.inputHash !== before.snap.inputHash) {
        console.log(`UNSTABLE ${name}: its inputs changed during the run. No stamp written.`);
        printList('drift', describeDrift({ files: shorten(before.snap.files), tools: before.snap.tools }, after));
        console.log('    If the task writes these files, exclude them from "inputs" with a "!" pattern, and name them under "scratch".');
        failed++;
        continue;
      }
      if (res.differs?.length) {
        console.log(`CHANGED  ${name}: what was there before the run differs after it. No stamp written.`);
        printList('differs', res.differs.map((d) => `${d.what.padEnd(8)} ${d.path}`));
        console.log('    The trace shows no call by the task that did this. It may be a write through a mapping, a new mode');
        console.log('    or new times, or another program writing in the repo while the task ran.');
        console.log(RULE.join('\n'));
        failed++;
        continue;
      }
      if (res.trace) {
        const cov = checkCoverage(task, after.files, res.trace);
        printList('READ BUT NOT DECLARED: add to "inputs", or to "covered" if a hashed input pins them', cov.undeclared);
        printList(`${strict ? 'PROBED' : 'probed'} but absent and outside the globs: creating one could change the result unnoticed`, cov.probes);
        printList('declared but never read: narrower "inputs" would avoid needless reruns', cov.unused, 8);
        if (blocksStamp(cov, { strict })) {
          console.log(`UNCOVERED ${name}: the task passed, and its globs do not cover what it read. No stamp written.`);
          failed++;
          continue;
        }
      }
      fs.mkdirSync(stampsDir, { recursive: true });
      const stamp = {
        task: name,
        format: FORMAT,
        inputHash: after.inputHash,
        traced: Boolean(res.trace),
        ...(task.untraceable && { untraceable: true }),
        runner: RUNNER,
        passedAt: new Date().toISOString().slice(0, 10),
        seconds: Math.round(res.seconds),
        run: task.run,
        tools: after.tools,
        result: readResult(task),
        files: shorten(after.files),
      };
      fs.writeFileSync(stampPath(name), `${JSON.stringify(stamp, null, 2)}\n`);
      const how = stamp.traced ? 'traced' : stamp.untraceable ? 'untraced, as its config says it cannot be traced' : 'untraced';
      console.log(`STAMPED  ${name}  (${Object.keys(after.files).length} files, ${how}, ${stamp.seconds}s)`);
    }
    return failed ? 1 : 0;
  };

  // A task whose stamp is stale or missing cannot be audited, and that fails the audit too:
  // a hash that differs here, as when an env value is set only where stamps are written,
  // would otherwise pass with nothing rerun.
  const audit = (tasks) => {
    let lies = 0;
    let unaudited = 0;
    for (const [name, task] of tasks) {
      const { state, stamp } = stateOf(name, task);
      if (state !== 'fresh') {
        console.log(`${state.toUpperCase().padEnd(8)} ${name}  (not audited: the stamp does not match the inputs here)`);
        unaudited++;
        continue;
      }
      console.log(`AUDIT    ${name}: ${task.run}`);
      const res = execute(task, { trace: false });
      if (res.exit !== 0) {
        console.log(`DISAGREE ${name}: the stamp says pass, and the rerun exited ${res.exit}.`);
        lies++;
        continue;
      }
      const now = JSON.stringify(readResult(task));
      const then = JSON.stringify(stamp.result ?? null);
      console.log(`agree    ${name}${now !== then ? `\n    the result differs: stamped ${then}\n                        now     ${now}` : ''}`);
    }
    if (unaudited) console.log(`\n${unaudited} task(s) not audited. Each needs "stamp run", or the same env and tools as where it was stamped.`);
    return lies || unaudited ? 1 : 0;
  };

  const list = (tasks) => {
    for (const [name, task] of tasks) {
      const { state, snap, stamp } = stateOf(name, task);
      const extra = stamp ? `${stamp.traced ? 'traced' : stamp.untraceable ? 'untraceable' : 'untraced'}, passed ${stamp.passedAt}` : 'never stamped';
      console.log(`${state.padEnd(8)} ${name}  (${Object.keys(snap.files).length} files, ${extra})`);
    }
    return 0;
  };

  // Each command's flags. A flag that takes a value is written --flag=value.
  const FLAGS = {
    check: { '--require-traced': false, '--require-author': true },
    run: { '--force': false, '--no-trace': false, '--strict': false },
    audit: {},
    list: {},
  };
  const [cmd, ...rest] = argv;
  const commands = { check, run, audit, list };
  if (!Object.hasOwn(commands, cmd)) {
    console.error('usage: stamp.mjs <check|run|audit|list> [task...] [--force] [--no-trace] [--strict] [--require-traced] [--require-author=<name or email>]');
    return 2;
  }
  const flags = new Map();
  for (const a of rest.filter((x) => x.startsWith('--'))) {
    const eq = a.indexOf('=');
    const flag = eq < 0 ? a : a.slice(0, eq);
    const takesValue = FLAGS[cmd][flag];
    if (takesValue === undefined) die(`${cmd} does not take ${a}`);
    if (takesValue && (eq < 0 || eq === a.length - 1)) die(`${flag} needs a value: ${flag}=<value>`);
    if (!takesValue && eq >= 0) die(`${flag} takes no value`);
    flags.set(flag, takesValue ? a.slice(eq + 1) : true);
  }
  const names = rest.filter((a) => !a.startsWith('--'));
  const all = loadTasks(root);
  const selected = names.length === 0 ? Object.entries(all) : names.map((n) => (Object.hasOwn(all, n) ? [n, all[n]] : die(`unknown task "${n}"`)));
  return commands[cmd](selected, flags);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) die('this folder is in no git repo');
  process.exit(cli(fs.realpathSync(top.stdout.trim()), process.argv.slice(2)));
}
