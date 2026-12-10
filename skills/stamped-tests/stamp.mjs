#!/usr/bin/env node
// stamp.mjs: record a slow check's passing result in git, and rerun the check only when its
// input files change.
//
//   check  [task...] [--require-traced] [--require-author=<name>]
//                                  Do the committed stamps still match the inputs? Cheap.
//   run    [task...] [--force] [--no-trace] [--strict]
//                                  Run stale tasks under a file-access trace, check that the
//                                  declared globs cover what was read, and write stamps.
//   audit  [task...]               Rerun fresh tasks and write nothing. Fail if a stamp says
//                                  pass and the rerun fails.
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
export const FORMAT = 1;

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

function loadTasks(root) {
  const file = path.join(root, 'stamp.config.json');
  if (!fs.existsSync(file)) die(`no stamp.config.json at ${root}`);
  const tasks = JSON.parse(fs.readFileSync(file, 'utf8')).tasks ?? {};
  for (const [name, t] of Object.entries(tasks)) {
    if (!/^[\w.-]+$/.test(name)) die(`task name "${name}" must match [A-Za-z0-9_.-]+`);
    if (typeof t.run !== 'string') die(`task "${name}" needs a "run" command`);
    if (!Array.isArray(t.inputs) || t.inputs.length === 0) die(`task "${name}" needs "inputs" globs`);
  }
  return tasks;
}

// Tracked files plus untracked ones git does not ignore. An ignored file cannot be an input.
const repoFiles = (root) =>
  execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 })
    .split('\0')
    .filter(Boolean);

/** The task's inputs as they stand: a hash per file, each tool's output, and one hash over all of it. */
export function snapshot(root, task, env = process.env) {
  const match = matcher(task.inputs);
  const files = {};
  for (const f of repoFiles(root).sort()) {
    if (ALWAYS_IGNORED(f) || !match(f)) continue;
    let st;
    try {
      st = fs.statSync(path.join(root, f));
    } catch {
      continue; // tracked, and deleted in the working tree
    }
    if (st.isFile()) files[f] = sha(fs.readFileSync(path.join(root, f)));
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
const UNFINISHED = '<unfinished ...>';

/**
 * Reads the text of an `strace -f -y -e trace=%file,%process` log. Returns repo-relative
 * paths: reads (opened read-only, and not written by the task first), writes, and probes
 * (paths the task looked for that were not there), with a count of paths outside the repo.
 */
export function parseTrace(text, root) {
  const cwd = new Map();
  const pending = new Map();
  const reads = new Set();
  const writes = new Set();
  const probes = new Set();
  let external = 0;

  const toRel = (abs) => {
    if (abs === root) return '';
    if (!abs.startsWith(`${root}/`)) return null;
    return abs.slice(root.length + 1);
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
    const [, sys, args, ret, errno] = call;
    const ok = ret !== '?' && Number(ret) >= 0;

    if (FORK.has(sys)) {
      if (ok && Number(ret) > 0) cwd.set(ret, cwd.get(pid) ?? root);
      continue;
    }
    const isExec = sys === 'execve' || sys === 'execveat';
    if (!OPEN.has(sys) && !PROBE.has(sys) && !isExec && sys !== 'chdir') continue;

    // The first argument of an *at call is AT_FDCWD</cwd> or fd</dir> under strace -y.
    const dirfd = args.match(/^(?:AT_FDCWD|\d+)(?:<([^>]*)>)?,\s*/);
    const quoted = args.match(/"((?:[^"\\]|\\.)*)"/);
    if (!quoted || quoted[1] === '') continue;
    const p = quoted[1].replace(/\\(["\\])/g, '$1');
    const abs = path.posix.resolve(dirfd?.[1] ?? cwd.get(pid) ?? root, p);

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
      if (ok && !writes.has(rel)) reads.add(rel);
    } else if (OPEN.has(sys)) {
      const writeIntent = sys === 'creat' || /O_(WRONLY|RDWR|CREAT|TRUNC|APPEND)/.test(args);
      if (ok) {
        if (/O_DIRECTORY/.test(args)) continue;
        if (writeIntent) writes.add(rel);
        else if (!writes.has(rel)) reads.add(rel);
      } else if (errno === 'ENOENT' && !writeIntent) probes.add(rel);
    } else if (errno === 'ENOENT') probes.add(rel);
  }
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
    const log = path.join(tmp, 'trace.log');
    const r = spawnSync('strace', ['-f', '-qq', '-y', '-e', 'trace=%file,%process', '-o', log, 'sh', '-c', task.run], {
      cwd: root,
      stdio: 'inherit',
    });
    const parsed = parseTrace(fs.readFileSync(log, 'utf8'), root);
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

  // Who last committed the stamp file. This catches a stamp written outside CI by accident.
  // A git author name can be set to anything, so it does not stop a deliberate liar.
  const stampAuthorProblem = (name, wanted) => {
    const rel = `.stamps/${name}.json`;
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    if (git('status', '--porcelain', '--', rel)) return 'the stamp has uncommitted changes';
    const author = git('log', '-1', '--format=%an <%ae>', '--', rel);
    return author.includes(wanted) ? null : `the stamp was last committed by "${author}", not "${wanted}"`;
  };

  const check = (tasks, flags) => {
    let bad = 0;
    const wantAuthor = [...flags].find((f) => f.startsWith('--require-author='))?.split('=')[1];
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

  const audit = (tasks) => {
    let lies = 0;
    for (const [name, task] of tasks) {
      const { state, stamp } = stateOf(name, task);
      if (state !== 'fresh') {
        console.log(`${state.padEnd(8)} ${name}  (nothing to audit)`);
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
    return lies ? 1 : 0;
  };

  const list = (tasks) => {
    for (const [name, task] of tasks) {
      const { state, snap, stamp } = stateOf(name, task);
      const extra = stamp ? `${stamp.traced ? 'traced' : 'untraced'}, passed ${stamp.passedAt}` : 'never stamped';
      console.log(`${state.padEnd(8)} ${name}  (${Object.keys(snap.files).length} files, ${extra})`);
    }
    return 0;
  };

  const [cmd, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith('--')));
  const names = rest.filter((a) => !a.startsWith('--'));
  const commands = { check, run, audit, list };
  if (!commands[cmd]) {
    console.error('usage: stamp.mjs <check|run|audit|list> [task...] [--force] [--no-trace] [--strict] [--require-traced] [--require-author=<name>]');
    return 2;
  }
  const all = loadTasks(root);
  const selected = names.length === 0 ? Object.entries(all) : names.map((n) => (all[n] ? [n, all[n]] : die(`unknown task "${n}"`)));
  return commands[cmd](selected, flags);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) die('this folder is in no git repo');
  process.exit(cli(fs.realpathSync(top.stdout.trim()), process.argv.slice(2)));
}
