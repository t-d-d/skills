#!/usr/bin/env node
// stamp.mjs: record a slow check's passing result in git, and rerun the check only when its
// input files change.
//
//   check  [task...] [--require-traced] [--require-author=<name or email>]
//                                  Do the committed stamps still match the inputs? Cheap.
//   run    [task...] [--force] [--no-trace] [--strict]
//                                  Run stale tasks under a file-access trace, check that the
//                                  declared globs cover what was read, and write stamps.
//                                  --strict refuses --no-trace.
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
export const FORMAT = 5;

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
    for (const key of ['inputs', 'covered', 'env', 'tools']) {
      const v = t[key];
      if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
        die(`task "${name}": "${key}" must be a list of strings`);
      }
    }
    if (t.result !== undefined && typeof t.result !== 'string') die(`task "${name}": "result" must be a path`);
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
    env: task.env ?? [],
    tools: task.tools ?? [],
    result: task.result ?? null,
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

// ---------- tracing ----------

export function straceAvailable() {
  if (process.platform !== 'linux') return false;
  return spawnSync('strace', ['-f', '-qq', '-e', 'trace=execve', '-o', os.devNull, 'true']).status === 0;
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
const UNFINISHED = '<unfinished ...>';
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** Decodes a string as strace prints it. A byte it will not show as itself is a C escape: é is \303\251. */
export function unescapeStrace(s) {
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

/**
 * Reads the text of an `strace -f -y -e trace=%file,%process` log. Returns repo-relative
 * paths: reads (opened for reading, and not written by the task first), writes, and probes
 * (paths the task looked for that were not there), with a count of paths outside the repo.
 *
 * A read-write open of a file the task has not written is a read too, unless it truncates
 * the file or creates it. An open with O_CREAT and without O_EXCL may find the file there or
 * not, so `existed` says which paths were there before the run. Without it, every one was.
 *
 * A file renamed, linked or symlinked is followed: a read of the new name is a read of the
 * old one, so a file the task wrote and renamed is still its own output. A file moved away
 * and back is the file it was. An O_TMPFILE open reads nothing.
 *
 * A symlink inside the repo is followed too, as the files stand when the log is read. A read
 * through it is a read of the link and of the file it reaches, whether the link is the file
 * itself or a folder on the way. When the link leads out of the repo, only the link is a read.
 * A link the task makes, at a path that was not there before the run, is not followed by a
 * call that comes before the task makes it: that call named the path as it stood then. The
 * path a read reaches through links is looked up again among the task's renames and links.
 *
 * `notYet`, given to resolveLinks, names the paths whose symlink on disk is not to be followed.
 */
export function resolveLinks(root, rel, { notYet = () => false } = {}) {
  const links = [];
  let parts = rel.split('/');
  let done = [];
  for (let hops = 0; parts.length > 0; ) {
    const cur = [...done, parts[0]].join('/');
    let text = null;
    try {
      if (!notYet(cur) && fs.lstatSync(path.join(root, cur)).isSymbolicLink()) text = fs.readlinkSync(path.join(root, cur));
    } catch {
      // absent: the rest of the path is taken as written
    }
    if (text === null || ++hops > 40) {
      done.push(parts.shift());
      continue;
    }
    links.push(cur);
    const abs = path.posix.resolve(root, ...done, text, ...parts.slice(1));
    if (abs !== root && !abs.startsWith(`${root}/`)) return { path: null, links };
    parts = abs === root ? [] : abs.slice(root.length + 1).split('/');
    done = [];
  }
  return { path: done.join('/'), links };
}

export function parseTrace(text, root, { existed = () => true } = {}) {
  const cwd = new Map();
  const pending = new Map();
  const reads = new Set();
  const writes = new Set();
  const probes = new Set();
  const aliases = new Map(); // a new name -> the repo path it holds, or null when outside the repo
  let external = 0;
  // The calls are read in two passes. The first turns each line into a step; the second runs
  // the steps in order. So a step knows the symlinks the task makes later on.
  const steps = [];
  const firstLink = new Map(); // a path the task makes a symlink at -> the step that first makes it
  let now = 0;
  const notYet = (rel) => firstLink.has(rel) && firstLink.get(rel) > now && !existed(rel);

  const toRel = (abs) => {
    if (abs === root) return '';
    if (!abs.startsWith(`${root}/`)) return null;
    return abs.slice(root.length + 1);
  };
  // The file a read of `rel` reaches, following renames and links. Null when it is outside the repo.
  const target = (rel) => {
    for (let hops = 0; aliases.has(rel) && hops < 40; hops++) rel = aliases.get(rel);
    return rel;
  };
  const add = (f) => {
    if (!writes.has(f) && !ALWAYS_IGNORED(f)) reads.add(f);
  };
  const read = (rel) => {
    let t = target(rel);
    for (let hops = 0; t !== null && hops < 40; hops++) {
      const r = resolveLinks(root, t, { notYet });
      for (const l of r.links) add(l);
      if (r.path === null) {
        external++;
        return;
      }
      // The path reached through links may be one the task renamed or linked: look it up again.
      if (r.path === t || target(r.path) === r.path) {
        t = r.path;
        break;
      }
      t = target(r.path);
    }
    if (t !== null && t !== '') add(t);
  };
  // Where a write or a probe lands, through any symlink on the way.
  const real = (rel) => resolveLinks(root, rel, { notYet }).path;
  const probe = (rel) => {
    const at = real(rel);
    if (at === null) external++;
    else if (at !== '' && !ALWAYS_IGNORED(at)) probes.add(at);
  };

  for (const raw of text.split('\n')) {
    const m = raw.match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = m[1];
    let rest = m[2];
    if (rest.endsWith(UNFINISHED)) {
      pending.set(pid, rest.slice(0, -UNFINISHED.length));
      continue;
    }
    const resumed = rest.match(/^<\.\.\. \w+ resumed>(.*)$/);
    if (resumed) {
      rest = (pending.get(pid) ?? '') + resumed[1];
      pending.delete(pid);
    }
    const call = rest.match(/^(\w+)\((.*)\)\s+= (-?\d+|\?)(?:<[^>]*>)?(?: (\w+))?/);
    if (!call) continue;
    const [, sys, argText, ret, errno] = call;
    const ok = ret !== '?' && Number(ret) >= 0;

    if (FORK.has(sys)) {
      if (ok && Number(ret) > 0) cwd.set(ret, cwd.get(pid) ?? root);
      continue;
    }
    const isExec = sys === 'execve' || sys === 'execveat';
    if (!OPEN.has(sys) && !PROBE.has(sys) && !isExec && sys !== 'chdir' && !RENAME[sys]) continue;

    const args = splitArgs(argText);
    const str = (i) => {
      const q = args[i]?.match(/^"((?:[^"\\]|\\.)*)"$/);
      return q ? unescapeStrace(q[1]) : null;
    };
    // A directory descriptor is AT_FDCWD</cwd> or fd</dir> under strace -y.
    const dirOf = (i) => {
      const d = i < 0 ? null : args[i]?.match(/^(?:AT_FDCWD|\d+)<(.*)>$/);
      return d ? unescapeStrace(d[1]) : (cwd.get(pid) ?? root);
    };

    if (RENAME[sys]) {
      if (!ok) continue;
      const [[fromDir, fromPath], [toDir, toPath]] = RENAME[sys];
      const from = str(fromPath);
      const to = str(toPath);
      if (!from || !to) continue;
      const toAbs = path.posix.resolve(dirOf(toDir), to);
      const toRelPath = toRel(toAbs);
      if (toRelPath === null || toRelPath === '' || ALWAYS_IGNORED(toRelPath)) continue;
      // A symlink's target is relative to the folder the link is in.
      const fromAbs = sys.startsWith('symlink')
        ? path.posix.resolve(path.posix.dirname(toAbs), from)
        : path.posix.resolve(dirOf(fromDir), from);
      const fromRel = toRel(fromAbs);
      if (sys.startsWith('symlink') && !firstLink.has(toRelPath)) firstLink.set(toRelPath, steps.length);
      steps.push(() => {
        const held = fromRel === null ? null : target(fromRel);
        // A file moved away and back holds what it held before, so a read of it is still a read.
        if (held === toRelPath) aliases.delete(toRelPath);
        else {
          aliases.set(toRelPath, held);
          writes.add(toRelPath);
        }
      });
      continue;
    }

    // An *at call starts with a directory descriptor, and the path follows it.
    const isAt = /^(?:AT_FDCWD|-?\d+)(?:<.*>)?$/.test(args[0]);
    const p = str(isAt ? 1 : 0);
    if (!p) continue;
    const abs = path.posix.resolve(dirOf(isAt ? 0 : -1), p);

    if (sys === 'chdir') {
      if (ok) cwd.set(pid, abs);
      continue;
    }
    const rel = toRel(abs);
    if (rel === null) {
      external++;
      continue;
    }
    if (rel === '' || ALWAYS_IGNORED(rel)) continue;

    if (isExec) {
      if (ok) steps.push(() => read(rel));
    } else if (OPEN.has(sys)) {
      // The flags are their own argument, after the path. Text in the path is not a flag.
      const flags = sys === 'creat' ? 'O_WRONLY|O_CREAT|O_TRUNC' : (args[isAt ? 2 : 1] ?? '');
      const has = (f) => new RegExp(`\\bO_${f}\\b`).test(flags);
      // O_TMPFILE names a folder and makes an unnamed file in it: a write that reads nothing.
      if (has('TMPFILE')) continue;
      const writeIntent = ['WRONLY', 'RDWR', 'CREAT', 'TRUNC', 'APPEND'].some(has);
      if (ok && has('DIRECTORY')) continue;
      steps.push(() => {
        if (ok) {
          const readIntent = !has('WRONLY') && !has('TRUNC') && !(has('CREAT') && has('EXCL'));
          // A read-write open with O_CREAT reads what was there only if something was.
          const at = real(rel);
          if (readIntent && (!has('CREAT') || writes.has(target(rel)) || writes.has(at) || existed(at ?? rel))) read(rel);
          if (writeIntent) {
            writes.add(rel);
            if (at !== null && at !== rel) writes.add(at);
            if (has('TRUNC')) aliases.delete(rel);
          }
        } else if (errno === 'ENOENT' && !writeIntent) probe(rel);
      });
    } else if (errno === 'ENOENT') steps.push(() => probe(rel));
  }
  for (now = 0; now < steps.length; now++) steps[now]();
  for (const w of writes) probes.delete(w);
  return { reads, writes, probes, external };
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
    if (!trace) {
      const r = spawnSync(task.run, { cwd: root, shell: true, stdio: 'inherit' });
      return { exit: r.status ?? 1, seconds: (Date.now() - started) / 1000, trace: null };
    }
    // The files there before the run, so a read-write open that creates a file is no read.
    const before = new Set(repoFiles(root));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
    const log = path.join(tmp, 'trace.log');
    const r = spawnSync('strace', ['-f', '-qq', '-y', '-e', 'trace=%file,%process', '-o', log, 'sh', '-c', task.run], {
      cwd: root,
      stdio: 'inherit',
    });
    const parsed = parseTrace(fs.readFileSync(log, 'utf8'), root, { existed: (f) => before.has(f) });
    fs.rmSync(tmp, { recursive: true, force: true });
    return { exit: r.status ?? 1, seconds: (Date.now() - started) / 1000, trace: parsed };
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
      if (state === 'fresh' && flags.has('--require-traced') && !stamp.traced) {
        console.log(`UNTRACED ${name}  (the stamp was written without a file-access trace)`);
        bad++;
      } else if (authorProblem) {
        console.log(`UNTRUSTED ${name}  (${authorProblem})`);
        bad++;
      } else if (state === 'fresh') {
        console.log(`fresh    ${name}  (${Object.keys(snap.files).length} files, passed ${stamp.passedAt})`);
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
    const canTrace = !flags.has('--no-trace') && straceAvailable();
    if (!canTrace && !flags.has('--no-trace')) {
      const msg = 'strace is unavailable (it needs Linux with ptrace allowed)';
      if (strict) die(`${msg}, and --strict refuses to stamp an untraced run`);
      console.log(`note: ${msg}. Stamps will be marked untraced.\n`);
    }
    let failed = 0;
    for (const [name, task] of tasks) {
      const before = stateOf(name, task);
      // Rerun a fresh stamp when this environment can vouch for more than the one that wrote
      // it: it can trace and the stamp is untraced, or it is a named runner (STAMP_RUNNER,
      // set in CI) and another runner wrote the stamp.
      const upgrade =
        before.state === 'fresh' &&
        ((canTrace && !before.stamp.traced) || (RUNNER !== 'local' && before.stamp.runner !== RUNNER));
      if (before.state === 'fresh' && !upgrade && !flags.has('--force')) {
        console.log(`fresh    ${name}  (skipped)`);
        continue;
      }
      console.log(`RUN      ${name}: ${task.run}`);
      const res = execute(task, { trace: canTrace });
      if (res.exit !== 0) {
        console.log(`FAILED   ${name}  (exit ${res.exit}). No stamp written.`);
        failed++;
        continue;
      }
      const after = snapshot(root, task);
      if (after.inputHash !== before.snap.inputHash) {
        console.log(`UNSTABLE ${name}: its inputs changed during the run. No stamp written.`);
        printList('drift', describeDrift({ files: shorten(before.snap.files), tools: before.snap.tools }, after));
        console.log('    If the task writes these files, exclude them from "inputs" with a "!" pattern.');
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
        runner: RUNNER,
        passedAt: new Date().toISOString().slice(0, 10),
        seconds: Math.round(res.seconds),
        run: task.run,
        tools: after.tools,
        result: readResult(task),
        files: shorten(after.files),
      };
      fs.writeFileSync(stampPath(name), `${JSON.stringify(stamp, null, 2)}\n`);
      console.log(`STAMPED  ${name}  (${Object.keys(after.files).length} files, ${stamp.traced ? 'traced' : 'untraced'}, ${stamp.seconds}s)`);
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
      const extra = stamp ? `${stamp.traced ? 'traced' : 'untraced'}, passed ${stamp.passedAt}` : 'never stamped';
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
