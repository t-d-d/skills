// A property test for how stamp.mjs reads a trace. It sits beside the script and goes wherever
// it is copied, as the stamp*.test.mjs files do.
//
// From a seed it makes a short script of file steps over a small scratch repo, runs the script
// as a task under `stamp.mjs run` with real strace, and compares what the script reports with
// what the task really read. What was read is never worked out from names:
//
// - Each file in the repo before the run holds bytes of its own, and the driver that runs the
//   steps keeps what each read gives back. A file was read when its bytes came back.
// - Each tracked link holds text of a length no link the driver makes has, so the length lstat
//   gives at the time says whether a step went through it. A link git writes back holds the
//   same text, so it counts as the tracked link, as a file git writes back does.
// - While a run lasts, this file holds every file from before the run open, so no inode is
//   freed and reused, and an inode number names one file. Git reads a file before it writes
//   over it when the file's inode, times or name differ from git's index; the driver uses the
//   inode at the time to say which file that was.
// - After each step the driver looks at every name from before the run with lstat. A name
//   that is gone, or holds another inode, was changed by that step, and so was a file or a
//   link whose change time or link count differs.
//
// - `tmp/` is the task's scratch, where it may change what was there. A step that renames or
//   hard links a name from under it to outside it took something out of scratch: the driver
//   says so from where lstat puts the two names and from the inode the second one then has.
// - `bin/tool` is a copy of `true`. A step runs it from a child process that first changes
//   folder, so the trace gives no descriptor for it and the script has to know which folder
//   the child was in. Some paths wind through scratch and back out, by a `..` or a link there.
// - Some names hold ") = -1" or ") = -2", as the end of a call does in the trace.
// - The folder outside the repo holds second names, made before the run, for a tracked file
//   and a file under scratch. A read of the first is a read of the tracked file, by its inode.
//   The second is as a package manager's store is to a scratch folder it links into, and a read
//   of it is a read outside the repo.
// - A step may read the run's standard input, a file from before the run that the run was
//   started with. No open shows it, and its inode says which file it is.
// - A step may open a name with no O_DIRECTORY and sync it, as a program that syncs a folder
//   does. A folder opened so is not read.
// - A step may chmod a name. The trace's reader does not read a chmod, so the tree after the
//   run is what shows it.
//
// Four properties, on every case:
// - The rule: a task that changed anything from before the run, outside its scratch, gets no
//   stamp, and the script names a path the first such step changed. So does one that took
//   something out of its scratch. A task that did neither is not refused. A chmod is held
//   apart: where only chmods changed anything, the script lists each name they changed, as
//   differing after the run, and nothing else.
// - Sound: where the task changed nothing, each file from before the run that it read, and
//   each tracked link a read went through, is listed as read but not declared, so the task
//   gets no stamp.
// - Exact: each file listed as read is one the task read or went through, and each path
//   listed as probed is one the task looked for and found absent. Git looks for files of its
//   own, so a case that runs git is held to the first half alone. A read under scratch, or
//   through a link there, is a read of every file scratch held, so those may all be listed.
// - Made: where the task changed nothing, each file git sees at the end that it did not see
//   before the run is listed as made but not declared, and nothing else is. The task names no
//   output, and scratch is a folder git ignores, so every such file is one the task should
//   have named.
//
// A failing case is cut down by dropping steps one at a time, then printed with its seed and
// the command that reruns it: `node trace.property.test.mjs --case '<steps>'`, which keeps the
// scratch repo and prints where it is. The command names STAMP_PROPERTY_SCRIPT where it was
// set. A shorter case that cannot be run is not kept, and the report counts such cases and
// prints what the first said. A case that cannot be run at all is reported as it is.
//
// Run plainly, it takes a fixed list of seeds, and five fixed scripts that an older stamp.mjs
// read wrongly, so a pass means the same each time. Set
// STAMP_PROPERTY_CASES, STAMP_PROPERTY_SEED or both to run that many seeds from that one in
// its place, and STAMP_PROPERTY_SCRIPT to test another copy of stamp.mjs. It needs Node, git
// and strace, and skips where strace cannot trace. A step that swaps two names needs python3
// with ctypes and a libc with renameat2, and a case with one skips where a trial swap in a
// scratch folder fails. A step that runs a program needs a `true` at /bin or /usr/bin that
// runs under another name, and a case with one skips where there is none. Set STAMP_PROPERTY_NO_SKIP=1, as its stamped task does, and where a
// case would skip the run fails instead and says why, since a stamp says the cases passed.
//
// strace cannot trace a process that is traced already, so this file cannot run inside a
// traced `stamp.mjs run`. There it fails, so that it never passes having checked nothing. Its
// task in the skill's README says "untraceable": true, so `run` runs it with no trace.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countSteps } from './count-steps.mjs';

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);

// ---------- the scratch repo ----------

// Files in the repo before the run. Each holds a token naming it, so a read that gives the
// token back read that file. `.gitignore` puts `tmp/` out of git's sight.
const FILES = ['a.txt', 'b) = -1.txt', 'src/c.txt', 'src/d) = -2/d.txt', 'shared/x', 'tmp/t1', 'tmp/sub/t2'];
// A program in the repo before the run: a copy of `true`, which the kernel runs with no open,
// so only the exec shows the read. It holds no token: a run that ends well ran the file its
// inode names.
const TOOL = 'bin/tool';
const TRUE = ['/bin/true', '/usr/bin/true'].find((f) => {
  if (!fs.existsSync(f)) return false;
  // It has to run under another name, which a multi-call binary such as busybox does not.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-tool-'));
  try {
    fs.copyFileSync(f, path.join(dir, 'tool'));
    return spawnSync(path.join(dir, 'tool')).status === 0;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
// The task's scratch: a folder git ignores, which the config names under "scratch".
const SCRATCH = 'tmp';
const under = (rel) => rel === SCRATCH || rel.startsWith(`${SCRATCH}/`);
// Links from before the run, two tracked and two under scratch, each with text of a length of
// its own, which no link the driver makes is as long as.
const LINKS = {
  lnk: './././././././././shared/x',
  web: './././././././././././././shared',
  'tmp/tf': '././././././././././././././././../a.txt',
  'tmp/td': './././././././././././././././././././../src',
};
const LINK_MIN = Math.min(...Object.values(LINKS).map((t) => t.length));
const TRACKED = ['a.txt', 'b) = -1.txt', 'src', 'src/c.txt', 'src/d) = -2', 'src/d) = -2/d.txt', 'shared', 'shared/x', 'lnk', 'web', 'bin', TOOL];
// Every name in the repo before the run: the files, the links and the folders above them.
const FOLDERS_BEFORE = [...new Set([...FILES, TOOL].flatMap((f) => f.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))))];
const token = (name) => `@@ORIG:${name}@@`;
const TOKENS = /@@ORIG:([^@]+)@@/g;
// Second names, made before the run in the folder outside the repo, for a tracked file and a
// file under scratch. A read of the first is a read of the file in the repo, and of the second
// a read outside it.
const STORE = { h1: 'b) = -1.txt', h2: 'tmp/t1' };
// The one input. No step touches it, nor `.gitignore` or the config.
const INPUT = 'keep.txt';

const git = (cwd, args, env = {}) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();

/** Makes the scratch repo in `base`/repo, and the folder outside it, `base`/out, on the same filesystem. */
function makeRepo(base, script) {
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(base, 'out'), { recursive: true });
  fs.mkdirSync(repo);
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  };
  for (const f of FILES) put(f, `${token(f)}\n`);
  fs.mkdirSync(path.join(repo, path.dirname(TOOL)));
  if (TRUE) fs.copyFileSync(TRUE, path.join(repo, TOOL));
  else put(TOOL, '');
  put(INPUT, `${token(INPUT)}\n`);
  put('.gitignore', `# ${token('.gitignore')}\ntmp/\n`);
  for (const [name, text] of Object.entries(LINKS)) fs.symlinkSync(text, path.join(repo, name));
  for (const [name, file] of Object.entries(STORE)) fs.linkSync(path.join(repo, file), path.join(base, 'out', name));
  const run = `${JSON.stringify(process.execPath)} ${JSON.stringify(SELF)} --driver ${JSON.stringify(script)}`;
  put('stamp.config.json', `${JSON.stringify({ tasks: { t: { run, inputs: [INPUT], scratch: [`${SCRATCH}/**`] } } }, null, 2)}\n`);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'user.name', 'someone']);
  git(repo, ['config', 'user.email', 'someone@example.com']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'start']);
  // A branch `other` where a.txt holds bytes of its own, made without touching the work tree.
  const index = path.join(base, 'other.index');
  const env = { GIT_INDEX_FILE: index };
  git(repo, ['read-tree', 'HEAD'], env);
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: '@@OTHER:a.txt@@\n', encoding: 'utf8' }).trim();
  git(repo, ['update-index', '--cacheinfo', `100644,${blob},a.txt`], env);
  const tree = git(repo, ['write-tree'], env);
  const commit = git(repo, ['commit-tree', tree, '-p', 'HEAD', '-m', 'other']);
  git(repo, ['update-ref', 'refs/heads/other', commit]);
  // Every file's times go back an hour, and the index is refreshed after, so git finds the
  // tree clean by its times alone and reads no file it need not read.
  const past = new Date(Date.now() - 3600_000);
  for (const f of [...FILES, TOOL, INPUT, '.gitignore', 'stamp.config.json']) fs.utimesSync(path.join(repo, f), past, past);
  for (const l of Object.keys(LINKS)) fs.lutimesSync(path.join(repo, l), past, past);
  git(repo, ['update-index', '-q', '--refresh']);
  return repo;
}

// ---------- the generator ----------

// mulberry32: a small seeded generator, so a seed names one script on every machine.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FRESH = ['n1', 'n2', 'd1', 'd2', 'src/n3', 'd1/n4', 'tmp/n5', 'shared/n6', 'src/d) = -2/n7', 'd1/d3', 'tmp/sub/n8'];
// Paths that go into scratch and come back out, by `..` or by a link there.
const WINDING = ['tmp/../a.txt', 'tmp/sub/../../src/c.txt', 'tmp/td/c.txt', 'tmp/td/../b) = -1.txt', 'src/../tmp/t1', 'tmp/../bin/tool', 'tmp/td/../bin/tool', 'tmp/../src', 'tmp/td/d) = -2'];
const OPS = [
  ['read', 4], ['write', 1], ['append', 1], ['mkfile', 1], ['mkdir', 1], ['rm', 1], ['rename', 3],
  ['out', 1], ['in', 1], ['swap', 1], ['symlink', 2], ['hardlink', 1], ['cd', 1], ['restore', 1], ['run', 2],
  ['stdin', 1], ['chmod', 1], ['sync', 1], ['readout', 1],
];

/**
 * A script of one to eight steps. The generator keeps a rough idea of which names hold what,
 * only so that most steps name something there. What the steps really do is the kernel's.
 *
 * A task that changes what was there before the run is refused at its first such call, and
 * nothing after that call is read. So half the seeds make a careful script, whose steps
 * remove, rename and write only names the task made and names under scratch, and read
 * anything. Most of those get as far as the checks on what was read.
 */
export function generate(seed) {
  const rnd = prng(seed);
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const kinds = new Map([...[...FILES, TOOL].map((f) => [f, 'f']), ...Object.keys(LINKS).map((l) => [l, 'l'])]);
  for (const f of [...FILES, TOOL]) for (let d = path.posix.dirname(f); d !== '.'; d = path.posix.dirname(d)) kinds.set(d, 'd');
  const careful = rnd() < 0.5;
  const old = new Set(kinds.keys());
  // A name the task may change, or one nothing is at yet: one it made, or one under scratch.
  const made = () => {
    const mine = [...kinds.keys()].filter((n) => !old.has(n) || under(n));
    return mine.length && rnd() < 0.7 ? pick(mine) : pick(FRESH);
  };
  // Where a careful script moves a name: one from under scratch mostly stays there, since a
  // rename out of scratch is refused.
  const dest = (from) => (careful && under(from) && rnd() < 0.85 ? pick(FRESH.filter(under)) : free());
  const slots = new Map();
  const names = (...ks) => [...kinds].filter(([, k]) => ks.includes(k)).map(([n]) => n);
  // Names earlier steps used, and what sits under them, so that a step often acts on what
  // the steps before it changed: a folder removed and made again, a name filled and emptied.
  const used = [];
  const near = () => {
    const n = pick(used);
    const under = names('f', 'd', 'l').filter((m) => m.startsWith(`${n}/`));
    return under.length && rnd() < 0.5 ? pick(under) : n;
  };
  const anyName = () => (careful ? made() : rnd() < 0.12 ? pick(WINDING) : used.length && rnd() < 0.4 ? near() : rnd() < 0.7 ? pick(names('f', 'd', 'l')) : pick(FRESH));
  const free = () => (careful ? made() : used.length && rnd() < 0.3 ? near() : rnd() < 0.7 ? pick(FRESH) : pick(names('f', 'd', 'l')));
  const FOLDERS = [...new Set([...names('d'), ...FRESH.filter((f) => !/n\d/.test(f))])];
  // Moves what is at `from`, and under it, to `to`. With no `to`, it is gone.
  const move = (from, to) => {
    const kind = kinds.get(from);
    if (!to) {
      for (const n of [...kinds.keys()]) if (n === from || n.startsWith(`${from}/`)) kinds.delete(n);
      return;
    }
    for (const n of [...kinds.keys()]) if (n === to || n.startsWith(`${to}/`)) kinds.delete(n);
    for (const n of [...kinds.keys()]) {
      if (n === from || n.startsWith(`${from}/`)) {
        kinds.set(to + n.slice(from.length), kinds.get(n));
        kinds.delete(n);
      }
    }
    if (kind) kinds.set(to, kind);
  };
  const total = OPS.reduce((s, [, w]) => s + w, 0);
  const steps = [];
  // The file the run's standard input comes from: one per script.
  let input;
  const length = 1 + Math.floor(rnd() * 8);
  while (steps.length < length) {
    let r = rnd() * total;
    const op = OPS.find(([, w]) => (r -= w) < 0)[0];
    if (op === 'read') steps.push({ op, p: rnd() < 0.15 ? pick(WINDING) : rnd() < 0.85 ? pick(names('f', 'l')) : anyName() });
    else if (op === 'write' || op === 'append') {
      const p = careful ? made() : rnd() < 0.5 ? pick(names('f', 'l')) : pick(FRESH);
      if (!kinds.has(p)) kinds.set(p, 'f');
      steps.push({ op, p });
    } else if (op === 'mkfile') {
      const p = free();
      if (!kinds.has(p)) kinds.set(p, 'f');
      steps.push({ op, p });
    } else if (op === 'mkdir') {
      const p = used.length && rnd() < 0.5 ? near() : pick(FOLDERS);
      if (!kinds.has(p)) kinds.set(p, 'd');
      steps.push({ op, p });
    } else if (op === 'rm') {
      const p = anyName();
      move(p, '');
      steps.push({ op, p });
    } else if (op === 'rename') {
      const from = anyName();
      const to = dest(from);
      if (from !== to && !to.startsWith(`${from}/`)) move(from, to);
      steps.push({ op, from, to });
    } else if (op === 'out') {
      const p = anyName();
      const k = pick(['o1', 'o2']);
      move(p, '');
      slots.set(k, p);
      steps.push({ op, p, k });
    } else if (op === 'in') {
      const k = slots.size ? pick([...slots.keys()]) : pick(['o1', 'o2']);
      const p = rnd() < 0.5 && slots.has(k) ? slots.get(k) : free();
      slots.delete(k);
      kinds.set(p, 'f');
      steps.push({ op, k, p });
    } else if (op === 'swap') {
      steps.push({ op, a: anyName(), b: anyName() });
    } else if (op === 'symlink') {
      const p = rnd() < 0.8 ? pick(FRESH) : anyName();
      const target = rnd() < 0.9 ? pick(names('f', 'd', 'l')) : pick(FRESH);
      const text = path.posix.relative(path.posix.dirname(p), target) || '.';
      if (text.length >= LINK_MIN) continue;
      if (!kinds.has(p)) kinds.set(p, 'l');
      steps.push({ op, text, p });
    } else if (op === 'hardlink') {
      const from = careful ? made() : pick(names('f', 'l'));
      const to = dest(from);
      if (!kinds.has(to) && kinds.has(from)) kinds.set(to, kinds.get(from));
      steps.push({ op, from, to });
    } else if (op === 'cd') {
      steps.push({ op, p: rnd() < 0.3 ? '' : rnd() < 0.1 ? pick(WINDING) : pick(names('d', 'l')) });
    } else if (op === 'restore') {
      const p = pick(TRACKED);
      steps.push({ op, p });
    } else if (op === 'run') {
      // Mostly the program, by its name or by a link to it, and half the time from a child
      // that changes folder first.
      const p = rnd() < 0.8 ? pick([TOOL, TOOL, ...WINDING.filter((w) => w.endsWith(TOOL)), ...names('l')]) : anyName();
      steps.push({ op, p, from: rnd() < 0.5 ? pick(names('d', 'l')) : '' });
    } else if (op === 'stdin') {
      input ??= pick(FILES);
      steps.push({ op, p: input });
    } else if (op === 'chmod') {
      steps.push({ op, p: anyName() });
    } else if (op === 'sync') {
      // Mostly a folder, often one an earlier step removed and made again.
      steps.push({ op, p: used.length && rnd() < 0.5 ? near() : rnd() < 0.8 ? pick(FOLDERS) : anyName() });
    } else if (op === 'readout') {
      steps.push({ op, p: pick([...Object.keys(STORE), ...slots.keys()]) });
    }
    const s = steps.at(-1);
    if (s) for (const n of [s.p, s.from, s.to, s.a, s.b]) if (n && !used.includes(n)) used.push(n);
  }
  return steps;
}

export const show = (s) => {
  const words = {
    read: () => `read ${s.p}`,
    write: () => `write ${s.p}`,
    append: () => `append to ${s.p}`,
    mkfile: () => `make the file ${s.p} (O_EXCL)`,
    mkdir: () => `make the folder ${s.p}`,
    rm: () => `remove ${s.p}`,
    rename: () => `rename ${s.from} to ${s.to}`,
    out: () => `rename ${s.p} out of the repo, to ${s.k}`,
    in: () => `rename ${s.k} from outside the repo to ${s.p}`,
    readout: () => `read ${s.p} outside the repo`,
    stdin: () => `read the run's standard input, which is ${s.p}`,
    chmod: () => `set the mode of ${s.p} to 700`,
    sync: () => `open ${s.p} with no O_DIRECTORY, and sync it`,
    swap: () => `swap ${s.a} and ${s.b}`,
    symlink: () => `link ${s.p} to ${s.text}`,
    hardlink: () => `hard link ${s.from} as ${s.to}`,
    cd: () => `change folder to ${s.p || 'the repo'}`,
    restore: () => `git checkout -- ${s.p}`,
    run: () => `run ${s.p}${s.from ? `, from a child that changes folder to ${s.from}` : ''}`,
    git: () => `git ${s.args.join(' ')}`,
    renames: () => `write ${s.n} files, each by a temporary name and a rename`,
  };
  return words[s.op]();
};

// ---------- the driver, which runs as the task ----------

// Swaps two names in one step, as no Node call can. It needs python3 with ctypes, and a libc
// with renameat2. 2 is RENAME_EXCHANGE.
const SWAP = 'import ctypes,os,sys;l=ctypes.CDLL(None,use_errno=True);l.renameat2(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),2)';

/** Whether SWAP swaps two names here: it swaps two files in a scratch folder and reads them back. */
function canSwap() {
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-property-swap-'));
    const [a, b] = ['a', 'b'].map((n) => path.join(dir, n));
    fs.writeFileSync(a, 'a');
    fs.writeFileSync(b, 'b');
    if (spawnSync('python3', ['-I', '-c', SWAP, a, b], { stdio: 'ignore', timeout: 10000 }).status !== 0) return false;
    return fs.readFileSync(a, 'utf8') === 'b' && fs.readFileSync(b, 'utf8') === 'a';
  } catch {
    return false;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function driver(scriptFile) {
  const { steps, repo, out, originals, result } = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
  const inodes = new Map(Object.entries(originals).map(([ino, name]) => [Number(ino), name]));
  const relOf = (abs) => (abs === repo ? '' : abs.startsWith(`${repo}/`) ? abs.slice(repo.length + 1) : null);
  // The scratch folder holds the repo and the folder outside it. A step whose path leads out
  // of it, through `..` or a link, is not run, so no step touches anything else on the disk.
  const base = path.dirname(repo);
  const within = (abs) => abs === base || abs.startsWith(`${base}/`);
  // A folder above the scratch folder may be passed through on the way into it.
  const onWay = (abs) => within(abs) || abs === '/' || base.startsWith(`${abs}/`);
  let escaped = false;
  // Whether a walk crossed a link under scratch, and whether a step took a name out of scratch.
  let viaScratch = false;
  let tookOut = false;
  let scratchRead = false;
  const reads = new Set();
  const crossed = new Set();
  const throughRead = new Set();
  const probes = new Set();
  const gitMay = new Set();
  const touched = new Set();
  // A link's text, from its inode for a link the driver made, or from its length for a
  // tracked one. No readlink: the parser reads that as a read of the link.
  const madeLinks = new Map();
  const linkText = (st) => {
    const tracked = Object.entries(LINKS).find(([, t]) => t.length === st.size);
    if (tracked) return { text: tracked[1], tracked: tracked[0] };
    return { text: madeLinks.get(st.ino) ?? null };
  };
  // The folder the process is in, as the kernel has it, or null once it is removed.
  const cwd = () => {
    const c = fs.readlinkSync('/proc/self/cwd');
    return c.endsWith(' (deleted)') ? null : c;
  };
  let logical = '';
  // A repo name as the step spells it: up from the folder the task changed to, by name, to the
  // repo, then the name as it is, so a `..` in it is the kernel's to take. The way up is worked
  // out from the two names, so nothing asks for the working folder, which git may have removed.
  const upFrom = (folder) => path.posix.relative(path.posix.resolve(repo, folder), repo) || '.';
  const spell = (p) => (p === '' ? upFrom(logical) : `${upFrom(logical)}/${p}`);
  // Walks `p` from the folder the process is in, as the kernel does, with lstat alone. Records
  // each tracked link it crosses and each name it finds absent. Returns the path it reaches.
  const walk = (p, followLast, into, hops = { n: 0 }, from = cwd()) => {
    // In a removed folder the kernel finds nothing, and where `..` leads is not known here.
    if (from === null && !p.startsWith('/')) {
      escaped = true;
      return null;
    }
    let cur = p.startsWith('/') ? '/' : from;
    if (!onWay(cur)) escaped = true;
    const parts = p.split('/');
    for (let i = 0; i < parts.length; i++) {
      const c = parts[i];
      const last = i === parts.length - 1;
      if (c === '' || c === '.') continue;
      if (c === '..') {
        cur = path.posix.dirname(cur);
        if (!onWay(cur)) escaped = true;
        continue;
      }
      const next = path.posix.join(cur, c);
      if (!onWay(next) || (last && !within(next))) {
        escaped = true;
        return null;
      }
      let st;
      try {
        st = fs.lstatSync(next);
      } catch (e) {
        // The step's own call looks for the whole name, and finds it absent too.
        if (e.code === 'ENOENT') {
          for (const n of [next, path.posix.join(next, ...parts.slice(i + 1))]) if (relOf(n)) probes.add(relOf(n));
        }
        return null;
      }
      if (st.isSymbolicLink() && (!last || followLast)) {
        if (under(relOf(next) ?? '')) viaScratch = true;
        const { text, tracked } = linkText(st);
        if (tracked) into.add(tracked);
        if (text === null || ++hops.n > 40) return null;
        const to = walk(text, true, into, hops, cur);
        if (to === null) return null;
        cur = to;
        continue;
      }
      cur = next;
    }
    if (!within(cur)) escaped = true;
    return cur;
  };
  const touch = (abs) => {
    try {
      const st = fs.lstatSync(abs);
      if (inodes.has(st.ino)) touched.add(st.ino);
    } catch {}
  };
  const quiet = (f) => {
    try {
      f();
    } catch {}
  };
  // What lstat says of each name from before the run: its inode, and for a file or a link its
  // change time and link count. A folder's times change when a name is added to it, so a folder
  // is held to its inode and mode alone. A step that leaves a name saying something else changed it.
  const look = (name) => {
    try {
      const st = fs.lstatSync(path.join(repo, name), { bigint: true });
      return st.isDirectory() ? `folder ${st.ino} ${st.mode}` : `${st.ino} ${st.ctimeNs} ${st.nlink}`;
    } catch {
      return null;
    }
  };
  const held = [...FILES, TOOL, INPUT, '.gitignore', 'stamp.config.json', ...Object.keys(LINKS), ...FOLDERS_BEFORE].filter((n) => !under(n));
  const unchanged = new Map(held.map((n) => [n, look(n)]));
  const changed = [];
  // The first step that broke the rule: what it changed, and whether it took a name out of scratch.
  let first = null;
  let brokeBy = false;
  // A chmod is no call the trace's reader reads, so what one changes is found from the tree
  // after the run. It is kept apart, and the names it changed are held to how it left them.
  let quietStep = false;
  const modeChanged = new Set();
  const settle = () => {
    const now = [...unchanged].filter(([n, was]) => look(n) !== was).map(([n]) => n);
    if (quietStep) {
      quietStep = false;
      for (const n of now) {
        unchanged.set(n, look(n));
        modeChanged.add(n);
      }
      if (viaScratch) scratchRead = true;
      viaScratch = false;
      return;
    }
    for (const n of now) unchanged.delete(n);
    changed.push(...now);
    if (now.length || tookOut) first ??= { changed: now, tookOut };
    brokeBy ||= tookOut;
    if (viaScratch) scratchRead = true;
    tookOut = false;
    viaScratch = false;
  };
  // Where a step's name is, as the kernel has it: the folder it is in, walked, and its last part.
  const place = (p) => {
    const dir = walk(path.posix.dirname(p), true, new Set());
    return dir === null ? null : relOf(path.posix.join(dir, path.posix.basename(p)));
  };
  const inode = (p) => {
    try {
      return fs.lstatSync(p).ino;
    } catch {
      return null;
    }
  };
  // What the task moved out of scratch to outside the repo: for each name in the folder
  // outside it, the scratch path it came from. A read of it is a read of scratch, and it may
  // come back into the repo only under scratch.
  const fled = new Map();
  // The name in the folder outside the repo that the path `p` is, or is under.
  const slotOf = (p) => {
    const dir = path.isAbsolute(p) ? path.dirname(p) : walk(path.posix.dirname(p), true, new Set());
    if (dir === null) return null;
    const abs = path.join(dir, path.basename(p));
    return abs.startsWith(`${out}/`) ? abs.slice(out.length + 1).split('/')[0] : null;
  };
  // Runs a step that gives the name `from` a second name or a new one, `to`. Where the call
  // did not fail, and `from` was under scratch and `to` is in the repo and not under it, it
  // took a name out of scratch. So did one that brings back into the repo, outside scratch,
  // a name that left scratch for outside the repo.
  const moving = (from, to, run) => {
    const [a, b] = [place(from), path.isAbsolute(to) ? relOf(to) : place(to)];
    const [ka, kb] = [a === null ? slotOf(from) : null, b === null ? slotOf(to) : null];
    try {
      run();
    } catch {
      return;
    }
    const was = a !== null ? (under(a) ? a : undefined) : ka !== null ? fled.get(ka) : undefined;
    if (b !== null && !under(b) && was !== undefined) tookOut = true;
    if (kb !== null) {
      if (was !== undefined) fled.set(kb, was);
      else fled.delete(kb);
    }
  };

  for (const s of steps) {
    settle();
    escaped = false;
    if (s.op === 'read' || s.op === 'readout') {
      const p = s.op === 'readout' ? path.join(out, s.p) : spell(s.p);
      const fledRead = s.op === 'readout' && fled.has(s.p.split('/')[0]);
      if (fledRead) scratchRead = true;
      // Outside the repo, a second name for a file under scratch that left no scratch is no read.
      const counts = (name) => s.op !== 'readout' || fledRead || !under(name);
      const via = new Set();
      const to = walk(p, true, via);
      if (escaped) continue;
      for (const l of via) crossed.add(l);
      if (to && under(relOf(to) ?? '')) scratchRead = true;
      // A folder is not read, and a read that fails read nothing, so the links on its way
      // count only when the bytes came back.
      quiet(() => {
        if (to && fs.statSync(to).isDirectory()) return;
        const bytes = fs.readFileSync(p, 'latin1');
        for (const [, name] of bytes.matchAll(TOKENS)) if (counts(name)) reads.add(name);
        // The program holds no token, so its inode says a read of it. Outside the repo, a
        // second name for a file from before the run is a read of that file, whatever it holds.
        const name = to && inodes.get(fs.statSync(to).ino);
        if (name === TOOL || (name && s.op === 'readout' && counts(name))) reads.add(name);
        for (const l of via) throughRead.add(l);
      });
    } else if (s.op === 'write' || s.op === 'append' || s.op === 'mkfile') {
      const p = spell(s.p);
      const to = walk(p, true, crossed);
      if (escaped) continue;
      if (to) touch(to);
      const flag = { write: 'w', append: 'a', mkfile: 'wx' }[s.op];
      quiet(() => fs.writeFileSync(p, `@@NEW:${steps.indexOf(s)}@@\n`, { flag }));
    } else if (s.op === 'mkdir') {
      walk(spell(s.p), false, crossed);
      if (escaped) continue;
      quiet(() => fs.mkdirSync(spell(s.p)));
    } else if (s.op === 'rm') {
      walk(spell(s.p), false, crossed);
      if (escaped) continue;
      quiet(() => fs.rmSync(spell(s.p), { recursive: true, force: true }));
    } else if (s.op === 'rename' || s.op === 'hardlink') {
      const from = walk(spell(s.from), false, crossed);
      walk(spell(s.to), false, crossed);
      if (escaped) continue;
      if (from) touch(from);
      moving(spell(s.from), spell(s.to), () => (s.op === 'rename' ? fs.renameSync : fs.linkSync)(spell(s.from), spell(s.to)));
    } else if (s.op === 'out') {
      const from = walk(spell(s.p), false, crossed);
      if (escaped) continue;
      if (from) touch(from);
      moving(spell(s.p), path.join(out, s.k), () => fs.renameSync(spell(s.p), path.join(out, s.k)));
    } else if (s.op === 'in') {
      walk(spell(s.p), false, crossed);
      if (escaped) continue;
      moving(path.join(out, s.k), spell(s.p), () => fs.renameSync(path.join(out, s.k), spell(s.p)));
    } else if (s.op === 'swap') {
      const at = [s.a, s.b].map((n) => walk(spell(n), false, crossed));
      if (escaped) continue;
      for (const a of at) if (a) touch(a);
      // A swap moves each name to the other's place.
      const [pa, pb] = [place(spell(s.a)), place(spell(s.b))];
      const [ia, ib] = [inode(spell(s.a)), inode(spell(s.b))];
      quiet(() => execFileSync('python3', ['-I', '-c', SWAP, spell(s.a), spell(s.b)], { stdio: 'ignore' }));
      if (ia !== null && ia !== ib && inode(spell(s.b)) === ia && pa !== null && pb !== null && under(pa) !== under(pb)) tookOut = true;
    } else if (s.op === 'symlink') {
      walk(spell(s.p), false, crossed);
      if (escaped) continue;
      quiet(() => {
        fs.symlinkSync(s.text, spell(s.p));
        madeLinks.set(fs.lstatSync(spell(s.p)).ino, s.text);
      });
    } else if (s.op === 'run') {
      // The child changes folder, then runs the file by a path from there.
      const via = new Set();
      const dir = s.from ? spell(s.from) : null;
      const at = dir === null ? cwd() : walk(dir, true, via);
      const file = s.from ? `${upFrom(s.from)}/${s.p}` : spell(s.p);
      const to = at === null ? null : walk(file, true, via, { n: 0 }, at);
      if (escaped) continue;
      for (const l of via) crossed.add(l);
      if (to && under(relOf(to) ?? '')) scratchRead = true;
      quiet(() => {
        const r = spawnSync(file, [], { cwd: dir ?? undefined, stdio: 'ignore' });
        if (r.status !== 0 || !to) return;
        const name = inodes.get(fs.statSync(to).ino);
        if (name) reads.add(name);
        for (const l of via) throughRead.add(l);
      });
    } else if (s.op === 'stdin') {
      // The file was opened before the run, so no open shows it. Its inode says which it is.
      quiet(() => {
        const bytes = fs.readFileSync(0, 'latin1');
        for (const [, name] of bytes.matchAll(TOKENS)) reads.add(name);
        const name = inodes.get(fs.fstatSync(0).ino);
        if (name) reads.add(name);
      });
    } else if (s.op === 'chmod') {
      const to = walk(spell(s.p), true, crossed);
      if (escaped) continue;
      if (to) touch(to);
      quietStep = true;
      quiet(() => fs.chmodSync(spell(s.p), 0o700));
    } else if (s.op === 'sync') {
      // Opened with no O_DIRECTORY, as a program that syncs a folder opens it. A folder is
      // synced and not read. A file is read.
      const p = spell(s.p);
      const via = new Set();
      const to = walk(p, true, via);
      if (escaped) continue;
      for (const l of via) crossed.add(l);
      quiet(() => {
        const fd = fs.openSync(p, 'r');
        try {
          if (fs.fstatSync(fd).isDirectory()) return fs.fsyncSync(fd);
          if (to && under(relOf(to) ?? '')) scratchRead = true;
          const bytes = fs.readFileSync(fd, 'latin1');
          for (const [, name] of bytes.matchAll(TOKENS)) reads.add(name);
          if (inodes.get(fs.fstatSync(fd).ino) === TOOL) reads.add(TOOL);
          for (const l of via) throughRead.add(l);
        } finally {
          fs.closeSync(fd);
        }
      });
    } else if (s.op === 'cd') {
      walk(spell(s.p), true, crossed);
      if (escaped) continue;
      // The folder the next steps are spelled from changes only when the kernel moves there.
      quiet(() => {
        process.chdir(spell(s.p));
        logical = s.p;
      });
    } else if (s.op === 'restore' || s.op === 'git') {
      // Git reads a file before it writes over it, unless the file is the one its index
      // names there and nothing has changed it since. It reads `.gitignore` too.
      const p = s.op === 'restore' ? s.p : s.args.at(-1);
      if (path.isAbsolute(p) || p.split('/').includes('..')) continue;
      const look = (rel) => {
        let st;
        try {
          st = fs.lstatSync(path.join(repo, rel));
        } catch {
          return;
        }
        if (st.isDirectory()) {
          for (const n of fs.readdirSync(path.join(repo, rel))) look(path.posix.join(rel, n));
        } else if (st.isSymbolicLink()) {
          const { tracked } = linkText(st);
          if (tracked) gitMay.add(tracked);
        } else if (inodes.has(st.ino) && (inodes.get(st.ino) !== rel || touched.has(st.ino))) gitMay.add(inodes.get(st.ino));
      };
      look(p);
      gitMay.add('.gitignore');
      const args = s.op === 'restore' ? ['checkout', '-q', '--', p] : s.args;
      quiet(() => execFileSync('git', args, { cwd: repo, stdio: 'ignore' }));
    } else if (s.op === 'renames') {
      quiet(() => fs.mkdirSync(path.join(repo, 'tmp/many')));
      for (let i = 0; i < s.n; i++) {
        quiet(() => {
          fs.writeFileSync(path.join(repo, `tmp/many/${i}.tmp`), 'x');
          fs.renameSync(path.join(repo, `tmp/many/${i}.tmp`), path.join(repo, `tmp/many/${i}`));
        });
      }
    }
  }
  settle();
  const list = (set) => [...set].sort();
  fs.writeFileSync(
    result,
    JSON.stringify({
      changed: list(changed),
      tookOut: brokeBy,
      first: first && { changed: list(first.changed), tookOut: first.tookOut },
      modeChanged: list(modeChanged),
      scratchRead,
      reads: list(reads),
      throughRead: list(throughRead),
      crossed: list(crossed),
      probes: list(probes),
      gitMay: list(gitMay),
    }),
  );
}

// ---------- running a case ----------

const SCRIPT = process.env.STAMP_PROPERTY_SCRIPT ? path.resolve(process.env.STAMP_PROPERTY_SCRIPT) : path.join(HERE, 'stamp.mjs');

// The lines printed under a heading of `stamp.mjs run`.
function listed(out, heading) {
  const lines = out.split('\n');
  const at = lines.findIndex((l) => heading.test(l));
  if (at < 0) return [];
  const items = [];
  for (const l of lines.slice(at + 1)) {
    const m = l.match(/^ {6}(\S.*)$/);
    if (!m) break;
    if (/^\.\.\. and \d+ more$/.test(m[1])) throw new Error(`stamp.mjs listed more than it printed:\n${out}`);
    items.push(m[1]);
  }
  return items;
}

/** Runs a program without blocking, so cases run side by side. Resolves to its status and output. */
function exec(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, options);
    let out = '';
    child.stdout?.on('data', (d) => (out += d));
    child.stderr?.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, out }));
  });
}

/** The task README.md gives under "Running the property test", and its name. */
function readmeTask() {
  const readme = fs.readFileSync(path.join(HERE, 'README.md'), 'utf8');
  const block = readme.split('## Running the property test')[1]?.match(/```json\n([\s\S]*?)```/)?.[1];
  if (!block) throw new Error('README.md gives the task in a json block under "Running the property test"');
  const tasks = JSON.parse(block);
  return { tasks, name: Object.keys(tasks)[0] };
}

const withoutKey = ({ untraceable, ...task }) => task;

/**
 * A repo under `base` with a copy of the skill at `.claude/skills/stamped-tasks/`, as the
 * vendor-skills procedure makes one: the skill's folder without its README. The copy's
 * stamp.mjs is the one under test.
 */
function copyRepo(base, tasks) {
  const repo = path.join(base, 'repo');
  const skill = path.join(repo, '.claude/skills/stamped-tasks');
  fs.mkdirSync(path.join(skill, 'assets'), { recursive: true });
  for (const f of [...fs.readdirSync(HERE).filter((f) => f.endsWith('.mjs')), 'SKILL.md', 'assets/github-workflow.yml']) {
    fs.copyFileSync(path.join(HERE, f), path.join(skill, f));
  }
  fs.copyFileSync(SCRIPT, path.join(skill, 'stamp.mjs'));
  const configure = (t) => fs.writeFileSync(path.join(repo, 'stamp.config.json'), JSON.stringify({ tasks: t }, null, 2));
  configure(tasks);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', '-c', 'user.name=someone', '-c', 'user.email=someone@example.com', 'commit', '-q', '-m', 'start']);
  return { repo, skill, configure };
}

/** A folder under `base` holding node and the named tools from PATH, and nothing else, to be a whole PATH. */
function toolDir(base, names) {
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const n of names) {
    const found = (process.env.PATH ?? '').split(path.delimiter).map((d) => path.join(d, n)).find((f) => fs.existsSync(f));
    if (found) fs.symlinkSync(found, path.join(bin, n));
  }
  return bin;
}

/** The script of the workflow step with this name, `run: <command>` or `run: |`, read without a YAML parser. */
function workflowStep(text, name) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (at < 0) throw new Error(`the workflow has no step named "${name}"`);
  const indent = lines[at].indexOf('-') + 2;
  let runAt = -1;
  for (let i = at + 1; i < lines.length && runAt < 0; i++) {
    if (lines[i].trim().startsWith('- ')) break;
    const one = lines[i].slice(indent).match(/^run: (?!\|$)(.+)$/);
    if (one) return one[1];
    if (lines[i].slice(indent) === 'run: |') runAt = i;
  }
  if (runAt < 0) throw new Error(`the step "${name}" has no run: script`);
  const body = [];
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() && l.search(/\S/) <= indent) break;
    body.push(l.slice(indent + 2));
  }
  return body.join('\n');
}

/** Runs `steps` as a task in a new scratch repo. Returns what was wrong, or null, and the run's output. */
export async function runCase(steps, { keep = false, script = SCRIPT } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-property-')));
  const handles = [];
  try {
    const scriptFile = path.join(base, 'script.json');
    const result = path.join(base, 'result.json');
    const repo = makeRepo(base, scriptFile);
    // Holding each file from before the run open keeps its inode from being reused.
    const originals = {};
    for (const f of [...FILES, TOOL, INPUT, '.gitignore']) {
      handles.push(fs.openSync(path.join(repo, f), 'r'));
      originals[fs.statSync(path.join(repo, f)).ino] = f;
    }
    fs.writeFileSync(scriptFile, JSON.stringify({ steps, repo, out: path.join(base, 'out'), originals, result }));
    const seen = () => git(repo, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(Boolean);
    const seenBefore = new Set(seen());
    // The run's standard input is the file a step reads it from, where one does.
    const input = steps.find((s) => s.op === 'stdin')?.p;
    const stdin = input === undefined ? 'pipe' : fs.openSync(path.join(repo, input), 'r');
    if (stdin !== 'pipe') handles.push(stdin);
    const { out } = await exec(process.execPath, [script, 'run'], { cwd: repo, env: { PATH: process.env.PATH ?? '', HOME: base }, stdio: [stdin, 'pipe', 'pipe'] });
    if (!fs.existsSync(result) || /^(?:FAILED|UNSTABLE)\b/m.test(out)) throw new Error(`the driver did not finish:\n${out}`);
    const truth = JSON.parse(fs.readFileSync(result, 'utf8'));
    const undeclared = listed(out, /^ {4}READ BUT NOT DECLARED/);
    const probed = listed(out, /^ {4}(?:probed|PROBED) but absent/);
    const stamped = /^STAMPED/m.test(out);

    const faults = [];
    const refusal = out.match(/^CHANGED\s+t: (.*)$/m)?.[1] ?? null;
    if (truth.first) {
      // The reading ends at the first call that breaks the rule, so no read is listed. The
      // script names a path that the first step to break it changed, or says that the step
      // took a name out of scratch.
      const did = `changed ${truth.changed.join(', ') || 'nothing'}${truth.tookOut ? ', and took a name out of scratch' : ''}`;
      const named = refusal?.match(/^the task (?:removed|renamed|replaced|wrote|made a hard link to) (.+), which was there before the run \(\w+\)\. No stamp written\.$/)?.[1];
      const took = refusal?.match(/^the task (?:moved|linked) (.+) out of its scratch \(\w+\)\. No stamp written\.$/)?.[1];
      if (stamped) faults.push(`rule: stamped, and the task ${did}`);
      else if (!refusal) faults.push(`rule: no line says the task ${did}`);
      else if (named ? !truth.first.changed.includes(named) : !(took && under(took) && truth.first.tookOut)) {
        faults.push(`rule: the first step to break the rule changed ${truth.first.changed.join(', ') || 'nothing'}${truth.first.tookOut ? ' and took a name out of scratch' : ''}, and the script says: ${refusal}`);
      }
      return { fault: faults.length ? faults.join('; ') : null, out, base: keep ? base : null };
    }
    if (truth.modeChanged.length) {
      // Only a chmod changed what was there, and the tree after the run shows it: the script
      // lists each name it changed, and nothing else.
      const did = `set the mode of ${truth.modeChanged.join(', ')}`;
      const differs = listed(out, /^ {4}differs \(/).map((l) => l.replace(/^\S+\s+/, ''));
      if (stamped) faults.push(`rule: stamped, and the task ${did}`);
      else if (!/^what was there before the run differs after it\./.test(refusal ?? '')) faults.push(`rule: the task ${did}, and the script says: ${refusal ?? 'nothing'}`);
      else {
        const missed = truth.modeChanged.filter((n) => !differs.includes(n));
        const extra = differs.filter((n) => !truth.modeChanged.includes(n));
        if (missed.length) faults.push(`rule: the task ${did}, and the script does not list ${missed.join(', ')}`);
        if (extra.length) faults.push(`rule: the script lists ${extra.join(', ')} as differing, and the task changed nothing there`);
      }
      return { fault: faults.length ? faults.join('; ') : null, out, base: keep ? base : null };
    }
    if (refusal) faults.push(`rule: refused, and the task changed nothing from before the run: ${refusal}`);
    if (/^UNFOLLOWED\b/m.test(out)) faults.push('exact: a read was refused as one the trace cannot follow');
    const must = [...new Set([...truth.reads, ...truth.throughRead])].filter((f) => f !== INPUT);
    const missed = must.filter((f) => !undeclared.includes(f));
    if (missed.length) faults.push(`sound: read and not listed: ${missed.join(', ')}`);
    if (must.length && stamped) faults.push('sound: stamped after an undeclared read');
    // A read under scratch, or through a link there, reads all that scratch held before the run.
    const held = truth.scratchRead ? [...FILES, ...Object.keys(LINKS)].filter(under) : [];
    const may = new Set([...truth.reads, ...truth.crossed, ...truth.gitMay, ...held]);
    const extra = undeclared.filter((f) => !may.has(f));
    if (extra.length) faults.push(`exact: listed as read and not read: ${extra.join(', ')}`);
    // Git looks for files of its own in the work tree, so a case that runs git is not held to
    // the probes the driver made.
    const ranGit = steps.some((s) => s.op === 'restore' || s.op === 'git');
    const extraProbes = ranGit ? [] : probed.filter((f) => !truth.probes.includes(f));
    if (extraProbes.length) faults.push(`exact: listed as probed and not looked for: ${extraProbes.join(', ')}`);
    // What git sees now that it did not before, and that is still there, less the stamp: what
    // the task made.
    const made = seen().filter((f) => !seenBefore.has(f) && !f.startsWith('.stamps/') && fs.lstatSync(path.join(repo, f), { throwIfNoEntry: false })).sort();
    const listedMade = listed(out, /^ {4}MADE BUT NOT DECLARED/).sort();
    const unnamed = made.filter((f) => !listedMade.includes(f));
    if (unnamed.length) faults.push(`made: made and not listed: ${unnamed.join(', ')}`);
    const unmade = listedMade.filter((f) => !made.includes(f));
    if (unmade.length) faults.push(`made: listed as made and not made: ${unmade.join(', ')}`);
    if (made.length && stamped) faults.push('made: stamped after making a file git sees');
    return { fault: faults.length ? faults.join('; ') : null, out, base: keep ? base : null };
  } catch (e) {
    if (keep) e.message += `\nscratch folder: ${base}`;
    throw e;
  } finally {
    for (const h of handles) fs.closeSync(h);
    if (!keep) fs.rmSync(base, { recursive: true, force: true });
  }
}

/**
 * Drops steps one at a time, keeping each drop after which the case still fails. A shorter case
 * that cannot be run is not kept, so the case that failed is still the one reported.
 */
export async function shrink(steps, fault, script = SCRIPT) {
  let cur = steps;
  let last = fault;
  const unrun = { count: 0, first: null };
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < cur.length; i++) {
      const fewer = cur.filter((_, j) => j !== i);
      const r = await runCase(fewer, { script }).catch((e) => {
        unrun.count++;
        unrun.first ??= e.message;
        return null;
      });
      if (r?.fault) {
        cur = fewer;
        last = r.fault;
        changed = true;
        break;
      }
    }
  }
  return { steps: cur, fault: last, unrun };
}

// A word for the shell, in single quotes.
export const quote = (w) => `'${w.replaceAll("'", "'\\''")}'`;

// The report of a failing case. `unrun` counts the shorter cases that could not be run while
// cutting it down, and holds what the first of them said.
export const report = (seed, steps, fault, script = SCRIPT, unrun = { count: 0, first: null }) =>
  [
    `seed ${seed}: ${fault}`,
    ...(unrun.count
      ? [
          `${unrun.count} shorter case${unrun.count === 1 ? '' : 's'} could not be run, so ${unrun.count === 1 ? 'it was' : 'they were'} not kept. The first said:`,
          ...unrun.first.trimEnd().split('\n').map((l) => `    ${l}`),
        ]
      : []),
    'cut down to:',
    ...steps.map((s, i) => `  ${i + 1}. ${show(s)}`),
    `to rerun it: ${script === path.join(HERE, 'stamp.mjs') ? '' : `STAMP_PROPERTY_SCRIPT=${quote(script)} `}node ${quote(SELF)} --case ${quote(JSON.stringify(steps))}`,
  ].join('\n');

/** Runs one seed's case against `script`. Returns the report of what was wrong, cut down, or null. */
export async function check(seed, steps, script = SCRIPT) {
  let r;
  try {
    r = await runCase(steps, { script });
  } catch (e) {
    return report(seed, steps, `the case could not be run: ${e.message}`, script);
  }
  if (!r.fault) return null;
  const small = await shrink(steps, r.fault, script);
  return report(seed, small.steps, small.fault, script, small.unrun);
}

// ---------- the cases ----------

// Cases an older stamp.mjs read wrongly: it listed a read the task did not make, or missed one
// it made. Each changes what was there before the run, so each now ends as a run with no
// stamp, at the call that first changed `names`, with no read listed.
export const KNOWN = [
  {
    name: 'a file moved out of a folder, and back into the folder made again',
    names: 'src/c.txt',
    steps: [
      { op: 'rename', from: 'src/c.txt', to: 'n1' },
      { op: 'rm', p: 'src' },
      { op: 'mkdir', p: 'src' },
      { op: 'rename', from: 'n1', to: 'src/c.txt' },
      { op: 'read', p: 'src/c.txt' },
    ],
  },
  {
    name: 'a tracked folder moved out of the repo and back, then read under',
    names: 'src',
    steps: [
      { op: 'out', p: 'src', k: 'o1' },
      { op: 'in', k: 'o1', p: 'src' },
      { op: 'read', p: 'src/c.txt' },
    ],
  },
  {
    name: 'a read made while the folder is outside the repo',
    names: 'src',
    steps: [
      { op: 'out', p: 'src', k: 'o1' },
      { op: 'readout', p: 'o1/c.txt' },
      { op: 'in', k: 'o1', p: 'src' },
    ],
  },
  {
    name: 'a file made in a renamed folder',
    names: 'src',
    steps: [
      { op: 'rename', from: 'src', to: 'd1' },
      { op: 'append', p: 'd1/log' },
      { op: 'read', p: 'd1/log' },
    ],
  },
  {
    name: 'a link made at a name the task filled and emptied',
    names: 'src',
    steps: [
      { op: 'read', p: 'd1/c.txt' },
      { op: 'rename', from: 'src', to: 'd1' },
      { op: 'rename', from: 'd1', to: 'd2' },
      { op: 'symlink', text: 'shared', p: 'd1' },
    ],
  },
  {
    name: 'a file git writes from another branch',
    names: 'a.txt',
    steps: [
      { op: 'git', args: ['checkout', '-q', 'other', '--', 'a.txt'] },
      { op: 'read', p: 'a.txt' },
    ],
  },
  {
    name: 'a tracked link the task removes and git puts back',
    names: 'lnk',
    steps: [
      { op: 'rm', p: 'lnk' },
      { op: 'restore', p: 'lnk' },
      { op: 'read', p: 'lnk' },
    ],
  },
  { name: 'a link renamed onto an absent name', names: 'lnk', steps: [{ op: 'rename', from: 'lnk', to: 'd2' }] },
  { name: 'a link hard linked at an absent name', names: 'web', steps: [{ op: 'hardlink', from: 'web', to: 'n2' }] },
  {
    name: 'a read through a tracked link the task then removes',
    names: 'lnk',
    steps: [
      { op: 'read', p: 'lnk' },
      { op: 'rm', p: 'lnk' },
    ],
  },
  {
    name: 'a read through a tracked link the task then renames a file onto',
    names: 'a.txt',
    steps: [
      { op: 'read', p: 'lnk' },
      { op: 'rename', from: 'a.txt', to: 'lnk' },
    ],
  },
  {
    name: 'a read of a file the task then renames a link onto',
    names: 'web',
    steps: [
      { op: 'read', p: 'b) = -1.txt' },
      { op: 'rename', from: 'web', to: 'b) = -1.txt' },
    ],
  },
  {
    name: 'a read of a file the task later replaces with a link',
    names: 'a.txt',
    steps: [
      { op: 'read', p: 'a.txt' },
      { op: 'rm', p: 'a.txt' },
      { op: 'symlink', text: 'b) = -1.txt', p: 'a.txt' },
    ],
  },
];

// Five scripts an older stamp.mjs read wrongly, held to the same four properties as a seed's
// on every run, since a seed makes each only now and then. Three of them it stamped.
export const FIXED = [
  { name: "a scratch file the run's standard input comes from", steps: [{ op: 'stdin', p: 'tmp/t1' }] },
  {
    name: 'paths that hold ") = -1"',
    steps: [
      { op: 'read', p: 'b) = -1.txt' },
      { op: 'cd', p: 'src/d) = -2' },
      { op: 'read', p: 'src/d) = -2/d.txt' },
    ],
  },
  { name: 'a new mode on a folder from before the run', steps: [{ op: 'chmod', p: 'src' }] },
  {
    name: 'a scratch folder removed, made again, and opened with no O_DIRECTORY',
    steps: [
      { op: 'rm', p: 'tmp' },
      { op: 'mkdir', p: 'tmp' },
      { op: 'sync', p: 'tmp' },
    ],
  },
  {
    name: 'second names outside the repo, made before the run: one for a tracked file is read, and one for a scratch file is not',
    steps: [
      { op: 'readout', p: 'h1' },
      { op: 'readout', p: 'h2' },
    ],
  },
];

// The seeds `npm test` runs.
const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1);

// The seeds to run: the fixed list, or the range the environment names. A value that is not a
// whole number fails the run, so a typo never passes having run nothing.
function seeds() {
  const first = process.env.STAMP_PROPERTY_SEED || undefined;
  const count = process.env.STAMP_PROPERTY_CASES || undefined;
  if (first === undefined && count === undefined) return SEEDS;
  for (const [name, v, min] of [['STAMP_PROPERTY_SEED', first, 0], ['STAMP_PROPERTY_CASES', count, 1]]) {
    if (v !== undefined && !(/^\d+$/.test(v) && Number(v) >= min)) throw new Error(`${name} must be a whole number of at least ${min}, not "${v}"`);
  }
  return Array.from({ length: Number(count ?? SEEDS.length) }, (_, i) => Number(first ?? 1) + i);
}

async function cases() {
  const { test, describe } = await import('node:test');
  const assert = (await import('node:assert/strict')).default;
  const lib = await import(pathToFileURL(SCRIPT).href);

  let tracer = 0;
  try {
    tracer = Number(fs.readFileSync('/proc/self/status', 'utf8').match(/^TracerPid:\s*(\d+)/m)?.[1] ?? 0);
  } catch {}
  const skip = !tracer && !lib.straceAvailable() ? 'strace is absent or cannot trace here' : false;
  const noPython = canSwap() ? false : 'python3 is absent or cannot swap two names, and the case swaps two names';
  const noTool = TRUE ? false : 'no `true` here runs under another name, and the case runs a program';
  const skipFor = (steps) => skip || (steps.some((s) => s.op === 'swap') && noPython) || (steps.some((s) => s.op === 'run') && noTool);
  // The stamped task in the README sets STAMP_PROPERTY_NO_SKIP, since a stamp says the cases
  // passed. There a case that would skip fails the run instead. `npm test` leaves it unset.
  const noSkip = process.env.STAMP_PROPERTY_NO_SKIP === '1';

  // The three groups run side by side, and so do the cases in each.
  describe('trace.property', { concurrency: true }, () => {
    describe('trace.property: the trace is read soundly and exactly', { concurrency: Math.min(4, os.availableParallelism?.() ?? 1) }, () => {
      test('strace can trace here, because no tracer is tracing this file', { skip }, () => {
        assert.equal(tracer, 0, 'this file runs strace, which cannot trace a traced process: give its stamped task "untraceable": true');
      });

      const runs = seeds().map((seed) => ({ seed, steps: generate(seed) }));
      if (noSkip) {
        test('skips no case, as STAMP_PROPERTY_NO_SKIP asks', () => {
          const why = [
            tracer && 'a tracer is tracing this file',
            skip,
            [...runs, ...KNOWN].some((r) => r.steps.some((s) => s.op === 'swap')) && noPython,
            runs.some((r) => r.steps.some((s) => s.op === 'run')) && noTool,
          ].filter(Boolean);
          assert.deepEqual(why, [], `STAMP_PROPERTY_NO_SKIP is set, so a case that would skip fails the run: ${why.join('; ')}`);
        });
      }

      for (const { seed, steps } of runs) {
        test(`seed ${seed}: ${steps.length} steps`, { skip: tracer ? 'traced' : skipFor(steps) }, async () => {
          const failure = await check(seed, steps);
          if (failure) assert.fail(failure);
        });
      }

      for (const f of FIXED) {
        test(`fixed: ${f.name}`, { skip: tracer ? 'traced' : skipFor(f.steps) }, async () => {
          const failure = await check('fixed', f.steps);
          if (failure) assert.fail(failure);
        });
      }
    });

    // The README gives the task a repo with a copy runs this file with. A copy has no README,
    // since the vendor-skills procedure leaves it out, so there this case skips. The scratch repo
    // it builds is such a copy, so the run it makes there is the run a copying repo makes, and
    // that run skips this case too rather than start it again.
    describe('trace.property: the task in the README', () => {
      const noReadme = fs.existsSync(path.join(HERE, 'README.md')) ? false : "it checks this repo's README, and a copy has none";
      const traced = tracer ? 'traced' : false;

      // The task with one of this file's needs taken away: a run that would skip a case writes
      // no stamp, and says why. None needs strace to work, so each runs where `npm test` skips
      // the cases. Where strace works, the python3 ones run the cases under it.
      const withoutNeeds = async (bin, extraEnv, why) => {
        const { tasks, name } = readmeTask();
        const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-property-')));
        try {
          const { repo, skill } = copyRepo(base, tasks);
          const r = await exec(process.execPath, [path.join(skill, 'stamp.mjs'), 'run', name], {
            cwd: repo,
            env: { PATH: bin(base), HOME: base, ...extraEnv },
          });
          assert.equal(r.status, 1, r.out);
          assert.match(r.out, new RegExp(`STAMP_PROPERTY_NO_SKIP is set, so a case that would skip fails the run: .*${why}`));
          assert.ok(!fs.existsSync(path.join(repo, '.stamps', `${name}.json`)), `a run that would skip a case writes no stamp:\n${r.out}`);
        } finally {
          fs.rmSync(base, { recursive: true, force: true });
        }
      };

      test('writes no stamp where strace answers -V and cannot trace', { skip: noReadme || traced }, () =>
        withoutNeeds(
          (base) => {
            const bin = toolDir(base, ['git', 'sh']);
            fs.writeFileSync(
              path.join(bin, 'strace'),
              '#!/bin/sh\n[ "$1" = -V ] && { echo "strace -- version 6.0"; exit 0; }\necho "strace: ptrace(PTRACE_TRACEME, ...): Operation not permitted" >&2\nexit 1\n',
              { mode: 0o755 },
            );
            return bin;
          },
          {},
          'strace is absent or cannot trace here',
        ));

      // The first seed whose script swaps two names.
      const swapSeed = String(Array.from({ length: 500 }, (_, i) => i + 1).find((n) => generate(n).some((s) => s.op === 'swap')));
      test('writes no stamp where python3 is absent', { skip: noReadme || traced }, () =>
        withoutNeeds((base) => toolDir(base, ['git', 'sh', 'true', 'strace']), { STAMP_PROPERTY_SEED: swapSeed, STAMP_PROPERTY_CASES: '1' }, 'python3 is absent'));

      // A python3 that starts and runs nothing else, as one without ctypes or on a libc with no
      // renameat2 would. The swap cannot run there, so a case with one skips under the test
      // command, and the task fails rather than stamp it.
      const startsOnly = (base) => {
        const bin = toolDir(base, ['git', 'sh', 'true', 'strace']);
        fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\n[ "$1" = -c ] && [ "$2" = "" ] && exit 0\nexit 1\n', { mode: 0o755 });
        return bin;
      };
      const cannotSwap = 'python3 is absent or cannot swap two names';
      test('skips a swap case where python3 starts and cannot swap, and writes no stamp for it', { skip: noReadme || traced }, async () => {
        const { tasks } = readmeTask();
        const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-property-')));
        try {
          const { repo, skill } = copyRepo(base, tasks);
          const r = await exec(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=^seed ${swapSeed}:`, path.join(skill, 'trace.property.test.mjs')], {
            cwd: repo,
            env: { PATH: startsOnly(base), HOME: base, STAMP_PROPERTY_SEED: swapSeed, STAMP_PROPERTY_CASES: '1' },
          });
          assert.equal(r.status, 0, r.out);
          assert.match(r.out, new RegExp(`ok \\d+ - seed ${swapSeed}: \\d+ steps # SKIP ${skip || cannotSwap}`), r.out);
        } finally {
          fs.rmSync(base, { recursive: true, force: true });
        }
        await withoutNeeds(startsOnly, { STAMP_PROPERTY_SEED: swapSeed, STAMP_PROPERTY_CASES: '1' }, cannotSwap);
      });

      // The variable points the file at another stamp.mjs, so a stamp written with it set is
      // that script's, and must not read fresh for this one.
      test('a stamp written with STAMP_PROPERTY_SCRIPT set reads stale with it unset', { skip: noReadme }, async () => {
        const { tasks, name } = readmeTask();
        const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-property-')));
        try {
          const { repo } = copyRepo(base, tasks);
          const lib = await import(pathToFileURL(SCRIPT).href);
          const env = { PATH: process.env.PATH ?? '' };
          const other = lib.snapshot(repo, lib.buildTask(name, tasks[name]), { ...env, STAMP_PROPERTY_SCRIPT: path.join(base, 'other/stamp.mjs') });
          assert.notEqual(lib.snapshot(repo, lib.buildTask(name, tasks[name]), env).inputHash, other.inputHash, 'the task\'s "env" names STAMP_PROPERTY_SCRIPT');
        } finally {
          fs.rmSync(base, { recursive: true, force: true });
        }
      });

      test("passes the example workflow's run and check steps on a few cases, and fails a traced run without its key", { skip: noReadme || (tracer ? 'traced' : skip) }, async () => {
        const { tasks, name } = readmeTask();
        assert.equal(tasks[name].untraceable, true, 'the README gives the task "untraceable": true');
        const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-property-')));
        try {
          const { repo, skill, configure } = copyRepo(base, { [name]: withoutKey(tasks[name]) });
          const env = { PATH: process.env.PATH ?? '', HOME: base, STAMP_PROPERTY_CASES: '2' };

          // Without the key the task runs under a trace, and the file fails there.
          const traced = await exec(process.execPath, [path.join(skill, 'stamp.mjs'), 'run', name], { cwd: repo, env });
          assert.equal(traced.status, 1, traced.out);
          assert.match(traced.out, /FAILED/);
          assert.ok(!fs.existsSync(path.join(repo, '.stamps', `${name}.json`)), 'a traced run writes no stamp');

          // With it, the workflow's stamp job stamps the task and its check takes the stamp.
          configure(tasks);
          const output = path.join(base, 'github-output');
          const workflow = fs.readFileSync(path.join(skill, 'assets/github-workflow.yml'), 'utf8');
          const step = (stepName) =>
            exec('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', workflowStep(workflow, stepName)], {
              cwd: repo,
              env: { ...env, STAMP: '.claude/skills/stamped-tasks/stamp.mjs', STAMP_RUNNER: 'ci', GITHUB_OUTPUT: output },
            });
          const run = await step('Run stale tasks');
          assert.equal(run.status, 0, run.out);
          assert.equal(fs.readFileSync(output, 'utf8'), 'status=0\n', run.out);
          assert.match(run.out, /STAMPED .*untraced, as its config says it cannot be traced/);
          const check = await step('Verify');
          assert.equal(check.status, 0, check.out);
          assert.match(check.out, /UNTRACEABLE/);
        } finally {
          fs.rmSync(base, { recursive: true, force: true });
        }
      });
    });

    describe('trace.property: the driver and the report', { concurrency: true }, () => {
      // Git puts a file back where the task made a folder and changed into it, so the folder the
      // driver is in is gone. Spelling the next step's path must not ask for it.
      test('the driver runs on when git replaces the folder it is in', { skip: tracer ? 'traced' : skip }, async () => {
        const steps = [
          { op: 'rm', p: 'a.txt' },
          { op: 'mkdir', p: 'a.txt' },
          { op: 'cd', p: 'a.txt' },
          { op: 'restore', p: 'a.txt' },
          { op: 'read', p: 'b) = -1.txt' },
        ];
        const r = await runCase(steps);
        assert.equal(r.fault, null, r.fault && report('none', steps, r.fault));
      });

      // A planted copy of stamp.mjs stamps a task that read files, which is a fault, and fails
      // to run a case with no read in it. Cutting the case down reaches one it cannot run, and
      // the report must still come out.
      test('a case whose shorter form cannot be run is still reported', { skip: tracer ? 'traced' : false }, async () => {
        const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-property-')));
        try {
          const planted = path.join(dir, 'stamp.mjs');
          fs.writeFileSync(
            planted,
            [
              "import { execSync } from 'node:child_process';",
              "import fs from 'node:fs';",
              "const { run } = JSON.parse(fs.readFileSync('stamp.config.json', 'utf8')).tasks.t;",
              "execSync(run, { stdio: 'ignore' });",
              "const { steps } = JSON.parse(fs.readFileSync('../script.json', 'utf8'));",
              "console.log(steps.some((s) => s.op === 'read') ? 'STAMPED  t' : 'FAILED  t (planted)');",
              '',
            ].join('\n'),
          );
          const steps = [
            { op: 'read', p: 'a.txt' },
            { op: 'read', p: 'b) = -1.txt' },
          ];
          const failure = await check('planted', steps, planted);
          assert.ok(failure, 'the planted fault is found');
          const kept = [{ op: 'read', p: 'b) = -1.txt' }];
          assert.match(failure, /^seed planted: sound: /);
          assert.ok(failure.includes(`cut down to:\n  1. ${show(kept[0])}\n`), failure);
          assert.ok(failure.includes('1 shorter case could not be run, so it was not kept. The first said:\n    the driver did not finish:\n    FAILED  t (planted)'), failure);
          assert.ok(failure.endsWith(`to rerun it: STAMP_PROPERTY_SCRIPT=${quote(planted)} node ${quote(SELF)} --case '${JSON.stringify(kept)}'`), failure);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });

      // A case that cannot be run at all is a failure too, and is reported with its steps.
      test('a case that cannot be run is reported with the command to rerun it', { skip: tracer ? 'traced' : false }, async () => {
        const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stamp property 'x' ")));
        try {
          const planted = path.join(dir, 'stamp.mjs');
          fs.writeFileSync(planted, "console.log('FAILED  t (planted)');\n");
          const steps = [{ op: 'read', p: 'a.txt' }];
          const failure = await check('planted', steps, planted);
          assert.match(failure ?? '', /^seed planted: the case could not be run: the driver did not finish:\nFAILED {2}t \(planted\)/);
          assert.ok(failure.includes(`cut down to:\n  1. ${show(steps[0])}\n`), failure);
          assert.ok(planted.includes("'"), 'the folder name holds a quote');
          assert.ok(failure.endsWith(`to rerun it: STAMP_PROPERTY_SCRIPT='${planted.replaceAll("'", "'\\''")}' node ${quote(SELF)} --case '${JSON.stringify(steps)}'`), failure);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    });

    describe('trace.property: cases an older script read wrongly, each a run with no stamp', { concurrency: Math.min(4, os.availableParallelism?.() ?? 1) }, () => {
      for (const k of KNOWN) {
        test(k.name, { skip: tracer ? 'traced' : skipFor(k.steps) }, async () => {
          const r = await runCase(k.steps);
          assert.equal(r.fault, null, r.fault && report('none', k.steps, r.fault));
          assert.ok(r.out.includes(` ${k.names}, which was there before the run (`), r.out);
          assert.doesNotMatch(r.out, /STAMPED|READ BUT NOT DECLARED|PROBED/);
        });
      }

      // Reading a trace takes steps in step with its length. A trace of 8,000 renames, from a real
      // run, takes about four times the steps to read as its first 2,000: 4.02 times here, and
      // 4.86 times where each rename looks at every rename before it. Under 4.4 times passes.
      // The count is of steps, not of time, so a busy machine does not fail it.
      test('reading a trace of 8,000 renames takes under 4.4 times the steps of one of 2,000', { skip: tracer ? 'traced' : skip }, async () => {
        const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-property-')));
        try {
          const scriptFile = path.join(base, 'script.json');
          const repo = makeRepo(base, scriptFile);
          const result = path.join(base, 'result.json');
          fs.writeFileSync(scriptFile, JSON.stringify({ steps: [{ op: 'renames', n: 8000 }], repo, out: path.join(base, 'out'), originals: {}, result }));
          const log = path.join(base, 'trace.log');
          const run = JSON.parse(fs.readFileSync(path.join(repo, 'stamp.config.json'), 'utf8')).tasks.t.run;
          const before = lib.scanTree(repo);
          const r = await exec('strace', [...lib.STRACE, '-o', log, 'sh', '-c', run], { cwd: repo });
          assert.equal(r.status, 0);
          const lines = fs.readFileSync(log, 'utf8').split('\n');
          const renames = lines.map((l, i) => (/\brename(?:at2?)?\(/.test(l) ? i : -1)).filter((i) => i >= 0);
          assert.ok(renames.length >= 8000, `the trace holds ${renames.length} renames`);
          const quarter = lines.slice(0, renames[1999] + 1).join('\n');
          const whole = lines.slice(0, renames[7999] + 1).join('\n');
          // A reading that ended early would take few steps, so each must reach its last line
          // with nothing refused.
          const steps = (text) => {
            const { value, steps } = countSteps(() => lib.parseTrace(text, repo, before));
            assert.equal(value.refused, null);
            return steps;
          };
          // The lines before the first rename, where the shell and its libraries load, are in
          // both, so their steps are taken off each.
          const start = steps(lines.slice(0, renames[0]).join('\n'));
          const ratio = (steps(whole) - start) / (steps(quarter) - start);
          assert.ok(ratio < 4.4, `8,000 renames took ${ratio.toFixed(2)} times the steps to read of 2,000`);
        } finally {
          fs.rmSync(base, { recursive: true, force: true });
        }
      });
    });
  });
}

if (process.argv[2] === '--driver') driver(process.argv[3]);
else if (process.argv[2] === '--case') {
  // Reruns one printed case, keeps its scratch folder, and prints the run, or why it could not run.
  try {
    const r = await runCase(JSON.parse(process.argv[3]), { keep: true });
    console.log(`${r.out}\n${r.fault ?? 'no fault'}\nscratch folder: ${r.base}`);
  } catch (e) {
    console.log(`the case could not be run: ${e.message}`);
    process.exitCode = 1;
  }
} else await cases();
