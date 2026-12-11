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
        const entry = { kind, dev: st.dev, ino: st.ino, mode: st.mode, size: st.size, mtime: st.mtimeNs, ctime: st.ctimeNs, nlink: st.nlink };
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
 * count, so a write, a new mode, a hard link and a move away and back all show. One that
 * differs only by how many names it has is `linked`: another name for it came or went, in
 * the repo or outside it, and nothing wrote it. A folder's times change when a name is added
 * to it, so a folder is held only to being the same folder.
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
    else if (kind !== 'd') {
      const rest = st.size === was.size && st.mtimeNs === was.mtime && st.mode === was.mode;
      if (rest && st.nlink !== was.nlink) out.push({ path: rel, what: 'linked' });
      else if (!rest || st.ctimeNs !== was.ctime) out.push({ path: rel, what: 'changed' });
    }
  }
  return out;
}

/**
 * The places a task may change, from its scratch globs, `before`, the tree from before the
 * run, and `files`, paths that are scratch whatever the globs say, as the result file is.
 * `has` says whether a path is in one. A folder is in one when a glob takes everything under
 * it, so `tmp/**` takes `tmp` too and `tmp/*` does not, and when nothing it held before the
 * run is left out, as a "!" pattern leaves a path out of every glob.
 * `areas` gives the globs a path is in, each with the files it `holds`.
 */
export function scratchOf(globs = [], before = new Map(), files = []) {
  const plain = globs.map((g) => g.replace(/^(!?)(?:\.\/)+/, '$1'));
  const not = plain.filter((g) => g.startsWith('!')).map((g) => globToRe(g.slice(1)));
  const out = (f) => not.some((r) => r.test(f));
  // Names no glob spells out, one, two and three folders down: a glob that takes all three
  // under a folder takes whatever the folder may hold.
  const under = ['\u0001', '\u0001/\u0002', '\u0001/\u0002/\u0003'];
  const areas = plain.filter((g) => !g.startsWith('!')).map((g) => {
    const re = globToRe(g);
    const folder = (f) => (before.get(f)?.kind ?? 'd') === 'd' && under.every((u) => re.test(`${f}/${u}`));
    return { within: (f) => !out(f) && (re.test(f) || folder(f)), holds: (f) => re.test(f) && !out(f) };
  });
  for (const file of files) areas.push({ within: (f) => f === file, holds: (f) => f === file });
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

// The strace `run` puts on a task. fchdir moves a process and is in neither class of calls.
// strace does not show a file opened through io_uring, so the task is told the kernel has
// none: setting one up fails with ENOSYS, and a program falls back to plain calls.
export const STRACE = ['-f', '-qq', '-y', '-e', 'trace=%file,%process,fchdir,io_uring_setup', '-e', 'inject=io_uring_setup:error=ENOSYS'];

export function straceAvailable() {
  if (process.platform !== 'linux') return false;
  return spawnSync('strace', [...STRACE, '-o', os.devNull, 'true']).status === 0;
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

// A name the task brought in from outside the repo, which the trace did not see made. A hard
// link is a file or a link. A renamed name may be a folder too.
class Outside {
  constructor(hard) {
    this.hard = hard;
  }
}
const OWN = Symbol('no name, in a folder the task made');
const FOREIGN = Symbol('a name not known, in a folder from outside the repo');
// Where a name leads depends on the process that asks.
const SYSTEM = /^\/(?:proc|sys|dev)(?:\/|$)/;

/**
 * Reads the text of an strace log, made with the STRACE arguments, against `before`, the tree
 * scanTree gave before the task ran. Returns repo-relative paths: `reads` (files and links
 * from before the run that the task read), `writes` (names the task made), and `probes`
 * (paths it looked for that were not there), with a count of opens that left the repo.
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
 *   under the name the task's renames have given it since.
 * - A name neither `before` nor the trace accounts for is one outside the repo, or one the
 *   task brought in from there. `look` says what stands at such a path once the run is over:
 *   { kind: 'l', link }, { kind: 'd' }, { kind: 'f' }, or null for nothing. That holds for
 *   the time of the call only while no call takes the name away, so a call that removes,
 *   renames or replaces a name the walk looked at is refused as `unfollowed`. With no `look`,
 *   a call that passes a name renamed into the repo is refused the same way.
 * - An exec runs a script by the program its first line names, and a program by the loader
 *   it asks for, with no call the trace shows. `runs` gives that path for a file, or null.
 * - Where the walk cannot be trusted, the call is refused as `unfollowed` too: an open whose
 *   walk ends somewhere other than the descriptor's path, and a read of, an exec of or a
 *   chdir to a repo path that was not there before the run and that the trace does not show
 *   the task making, as a program that is not traced leaves. A path that ends outside the
 *   repo, or under .git, .stamps or scratch, is not held to this.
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
  const area = options.area ?? scratchOf(scratch, before, result ? [path.posix.normalize(result)] : []);
  const toRel = (abs) => {
    if (abs === root) return '';
    if (!abs.startsWith(`${root}/`)) return null;
    return abs.slice(root.length + 1);
  };
  const exempt = (rel) => ALWAYS_IGNORED(rel) || area.has(rel);
  // Whether `rel` names something from before the run that the task may not change.
  const held = (rel) => Boolean(rel) && before.has(rel) && !exempt(rel);

  // The calls the parser acts on, read from the text once. A fork is put where it starts,
  // not where it returns: strace can print a child's first calls between the two. So is a
  // call that makes a name, which another process can use before the call is printed as done.
  const calls = [];
  const pending = new Map();
  const makes = (sys, args) => Boolean(MKDIR[sys] || RENAME[sys]) || sys === 'creat' || (OPEN.has(sys) && /\bO_CREAT\b/.test(args));
  for (const raw of text.split('\n')) {
    const m = raw.match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = m[1];
    let rest = m[2];
    let slot = null;
    let from;
    // An exec by a thread that is not the first ends under the first thread's id.
    const changed = rest.match(/^(.*) <pid changed to (\d+) \.\.\.>$/);
    if (changed) {
      pending.set(changed[2], { text: changed[1], slot: null, from: pid });
      continue;
    }
    if (rest.endsWith(UNFINISHED)) {
      const sys = rest.match(/^\w+/)?.[0];
      if (FORK.has(sys) || makes(sys, rest)) calls.push((slot = { pid }));
      pending.set(pid, { text: rest.slice(0, -UNFINISHED.length), slot });
      continue;
    }
    const resumed = rest.match(/^<\.\.\. \w+ resumed>(.*)$/);
    if (resumed) {
      const begun = pending.get(pid);
      rest = (begun?.text ?? '') + resumed[1];
      slot = begun?.slot ?? null;
      from = begun?.from;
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
    const read = { pid, sys, ok, errno, args: splitArgs(argText), fd: fd === undefined ? null : unescapeStrace(fd), from };
    if (slot) Object.assign(slot, read);
    else calls.push(read);
  }

  // The folder each process is in. Processes that share it hold the same cell. A rename of a
  // folder moves the processes in it: `moves` lists the renames, and a cell takes those it
  // has not yet `seen` when it is next asked for. `now` is the process whose call is being read.
  let now = null;
  const cwd = new Map();
  const moves = [];
  const cell = (pid) => {
    let c = cwd.get(pid);
    if (!c) cwd.set(pid, (c = { dir: root, seen: moves.length }));
    for (; c.seen < moves.length; c.seen++) {
      const to = moves[c.seen].find(([a]) => c.dir === a || c.dir.startsWith(`${a}/`));
      if (to) c.dir = to[1] + c.dir.slice(to[0].length);
    }
    return c;
  };
  const reads = new Set();
  const writes = new Set();
  const probes = new Set();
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
  const parts = (abs) => abs.split('/').filter(Boolean);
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
  // What `look` found at each name asked of it, and the names the reading rests on: each with
  // the kind found, and whether a call that passed needed it there. `above` holds the folders
  // over those.
  const looked = new Map();
  const relied = new Map();
  const above = new Set();
  const set = (abs, v) => {
    const ps = parts(abs);
    let node = made;
    for (const p of ps.slice(0, -1)) {
      let next = node.get(p);
      if (next instanceof Outside) return;
      if (!(next instanceof Map)) node.set(p, (next = new Map()));
      node = next;
    }
    node.set(ps.at(-1), v);
  };
  // A name a call makes is known from then on by the trace, whatever a look found there.
  const put = (abs, v) => {
    if (v === undefined) return;
    set(abs, v);
    relied.delete(abs);
  };
  for (const [rel, was] of before) if (was.kind === 'l' && exempt(rel)) put(`${root}/${rel}`, was.link);
  const rely = (way, ok) => {
    for (const [abs, last] of way.looked) {
      // The last name of a failing call's path may be one that was not there.
      if (last && !ok) continue;
      let r = relied.get(abs);
      if (!r) relied.set(abs, (r = { kind: looked.get(abs)?.kind ?? null, ok: false }));
      if (!ok || r.ok) continue;
      r.ok = true;
      for (let d = path.posix.dirname(abs); d !== '/' && !above.has(d); d = path.posix.dirname(d)) above.add(d);
    }
  };
  // Takes the name at `abs` away, for a call that removes it ('file' or 'dir'), renames it
  // ('from') or puts another name over it ('onto'). A name the reading rests on is then not
  // what the look after the run found. A folder that rmdir removed was a folder, as every
  // look but one that found a link took it to be. A rename onto a name says nothing was
  // there, so it counts only where a call that passed needed the name.
  const take = (abs, sys, how) => {
    const r = relied.get(abs);
    const spoiled = how === 'dir' ? r?.kind === 'l' : how === 'onto' ? r?.ok : Boolean(r) || above.has(abs);
    if (spoiled) refuse('unfollowed', toRel(abs) || abs, sys);
    drop(abs);
  };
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
   * `last` is set, and looked at, where the trace does not account for it, only when `deep`
   * is: a call that returns a file says where it ended. Returns the path as `abs`, the links
   * from before the run it crossed as `crossed`, the links under scratch it crossed as
   * `scratch`, and the names it looked at as `looked`, each with whether it was the last.
   * `unsure` says it passed a name from outside the repo that no look vouches for, and
   * `astray` that a `..` came after one, which no descriptor's path can vouch for.
   */
  const walk = (from, p, last = true, deep = last) => {
    const way = { abs: '', crossed: [], scratch: [], looked: [], unsure: false, astray: false };
    // /proc/<pid>/cwd and /proc/<pid>/root are links to the folder a process is in and to the
    // file system's root. `self` and `thread-self` are the process making the call.
    const procLink = (who, name) => {
      const at = who === 'self' || who === 'thread-self' ? cell(now) : cwd.has(who) ? cell(who) : null;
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
      const end = todo.length === 0;
      if (end && !last) break;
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
        const got = seek(abs);
        if (typeof got === 'string') {
          link = got;
          if (rel && area.has(rel)) way.scratch.push(rel);
        } else if (got instanceof Map ? foreign.has(got) || (rel === null && !own.has(got)) : got instanceof Outside || got === FOREIGN || (rel === null && got !== OWN && !SYSTEM.test(abs))) {
          // A name neither the tree from before the run nor the trace accounts for.
          if (end && !deep) continue;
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
  const probe = (way) => {
    const rel = toRel(way.abs);
    if (rel && !exempt(rel) && !before.has(rel)) probes.add(rel);
  };
  // The names hard linked in from outside the repo that the task read.
  const used = new Set();
  const alias = (abs) => {
    const got = seek(abs);
    if (got instanceof Outside && got.hard) used.add(got);
  };

  for (const { pid, sys, ok, errno, args, child, shares, fd, from } of calls) {
    if (refused) break;
    now = pid;
    if (from) cwd.set(pid, cell(from));
    if (!sys) {
      if (child) cwd.set(child, shares ? cell(pid) : { dir: cell(pid).dir, seen: moves.length });
      continue;
    }
    const isExec = sys === 'execve' || sys === 'execveat';
    const isReadlink = sys === 'readlink' || sys === 'readlinkat';
    const str = (i) => {
      const q = args[i]?.match(/^"((?:[^"\\]|\\.)*)"$/);
      return q ? unescapeStrace(q[1]) : null;
    };
    // A directory descriptor is AT_FDCWD</cwd> or fd</dir> under strace -y, with "(deleted)"
    // after it where the folder's name is gone. What it prints for AT_FDCWD is where the
    // process is, as the kernel has it, whatever was read before. There the kernel puts
    // " (deleted)" in the name itself.
    const dirOf = (i) => {
      const d = i < 0 ? null : args[i]?.match(/^(AT_FDCWD|\d+)<(.*)>(?:\(deleted\))?$/);
      if (!d) return cell(pid).dir;
      let dir = unescapeStrace(d[2]);
      if (d[1] === 'AT_FDCWD') {
        if (dir.endsWith(' (deleted)') && !before.has(toRel(dir) ?? '')) dir = dir.slice(0, -' (deleted)'.length);
        cell(pid).dir = dir;
      }
      return dir;
    };
    // A call that prints no descriptor went where the walk says, unless the walk passed a
    // name that may be a link no look vouches for.
    const blind = (way, rel) => {
      if (way.unsure) refuse('unfollowed', rel ?? way.abs, sys);
      return way.unsure;
    };

    if (sys === 'fchdir') {
      const d = args[0]?.match(/^\d+<(.*)>(?:\(deleted\))?$/);
      if (ok && d) cell(pid).dir = unescapeStrace(d[1]);
      continue;
    }

    if (RENAME[sys]) {
      if (!ok) continue;
      const [[fromDir, fromPath], [toDir, toPath]] = RENAME[sys];
      const source = str(fromPath);
      const to = str(toPath);
      if (!source || !to) continue;
      // Each call acts on the name itself, not on a link it names.
      const toWay = walk(dirOf(toDir), to, false);
      rely(toWay, true);
      const dst = toWay.abs;
      const dstRel = toRel(dst);
      if (blind(toWay, dstRel)) continue;
      if (sys.startsWith('symlink')) {
        drop(dst);
        put(dst, source);
        if (dstRel) writes.add(dstRel);
        continue;
      }
      const fromWay = walk(dirOf(fromDir), source, sys === 'linkat' && /\bAT_SYMLINK_FOLLOW\b/.test(args[4] ?? ''));
      rely(fromWay, true);
      const src = fromWay.abs;
      const srcRel = toRel(src);
      if (blind(fromWay, srcRel)) continue;
      // A rename of a name onto itself does nothing.
      if (src === dst) continue;
      // Out of scratch, to a place where a read counts or where the name could come out again
      // unseen, as it could from under .git.
      const leaves = (a, b) => Boolean(a) && area.has(a) && !ALWAYS_IGNORED(a) && !(b && area.has(b));
      // What moves with the name at `abs`: the links kept at it and under it. A name the
      // trace accounts for stays known, in the repo or out of it. Any other is from outside.
      const brought = (abs, rel, toRepo, hard) => {
        const got = seek(abs);
        if (got === FOREIGN || (rel === null && (got === undefined || (got instanceof Map && !own.has(got))))) return new Outside(hard);
        if (got instanceof Map && !foreign.has(got)) own.add(got);
        return got === OWN || got === undefined ? (toRepo ? undefined : known()) : got;
      };
      if (sys.startsWith('link')) {
        if (held(srcRel)) refuse('hard linked', srcRel, sys);
        else if (leaves(srcRel, dstRel)) refuse('moved out', srcRel, sys);
        else {
          const v = brought(src, srcRel, dstRel !== null, true);
          if (!(v instanceof Map)) put(dst, v);
          if (dstRel) writes.add(dstRel);
          joins(srcRel, dstRel);
        }
        continue;
      }
      // RENAME_EXCHANGE swaps the two names, so it moves what is at each.
      const swap = sys === 'renameat2' && /\bRENAME_EXCHANGE\b/.test(args[4] ?? '');
      // The repo's own folder, or one above it.
      const holdsRepo = (abs) => abs === root || root.startsWith(`${abs}/`);
      if (holdsRepo(src) || holdsRepo(dst)) refuse('renamed', '.', sys);
      else if (held(srcRel)) refuse('renamed', srcRel, sys);
      else if (held(dstRel)) refuse(swap ? 'renamed' : 'replaced', dstRel, sys);
      else if (leaves(srcRel, dstRel)) refuse('moved out', srcRel, sys);
      else if (swap && leaves(dstRel, srcRel)) refuse('moved out', dstRel, sys);
      else {
        const a = brought(src, srcRel, dstRel !== null, false);
        const b = swap ? brought(dst, dstRel, srcRel !== null, false) : undefined;
        take(src, sys, 'from');
        take(dst, sys, swap ? 'from' : 'onto');
        put(dst, a);
        if (swap) put(src, b);
        moves.push(swap ? [[src, dst], [dst, src]] : [[src, dst]]);
        for (const r of [srcRel, dstRel]) if (r && area.has(r)) stale.add(r);
        if (dstRel) writes.add(dstRel);
        if (swap && srcRel) writes.add(srcRel);
        joins(srcRel, dstRel);
        if (swap) joins(dstRel, srcRel);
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
      rely(way, true);
      const rel = toRel(way.abs);
      if (blind(way, rel)) continue;
      if (MKDIR[sys]) {
        if (rel) writes.add(rel);
        const got = seek(way.abs);
        if (got === FOREIGN || (got === undefined && rel === null)) put(way.abs, known());
      } else if (held(rel)) refuse('removed', rel, sys);
      else {
        take(way.abs, sys, sys === 'rmdir' || /\bAT_REMOVEDIR\b/.test(args[2] ?? '') ? 'dir' : 'file');
        if (rel && area.has(rel)) stale.add(rel);
      }
      continue;
    }

    // An *at call starts with a directory descriptor, and the path follows it.
    const isAt = /^(?:AT_FDCWD|-?\d+)(?:<.*>)?(?:\(deleted\))?$/.test(args[0]);
    const p = str(isAt ? 1 : 0);
    if (!p) continue;
    // An open's flags are their own argument, after the path. Text in the path is not a flag.
    const flags = !OPEN.has(sys) ? '' : sys === 'creat' ? 'O_WRONLY|O_CREAT|O_TRUNC' : (args[isAt ? 2 : 1] ?? '');
    const has = (f) => new RegExp(`\\bO_${f}\\b`).test(flags);
    // readlink reads the link it names, and so does an open with O_NOFOLLOW. Every other
    // call here goes through it. A call that passed and returns a file needs no look at the
    // last name of its path.
    const way = walk(dirOf(isAt ? 0 : -1), p, !isReadlink && !has('NOFOLLOW'), !ok || isExec || sys === 'chdir');
    rely(way, ok);
    const rel = toRel(way.abs);
    // A repo path a call found something at. Where nothing was there before the run and the
    // trace shows the task making nothing there, a call the trace did not show put it there,
    // as the work of a process that is not traced does. Under scratch any name may stand.
    const lost = (at = rel) => {
      if (at === null || at === '' || exempt(at) || before.has(at) || mine(at)) return false;
      refuse('unfollowed', at, sys);
      return true;
    };

    if (sys === 'chdir') {
      if (!ok) {
        if (errno === 'ENOENT') probe(way);
      } else if (!blind(way, rel) && !lost()) {
        cell(pid).dir = way.abs;
        readWay(way);
      }
    } else if (isReadlink) {
      if (ok) {
        if (blind(way, rel) || lost()) continue;
        readWay(way);
        if (held(rel) && before.get(rel).kind === 'l') reads.add(rel);
        else if (rel && area.has(rel)) scratchRead(rel);
      } else if (errno === 'ENOENT') probe(way);
    } else if (isExec) {
      if (!ok) {
        if (errno === 'ENOENT') probe(way);
        continue;
      }
      // The file the call names, then the program the kernel runs it with, and that one's.
      for (let at = way, depth = 0; at && depth < 6; depth++) {
        const file = toRel(at.abs);
        if (blind(at, file) || lost(file)) break;
        readWay(at);
        if (file !== null) readFile(file);
        else if (depth === 0) external++;
        alias(at.abs);
        const loader = runs(at.abs);
        at = loader ? walk(cell(pid).dir, loader) : null;
        if (at) rely(at, true);
      }
    } else if (OPEN.has(sys)) {
      // O_TMPFILE names a folder and makes an unnamed file in it: a write that reads nothing.
      if (has('TMPFILE')) continue;
      const writeIntent = ['WRONLY', 'RDWR', 'CREAT', 'TRUNC', 'APPEND'].some(has);
      if (!ok) {
        if (errno === 'ENOENT' && !writeIntent) probe(way);
        continue;
      }
      // The file is the one the kernel reached. Where strace prints no path for it, the walk's.
      // An older strace adds " (deleted)" to the path where the name was gone when it looked.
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
      if (!has('CREAT') && (folder || readIntent) && lost(at)) continue;
      // A link crossed on the way to a folder, or to a file read, is read. One crossed only to
      // write a file is not: where the output went is the task's own business.
      if (folder || readIntent) readWay(way);
      if (has('CREAT')) {
        // What the kernel reached is a file and no link. With O_EXCL the name the call gave is
        // the one it made, whatever the way there. Outside the repo, and under a folder from
        // outside it, that is kept, should the name move later.
        for (const name of has('EXCL') ? [way.abs, reached] : [reached]) {
          const got = seek(name);
          if (got === FOREIGN || (got === undefined && toRel(name) === null)) put(name, known());
        }
      }
      if (at === null) external++;
      if (folder || !at || ALWAYS_IGNORED(at)) continue;
      if (readIntent) alias(reached);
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
  return { reads, writes, probes, external, refused, aliases: aliases.sort(), aliasLost: found.size < used.size };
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
    // Where this command's own output goes to a file in the repo, the run writes it.
    const output = [1, 2].flatMap((fd) => {
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        return st.isFile() ? [`${st.dev}:${st.ino}`] : [];
      } catch {
        return [];
      }
    });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
    const log = path.join(tmp, 'trace.log');
    const r = spawnSync('strace', [...STRACE, '-o', log, 'sh', '-c', task.run], { cwd: root, env, stdio: 'inherit' });
    const done = { exit: r.status ?? 1, seconds: (Date.now() - started) / 1000 };
    let text;
    try {
      text = fs.readFileSync(log, 'utf8');
    } catch (e) {
      // The task removed the log, or it is longer than a string can be.
      return { ...done, untraced: e.code ?? e.message };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const area = scratchOf(task.scratch, before, task.result ? [path.posix.normalize(task.result)] : []);
    const ran = new Map();
    const runs = (abs) => {
      if (!ran.has(abs)) ran.set(abs, runsWith(abs));
      return ran.get(abs);
    };
    const parsed = parseTrace(text, root, before, { area, look: lookAt, runs });
    if (parsed.refused) return { ...done, trace: parsed, differs: [] };
    const id = (st) => `${st.dev}:${st.ino}`;
    let differs = changedSince(root, before, (rel) => area.has(rel) || output.includes(id(before.get(rel))));
    // A file that only gained or lost a name was not written. Where the task read a name it
    // hard linked in from outside the repo, the file from before the run with that name's
    // inode is the one it read. A name that is gone cannot be matched, so the files stay listed.
    if (!parsed.aliasLost) {
      const names = new Set();
      for (const alias of parsed.aliases) {
        try {
          names.add(id(fs.lstatSync(path.join(root, alias), { bigint: true })));
        } catch {
          names.add(null);
        }
      }
      if (!names.has(null)) {
        for (const d of differs) if (d.what === 'linked' && names.has(id(before.get(d.path)))) parsed.reads.add(d.path);
        differs = differs.filter((d) => d.what !== 'linked');
      }
    }
    return { ...done, trace: parsed, differs };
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
      if (res.untraced) {
        console.log(`UNTRACED ${name}: the trace of the run could not be read (${res.untraced}). No stamp written.`);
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
          console.log('    The call used or changed a name that neither the tree from before the run nor the trace accounts');
          console.log('    for: one outside the repo or brought in from there that the task then removed, renamed or replaced,');
          console.log('    or one in the repo that a program outside the trace made. What the task read is not known.');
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
        console.log('    or new times, another name for the file that the task made and removed, or another program writing');
        console.log('    in the repo while the task ran.');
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
