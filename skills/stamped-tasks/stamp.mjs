#!/usr/bin/env node
// stamp.mjs: record a slow command's passing result in git, and rerun the command only when
// its input files change. The command is a check, or a build whose outputs the repo commits.
//
//   check  [task...] [--require-traced] [--require-author=<name or email>]
//                                  Do the committed stamps still match the inputs, and the
//                                  committed outputs still match the stamps? Cheap.
//   run    [task...] [--force] [--no-trace] [--strict]
//                                  Run stale tasks under a file-access trace, check that the
//                                  declared globs cover what was read and written, and write
//                                  stamps. --strict refuses --no-trace.
//   audit  [task...]               Rerun fresh tasks and write no stamp. Fail if a stamp says
//                                  pass and the rerun fails, or the rerun writes an output
//                                  that differs from the stamped one, or a task's stamp is
//                                  stale or missing, so it could not be audited. A result
//                                  that differs from the stamped one is printed and does not
//                                  fail.
//   list                           Show each task's state.
//   outputs [task...] [--nul]      Print each path the "outputs" of the fresh tasks match, one
//                                  a line, for a workflow to commit beside the stamps.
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
export const FORMAT = 8;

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
    for (const key of ['inputs', 'covered', 'env', 'tools', 'outputs']) {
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

/**
 * The task's inputs as they stand: a hash per file, each tool's output, and one hash over all
 * of it. Its outputs as they stand too: a hash per file git sees that "outputs" matches, and
 * one hash over those, null for a task that declares none. A file "outputs" matches is never
 * one of the same task's inputs, so a build does not make itself stale.
 */
export function snapshot(root, task, env = process.env) {
  const match = matcher(task.inputs);
  const isOutput = matcher(task.outputs ?? []);
  const files = {};
  const outputs = {};
  for (const f of repoFiles(root).sort()) {
    if (ALWAYS_IGNORED(f)) continue;
    const into = isOutput(f) ? outputs : match(f) ? files : null;
    if (!into) continue;
    const abs = path.join(root, f);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue; // tracked, and deleted in the working tree
    }
    if (st.isFile()) into[f] = sha(fs.readFileSync(abs));
    else if (st.isSymbolicLink()) into[f] = hashLink(abs);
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
    outputs: task.outputs ?? [],
  };
  const inputHash = sha(JSON.stringify({ format: FORMAT, definition, files, env: envHashes, tools }));
  const outputHash = (task.outputs ?? []).length ? sha(JSON.stringify(outputs)) : null;
  return { inputHash, files, tools, outputs, outputHash };
}

const shorten = (files) => Object.fromEntries(Object.entries(files).map(([f, h]) => [f, h.slice(0, 12)]));

/** The files added, changed and removed between a stamp's manifest and the files as they stand. */
function fileDrift(old = {}, files) {
  const out = [];
  const now = shorten(files);
  for (const f of Object.keys(now)) {
    if (!(f in old)) out.push(`added    ${f}`);
    else if (old[f] !== now[f]) out.push(`changed  ${f}`);
  }
  for (const f of Object.keys(old)) if (!(f in now)) out.push(`removed  ${f}`);
  return out;
}

function describeDrift(stamp, snap) {
  const out = fileDrift(stamp.files, snap.files);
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
// Calls that take a name away. For each, [dirfd index or -1, path index].
const UNLINK = { unlink: [-1, 0], unlinkat: [0, 1], rmdir: [-1, 0] };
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

/**
 * Reads the text of an `strace -f -y -e trace=%file,%process` log. Returns repo-relative
 * paths: reads (opened for reading, of content that was there before the task ran), writes,
 * and probes (paths the task looked for that were not there), with a count of paths outside
 * the repo.
 *
 * A read-write open of a file the task has not written is a read too, unless it truncates
 * the file or creates it. An open with O_CREAT and without O_EXCL may find the file there or
 * not, so `existed` says which paths were there before the run. Without it, every one was.
 *
 * Renames, links and symlinks the task makes are followed by what each name holds. A file in
 * the tree before the run is a read when the task reads it under any name, whatever was
 * written or renamed there in between, unless what it reads is the task's own output. A file
 * moved away and back is the file it was. A name the task removes holds nothing after, so a
 * file made there is the task's own, as is one an O_EXCL open makes. An O_TMPFILE open reads
 * nothing.
 *
 * A symlink inside the repo is followed too, as the files stand when the log is read, and a
 * `..` after it leads out of the folder it reaches, as the kernel takes it. A read through it
 * is a read of the link and of the file it reaches, whether the link is the file itself or a
 * folder on the way. So is a chdir, an open of a folder and a readlink that crosses it, since
 * the files read after them depend on where it points. When the link leads out of the repo,
 * only the link is a read, and a stat that crosses it reads nothing. A link the task renames
 * is followed under its new name and read under its old one. A link the task makes, at a
 * path where nothing was before the run, is not followed by a call that comes before the
 * task makes it: that call named the path as it stood then.
 */
const OWN = Symbol('written by the task');
const GONE = Symbol('renamed away');
const OUTSIDE = Symbol('from outside the repo');

export function parseTrace(text, root, { existed = () => true } = {}) {
  const toRel = (abs) => {
    if (abs === root) return '';
    if (!abs.startsWith(`${root}/`)) return null;
    return abs.slice(root.length + 1);
  };

  // The disk does not change while the log is read, so each folder is listed once, and a
  // folder its parent's listing lacks is not looked for.
  const listed = new Map(); // a folder's rel -> its entries, name -> link text or null
  const entriesOf = (dir) => {
    if (listed.has(dir)) return listed.get(dir);
    const slash = dir.lastIndexOf('/');
    let entries = null;
    if (dir === '' || entriesOf(slash < 0 ? '' : dir.slice(0, slash))?.has(dir.slice(slash + 1))) {
      try {
        entries = new Map();
        for (const d of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
          entries.set(d.name, d.isSymbolicLink() ? fs.readlinkSync(path.join(root, dir, d.name)) : null);
        }
      } catch {
        entries = null; // not a folder
      }
    }
    listed.set(dir, entries);
    return entries;
  };
  // A link's text on disk, null for anything else, or GONE when nothing is there.
  const linkOnDisk = (rel) => {
    const slash = rel.lastIndexOf('/');
    const v = entriesOf(slash < 0 ? '' : rel.slice(0, slash))?.get(rel.slice(slash + 1));
    return v === undefined ? GONE : v;
  };

  // The calls the parser acts on, read from the text once.
  const calls = [];
  const pending = new Map();
  let makesLinks = false;
  let changesNames = false;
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
      if (ok && Number(ret) > 0) calls.push({ pid, sys, child: ret });
      continue;
    }
    const isExec = sys === 'execve' || sys === 'execveat';
    if (!OPEN.has(sys) && !PROBE.has(sys) && !isExec && sys !== 'chdir' && !RENAME[sys] && !UNLINK[sys]) continue;
    if (sys.startsWith('symlink') && ok) makesLinks = true;
    if ((RENAME[sys] || UNLINK[sys]) && ok) changesNames = true;
    calls.push({ pid, sys, ok, errno, args: splitArgs(argText) });
  }

  // Runs the calls in order. `made` holds the paths where the task makes a symlink and nothing
  // was there before, so a call before that does not follow the link the run left there.
  // `final` is what each name holds when the run ends, so what a name held before the run is
  // found on disk where the task moved it.
  const run = (made, final) => {
    const cwd = new Map();
    const reads = new Set();
    const writes = new Set();
    const probes = new Set();
    const madeHere = new Set();
    const linked = new Set();
    // Names the task took away, or renamed away, while they still held what was there before
    // the run. A link made at one of them replaces something, even where git ignores it.
    const replaced = new Set();
    // What each name the task renamed, linked or wrote holds: the path of a file that was there
    // before the run, OWN, GONE, OUTSIDE, or a symlink the task made, as { link: its text }. A
    // name not in the map holds what it held before the run.
    const holds = new Map();
    let external = 0;

    // Where the run left what was at each name before it: the name that held it at the end.
    const endsAt = new Map();
    for (const [n, v] of final) if (typeof v === 'string' && !endsAt.has(v)) endsAt.set(v, n);
    // The link text of what `p` held before the run, read where the run left it.
    const linkBefore = (p) => linkOnDisk(endsAt.get(p) ?? p);

    // The text of the link at `rel` at this point in the run, null for anything else, or GONE
    // when nothing is there.
    const linkAt = (rel) => {
      const v = holds.get(rel);
      if (typeof v === 'string') return linkBefore(v);
      if (v === GONE) return GONE;
      if (v !== undefined) return typeof v === 'object' ? v.link : null;
      if (made.has(rel) && !existed(rel)) return GONE;
      return linkBefore(rel);
    };

    // Where `p` leads from the folder `from`, as the kernel walks it: each folder on the way
    // that is a link inside the repo is followed, and a `..` leaves the folder it reached. The
    // last part is not followed. Each link crossed goes in `links`. `absent` says whether a
    // folder on the way was missing, so nothing under it needs looking at.
    let absent = false;
    const walk = (from, p, links, hops = { n: 0 }) => {
      absent = false;
      if (!p.includes('..')) {
        const flat = path.posix.resolve(from, p);
        if (toRel(flat) === null) return flat;
      }
      let cur = p.startsWith('/') ? [] : from.split('/').filter(Boolean);
      const parts = p.split('/');
      for (let i = 0; i < parts.length; i++) {
        const c = parts[i];
        if (c === '' || c === '.') continue;
        if (c === '..') {
          cur.pop();
          absent = false;
          continue;
        }
        cur.push(c);
        if (i === parts.length - 1) break;
        if (absent) continue;
        const rel = toRel(`/${cur.join('/')}`);
        if (!rel) continue;
        const link = linkAt(rel);
        if (link === GONE) absent = true;
        if (link === null || link === GONE || ++hops.n > 40) continue;
        links.push(rel);
        cur.pop();
        const to = locate(walk(`/${cur.join('/')}`, link, links, hops), links, hops);
        cur = to.split('/').filter(Boolean);
      }
      return `/${cur.join('/')}`;
    };

    // Follows the last part of `abs` too.
    const locate = (abs, links, hops = { n: 0 }) => {
      while (hops.n++ <= 40) {
        const rel = toRel(abs);
        if (!rel || (absent && !holds.has(rel))) return abs;
        const link = linkAt(rel);
        if (link === null || link === GONE) return abs;
        links.push(rel);
        abs = walk(path.posix.dirname(abs), link, links, hops);
      }
      return abs;
    };

    // What a read of `rel` reads: the path of a file there before the run, or a symbol.
    const content = (rel) => (holds.has(rel) ? holds.get(rel) : rel);
    const add = (f) => {
      if (!ALWAYS_IGNORED(f)) reads.add(f);
    };
    // A link the task made is its own, and no read. One it renamed is read under the name it
    // had before the run.
    const addLinks = (links) => {
      for (const l of links) {
        const held = content(l);
        if (typeof held === 'string') add(held);
      }
    };
    const readAt = (rel, held = content(rel)) => {
      if (typeof held === 'string') add(held);
      else if (held === OUTSIDE) external++;
    };

    for (const { pid, sys, ok, errno, args, child } of calls) {
      if (FORK.has(sys)) {
        cwd.set(child, cwd.get(pid) ?? root);
        continue;
      }
      const isExec = sys === 'execve' || sys === 'execveat';
      const isReadlink = sys === 'readlink' || sys === 'readlinkat';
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
        // Each call acts on the name itself, not on a link it names.
        const toRelPath = toRel(walk(dirOf(toDir), to, []));
        let held;
        if (sys.startsWith('symlink')) held = { link: from };
        else {
          const fromRel = toRel(walk(dirOf(fromDir), from, []));
          held = fromRel === null ? OUTSIDE : content(fromRel);
          if (sys.startsWith('rename') && fromRel) {
            if (!holds.has(fromRel)) replaced.add(fromRel);
            holds.set(fromRel, GONE);
          }
        }
        if (!toRelPath || ALWAYS_IGNORED(toRelPath)) continue;
        if (sys.startsWith('symlink')) linked.add(toRelPath);
        if (sys.startsWith('symlink') && !replaced.has(toRelPath)) madeHere.add(toRelPath);
        // A file moved away and back holds what it held before.
        if (held === toRelPath) holds.delete(toRelPath);
        else holds.set(toRelPath, held);
        writes.add(toRelPath);
        continue;
      }

      if (UNLINK[sys]) {
        if (!ok) continue;
        const [dir, at] = UNLINK[sys];
        const name = str(at);
        // It removes the name itself, not what a link there points at.
        const rel = name && toRel(walk(dirOf(dir), name, []));
        if (!rel || ALWAYS_IGNORED(rel)) continue;
        if (!holds.has(rel)) replaced.add(rel);
        holds.set(rel, GONE);
        continue;
      }

      // An *at call starts with a directory descriptor, and the path follows it.
      const isAt = /^(?:AT_FDCWD|-?\d+)(?:<.*>)?$/.test(args[0]);
      const p = str(isAt ? 1 : 0);
      if (!p) continue;
      const links = [];
      const parent = walk(dirOf(isAt ? 0 : -1), p, links);
      // readlink reads the link it names; every other call here goes through it.
      const abs = isReadlink ? parent : locate(parent, links);

      if (sys === 'chdir') {
        if (ok) {
          cwd.set(pid, abs);
          addLinks(links);
        }
        continue;
      }
      const rel = toRel(abs);
      // An open's flags are their own argument, after the path. Text in the path is not a flag.
      const flags = sys === 'creat' ? 'O_WRONLY|O_CREAT|O_TRUNC' : OPEN.has(sys) ? (args[isAt ? 2 : 1] ?? '') : '';
      const has = (f) => new RegExp(`\\bO_${f}\\b`).test(flags);
      const readIntent = !has('WRONLY') && !has('TRUNC') && !(has('CREAT') && has('EXCL'));
      if (rel === null) {
        // A link crossed on the way out of the repo is read as it is inside: by a call that
        // reads, and not by a stat or a write.
        const reading = isExec || isReadlink || (OPEN.has(sys) && !has('TMPFILE') && (has('DIRECTORY') || readIntent));
        if (ok && reading) addLinks(links);
        external++;
        continue;
      }
      if (rel === '' || ALWAYS_IGNORED(rel)) continue;

      if (isReadlink) {
        if (ok) addLinks([...links, rel]);
        else if (errno === 'ENOENT') probes.add(rel);
      } else if (isExec) {
        if (ok) {
          addLinks(links);
          readAt(rel);
        }
      } else if (OPEN.has(sys)) {
        // O_TMPFILE names a folder and makes an unnamed file in it: a write that reads nothing.
        if (has('TMPFILE')) continue;
        const writeIntent = ['WRONLY', 'RDWR', 'CREAT', 'TRUNC', 'APPEND'].some(has);
        if (ok) {
          // A link crossed on the way to a folder, or to a file read, is read. One crossed only
          // to write a file is not: where the output went is the task's own business.
          if (has('DIRECTORY')) {
            addLinks(links);
            continue;
          }
          // A read-write open with O_CREAT reads what was there only if something was. One with
          // O_EXCL as well succeeds only where nothing was.
          const held = has('CREAT') && has('EXCL') ? GONE : holds.has(rel) ? holds.get(rel) : has('CREAT') && !existed(rel) ? GONE : rel;
          if (readIntent) {
            addLinks(links);
            readAt(rel, held);
          }
          if (writeIntent) {
            writes.add(rel);
            // Writing over what was there, or where nothing was, makes it the task's own.
            if (has('TRUNC') || held === GONE) holds.set(rel, OWN);
          }
        } else if (errno === 'ENOENT' && !writeIntent) probes.add(rel);
      } else if (errno === 'ENOENT') probes.add(rel);
    }
    for (const w of writes) probes.delete(w);
    return { reads, writes, probes, external, linked, made: madeHere, holds };
  };

  // A first run finds where the task makes links. A second takes each as new, so a call
  // before it does not follow it, and finds which replace a name that was there and what each
  // name holds at the end. The last run reads with both.
  let made = new Set();
  let final = new Map();
  if (makesLinks) made = run(made, final).linked;
  if (makesLinks || changesNames) ({ made, holds: final } = run(made, final));
  const { reads, writes, probes, external } = run(made, final);
  return { reads, writes, probes, external };
}

/**
 * Compares what a traced run read and wrote with what the task declares. `files` is the
 * snapshot's file map. A probe that an input or covered glob would match is no hole, because
 * creating that file changes the hash or is pinned already.
 *
 * A file the run wrote that git sees is an output, so "outputs" must match it, or it is the
 * "result" file. `seen` says which paths git sees now the run has ended: a file git ignores,
 * or one the task removed again, needs no declaring. Nor does an input, which the run left as
 * it was or it would have no stamp. `outputs` is the snapshot's output map, and one of those
 * the run did not write is reported: it may be left over from an earlier build.
 */
export function checkCoverage(task, files, trace, { outputs = {}, seen = () => true } = {}) {
  const isInput = matcher(task.inputs);
  const isCovered = matcher(task.covered ?? []);
  const isOutput = matcher(task.outputs ?? []);
  const result = task.result ? path.posix.normalize(task.result) : null;
  return {
    undeclared: [...trace.reads].filter((f) => !(f in files) && !isCovered(f)).sort(),
    probes: [...trace.probes].filter((f) => !isInput(f) && !isCovered(f)).sort(),
    unused: Object.keys(files).filter((f) => !trace.reads.has(f)),
    unlisted: [...trace.writes].filter((f) => seen(f) && !isOutput(f) && f !== result && !(f in files)).sort(),
    unwritten: Object.keys(outputs).filter((f) => !trace.writes.has(f)),
  };
}

/** An undeclared read or write always blocks the stamp. A probe blocks it only under --strict. */
export const blocksStamp = (coverage, { strict }) =>
  coverage.undeclared.length > 0 || coverage.unlisted.length > 0 || (strict && coverage.probes.length > 0);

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

  // state: fresh | stale | missing | altered. An altered task's inputs match its stamp and
  // its outputs do not: one was edited, added or removed after the run that wrote the stamp.
  const stateOf = (name, task) => {
    const snap = snapshot(root, task);
    const stamp = readStamp(name);
    if (!stamp) return { state: 'missing', snap, stamp };
    if (stamp.inputHash !== snap.inputHash) return { state: 'stale', snap, stamp };
    return { state: (stamp.outputHash ?? null) === snap.outputHash ? 'fresh' : 'altered', snap, stamp };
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
      } else if (state === 'altered') {
        console.log(`ALTERED  ${name}  (an output is not the one the stamped run wrote)`);
        printList('outputs', fileDrift(stamp.outputs, snap.outputs));
        bad++;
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
    // Runs one task unless its stamp is fresh. Returns false when it ran and got no stamp.
    const runOne = (name, task, force) => {
      const before = stateOf(name, task);
      // Rerun a fresh stamp when this environment can vouch for more than the one that wrote
      // it: it can trace and the stamp is untraced, or it is a named runner (STAMP_RUNNER,
      // set in CI) and another runner wrote the stamp.
      const upgrade =
        before.state === 'fresh' &&
        ((canTrace && !before.stamp.traced) || (RUNNER !== 'local' && before.stamp.runner !== RUNNER));
      if (before.state === 'fresh' && !upgrade && !force) {
        console.log(`fresh    ${name}  (skipped)`);
        return true;
      }
      console.log(`RUN      ${name}: ${task.run}`);
      const res = execute(task, { trace: canTrace });
      if (res.exit !== 0) {
        console.log(`FAILED   ${name}  (exit ${res.exit}). No stamp written.`);
        return false;
      }
      const after = snapshot(root, task);
      if (after.inputHash !== before.snap.inputHash) {
        console.log(`UNSTABLE ${name}: its inputs changed during the run. No stamp written.`);
        printList('drift', describeDrift({ files: shorten(before.snap.files), tools: before.snap.tools }, after));
        console.log('    If the task writes these files, list them in "outputs" where the repo commits them, or exclude them from "inputs" with a "!" pattern.');
        return false;
      }
      if (res.trace) {
        // What git sees now the run has ended, less a tracked file the task removed.
        const seen = new Set(repoFiles(root).filter((f) => fs.lstatSync(path.join(root, f), { throwIfNoEntry: false })));
        const cov = checkCoverage(task, after.files, res.trace, { outputs: after.outputs, seen: (f) => seen.has(f) });
        printList('READ BUT NOT DECLARED: add to "inputs", or to "covered" if a hashed input pins them', cov.undeclared);
        printList('WRITTEN BUT NOT DECLARED: add to "outputs", or have git ignore them', cov.unlisted);
        printList(`${strict ? 'PROBED' : 'probed'} but absent and outside the globs: creating one could change the result unnoticed`, cov.probes);
        printList('declared but never read: narrower "inputs" would avoid needless reruns', cov.unused, 8);
        printList('matched by "outputs" and not written by this run: delete one an earlier build left behind', cov.unwritten, 8);
        if (blocksStamp(cov, { strict })) {
          console.log(`UNCOVERED ${name}: the task passed, and its globs do not cover what it read and wrote. No stamp written.`);
          return false;
        }
      }
      if (after.outputHash !== null && Object.keys(after.outputs).length === 0) {
        console.log(`NO OUTPUT ${name}: the task passed, and git sees no file its "outputs" match. A file git ignores cannot be an output. No stamp written.`);
        return false;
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
      if (after.outputHash !== null) Object.assign(stamp, { outputHash: after.outputHash, outputs: shorten(after.outputs) });
      fs.writeFileSync(stampPath(name), `${JSON.stringify(stamp, null, 2)}\n`);
      const wrote = after.outputHash === null ? '' : `${Object.keys(after.outputs).length} outputs, `;
      console.log(`STAMPED  ${name}  (${Object.keys(after.files).length} files, ${wrote}${stamp.traced ? 'traced' : 'untraced'}, ${stamp.seconds}s)`);
      return true;
    };

    // Tasks run in the order the config lists them. A task that ran before another wrote its
    // inputs reads stale after it, so it is run again. So is one that failed with inputs that
    // have changed since. Each such round settles at least one task where the tasks form no
    // loop, so more rounds than tasks means two keep changing each other's inputs.
    const failed = new Map(); // a task that got no stamp -> its input hash when its run ended
    const unsettled = ([name, task]) => {
      const { state, snap } = stateOf(name, task);
      return failed.has(name) ? failed.get(name) !== snap.inputHash : state !== 'fresh';
    };
    let todo = tasks;
    for (let round = 0; todo.length > 0; round++) {
      if (round > tasks.length) {
        for (const [name] of todo) {
          console.log(`UNSTABLE ${name}: another task changes its inputs each time it runs. Its stamp does not match them.`);
          failed.set(name, null);
        }
        break;
      }
      if (round > 0) {
        const names = todo.map(([name]) => name).join(', ');
        console.log(`\nnote: ${names} ran before a task that wrote its inputs. List that task first in stamp.config.json to save the rerun.`);
      }
      for (const [name, task] of todo) {
        failed.delete(name);
        if (!runOne(name, task, round === 0 && flags.has('--force'))) failed.set(name, snapshot(root, task).inputHash);
      }
      todo = tasks.filter(unsettled);
    }
    return failed.size ? 1 : 0;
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
        console.log(`${state.toUpperCase().padEnd(8)} ${name}  (not audited: the stamp does not match the ${state === 'altered' ? 'outputs' : 'inputs'} here)`);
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
      // The rerun's outputs stay in the working tree, so `git diff` shows how they differ.
      const rerun = snapshot(root, task);
      if (rerun.outputHash !== (stamp.outputHash ?? null)) {
        console.log(`DISAGREE ${name}: the rerun wrote outputs that differ from the stamped ones.`);
        printList('outputs', fileDrift(stamp.outputs, rerun.outputs));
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

  // The paths the "outputs" of the fresh tasks match, among the files git sees. A tracked one
  // the run removed is printed too, so `git add -A` on the list stages the removal. A task
  // whose stamp is not fresh prints none: no stamp vouches for what a failed build left.
  const outputs = (tasks, flags) => {
    const isOutput = tasks.filter(([name, task]) => stateOf(name, task).state === 'fresh').map(([, task]) => matcher(task.outputs ?? []));
    const paths = repoFiles(root).filter((f) => !ALWAYS_IGNORED(f) && isOutput.some((m) => m(f)));
    const end = flags.has('--nul') ? '\0' : '\n';
    process.stdout.write([...new Set(paths)].sort().map((f) => `${f}${end}`).join(''));
    return 0;
  };

  // Each command's flags. A flag that takes a value is written --flag=value.
  const FLAGS = {
    check: { '--require-traced': false, '--require-author': true },
    run: { '--force': false, '--no-trace': false, '--strict': false },
    audit: {},
    list: {},
    outputs: { '--nul': false },
  };
  const [cmd, ...rest] = argv;
  const commands = { check, run, audit, list, outputs };
  if (!Object.hasOwn(commands, cmd)) {
    console.error('usage: stamp.mjs <check|run|audit|list|outputs> [task...] [--force] [--no-trace] [--strict] [--require-traced] [--require-author=<name or email>] [--nul]');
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
