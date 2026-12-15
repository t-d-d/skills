// The Landlock runner's two halves: buildPolicy says which repo paths a task may reach and how,
// and landlock.py, beside this file, applies that as a Landlock ruleset and execs the task.
// stamp.mjs runs a task with them.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWN_IGNORES, lstatIfThere, matcher, wholeFolders as writableFolders } from './stamp.mjs';

/** The absolute path of landlock.py beside this file. */
export const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'landlock.py');

/** The kernel's Landlock ABI, by the helper: 0 where python3 is missing, the platform is not Linux, or the call fails. */
export function landlockAbi() {
  if (process.platform !== 'linux') return 0;
  const r = spawnSync('python3', ['-I', HELPER, '--abi'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return 0;
  const abi = Number.parseInt(r.stdout.trim(), 10);
  return Number.isInteger(abi) && abi > 0 ? abi : 0;
}

/** The command that runs `argv` under the policy at `policyPath`. `maxAbi` makes the helper act as if the kernel's ABI were at most that. */
export function enforced(policyPath, argv, { maxAbi } = {}) {
  return ['python3', '-I', HELPER, ...(maxAbi === undefined ? [] : [`--max-abi=${maxAbi}`]), policyPath, '--', ...argv];
}

const READ = ['READ_FILE', 'EXECUTE'];
const utf8 = new TextDecoder('utf-8', { fatal: true });
const decode = (buf) => {
  try {
    return utf8.decode(buf);
  } catch {
    return null;
  }
};
/**
 * A name's bytes as text, each byte that is not part of valid UTF-8 as U+DC80 to U+DCFF.
 * Python's surrogateescape reads the policy's JSON back into the same bytes, so the helper
 * opens the name that is there. A glob still matches such a name, as stamp.mjs hashes it.
 */
const escaped = (buf) => {
  let out = '';
  for (let i = 0; i < buf.length; ) {
    const b = buf[i];
    const n = b < 0x80 ? 1 : b >= 0xc2 && b < 0xe0 ? 2 : b >= 0xe0 && b < 0xf0 ? 3 : b >= 0xf0 && b < 0xf5 ? 4 : 0;
    const piece = n && i + n <= buf.length ? decode(buf.subarray(i, i + n)) : null;
    if (piece === null) {
      out += String.fromCharCode(0xdc00 + b);
      i += 1;
    } else {
      out += piece;
      i += n;
    }
  }
  return out;
};
/** The bytes `escaped` read, back from its text. */
const unescaped = (text) => Buffer.concat([...text].map((c) => {
  const u = c.charCodeAt(0);
  return c.length === 1 && u >= 0xdc80 && u <= 0xdcff ? Buffer.from([u - 0xdc00]) : Buffer.from(c);
}));
const literal = (g) => !/[*?[]/.test(g);
const under = (f, dirs) => dirs.some((d) => f === d || f.startsWith(`${d}/`));

/**
 * The folders the "covered" globs name whole: each `P/**` (or `P/`) with a literal P, where no
 * `!` pattern could name a path under P. One rule on such a folder stands for every file in it.
 */
function coveredFolders(globs) {
  const excl = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1));
  const out = [];
  for (const g0 of globs) {
    if (g0.startsWith('!')) continue;
    const g = g0.endsWith('/') ? `${g0}**` : g0;
    if (!g.endsWith('/**')) continue;
    const p = g.slice(0, -3);
    if (!p || !literal(p)) continue;
    // An exclusion can name a path under P where its literal start and P's path overlap.
    if (excl.some((e) => {
      const start = e.slice(0, e.search(/[*?[]|$/));
      return start.startsWith(`${p}/`) || `${p}/`.startsWith(start) || start === p;
    })) continue;
    out.push(p);
  }
  return out;
}

const isFolder = (abs, shown) => lstatIfThere(abs, shown)?.isDirectory() ?? false;

/**
 * The policy landlock.py applies for `task` in the repo at `root`. `task` holds the globs as
 * the config writes them, with a leading ./ taken off. A "scratch", "outputs" or "results"
 * entry is `P/**`, `P/` or a path with no wildcard, as buildTask
 * checks. Makes each such folder P, so it can be granted whole.
 *
 * Gives `{ root, report, rules, linked }`. `rules` holds `{ path, rights }`, with `path`
 * relative to `root` unless it starts with `/`. The helper grants nothing for a path with a
 * link in any folder on the way, an absolute one included. `linked` lists the repo files with more than
 * one name that no rule lets the task read: such a file can be read through a name made
 * outside the repo before the run. It leaves out a file the repo's .gitignore files ignore, which can never
 * be an input. pnpm's store links in node_modules are such files. git's listing of ignored files
 * stops at a submodule or a nested repo, so the files those ignore still count.
 */
export function buildPolicy(root0, task, { report }) {
  const root = fs.realpathSync(root0);
  const inputs = task.inputs ?? [];
  const covered = task.covered ?? [];
  const writable = [...(task.scratch ?? []), ...(task.outputs ?? []), ...(task.results ?? [])];
  const isDeclared = matcher(inputs);
  const isCovered = matcher(covered);
  // The files named with no wildcard. Under a folder P/** names, the folder's rule writes them.
  const named = new Set(writable.filter((g) => !g.endsWith('/') && !/[*?]/.test(g)));
  const isWritable = (f) => named.has(f);

  // A folder rule lands on the folder a path names, so none goes through a link in the repo,
  // where it would grant the link's target.
  const real = (abs) => {
    const b = Buffer.isBuffer(abs) ? abs : Buffer.from(abs);
    return fs.realpathSync(b, { encoding: 'buffer' }).equals(b);
  };
  // Where a repo path, as `escaped` gives it, is on disk.
  const at = (f) => Buffer.concat([Buffer.from(`${root}/`), unescaped(f)]);
  const coveredDirs = coveredFolders(covered).filter((p) => isFolder(path.join(root, p), p) && real(path.join(root, p)));
  const writableDirs = [];
  for (const p of writableFolders(writable)) {
    const abs = path.join(root, p);
    let have = abs;
    while (!lstatIfThere(have, path.relative(root, have))) have = path.dirname(have);
    if (!isFolder(have, path.relative(root, have)) || !real(have)) continue;
    fs.mkdirSync(abs, { recursive: true }); // a rule needs the folder to exist
    writableDirs.push(p);
  }
  // A covered folder whose one rule only reads, but where a writable glob may name a file. Its
  // files are walked for those.
  const prefix = (g) => g.slice(0, g.search(/[*?[]|$/));
  const mayWrite = (d) => writable.some((g) => prefix(g).startsWith(`${d}/`) || `${d}/`.startsWith(prefix(g)));
  const readDirs = coveredDirs.filter((d) => !mayWrite(d));
  const writeInRead = coveredDirs.filter(mayWrite);

  const rules = [{ path: '/', rights: ['READ_DIR'] }];
  for (const d of coveredDirs) rules.push({ path: d, rights: [...READ, 'READ_DIR'] });
  for (const d of writableDirs) rules.push({ path: d, rights: ['ALL'] });
  // The task may read git's folder, so git can say what it holds, and may not write it. A
  // stamp is like any file the globs do not declare, so .stamps gets no rule.
  rules.push({ path: '.git', rights: [...READ, 'READ_DIR'] });

  const skipped = (f) => f === '.git' || f.startsWith('.git/') || f === '.stamps' || f.startsWith('.stamps/')
    || under(f, readDirs) || under(f, writableDirs);
  const ruled = new Set();
  const grant = (f, ignored) => {
    const readable = under(f, writeInRead) || (ignored ? isCovered(f) : isDeclared(f) || isCovered(f));
    if (isWritable(f)) rules.push({ path: f, rights: ['ALL_FILE'] });
    else if (!readable) return;
    else if (!under(f, writeInRead)) rules.push({ path: f, rights: READ }); // there, its folder's rule reads it
    ruled.add(f);
  };

  // Whether the folder of repo path `f` is one, with no link on the way to it.
  const realFolders = new Map();
  const realFolder = (f) => {
    const dir = path.posix.dirname(f);
    if (dir === '.') return true;
    if (!realFolders.has(dir)) realFolders.set(dir, real(at(dir)));
    return realFolders.get(dir);
  };

  // Files git sees, by the repo's .gitignore files alone, as stamp.mjs lists them: not by
  // .git/info/exclude or the user's core.excludesFile, which differ from machine to machine.
  const listed = execFileSync('git', ['ls-files', '-co', OWN_IGNORES, '-z'], { cwd: root, maxBuffer: 1 << 30 });
  const visible = new Set();
  let start = 0;
  for (let i = 0; i < listed.length; i++) {
    if (listed[i] !== 0) continue;
    const f = escaped(listed.subarray(start, i));
    start = i + 1;
    visible.add(f);
    if (skipped(f)) continue;
    const st = lstatIfThere(at(f), f);
    // A link gets no rule, so its target has to be declared itself. A folder git lists, such as
    // a nested repo, is walked below like an ignored one. A path whose folder is now a link
    // would land on the link's target.
    if (!st || st.isSymbolicLink() || st.isDirectory() || !realFolder(f)) continue;
    grant(f, false);
  }

  // What git ignores: a folder, ending in "/", or a file. A file git lists is never ignored.
  const ignoredList = execFileSync('git', ['ls-files', '-oi', OWN_IGNORES, '--directory', '-z'], { cwd: root, maxBuffer: 1 << 30 });
  const ignoredFiles = new Set();
  const ignoredDirs = new Set();
  start = 0;
  for (let i = 0; i < ignoredList.length; i++) {
    if (ignoredList[i] !== 0) continue;
    const f = escaped(ignoredList.subarray(start, i));
    start = i + 1;
    if (f.endsWith('/')) ignoredDirs.add(f.slice(0, -1));
    else ignoredFiles.add(f);
  }

  // Files the repo's .gitignore files ignore, and a second name of any other file.
  const linked = [];
  // `inIgnored`: whether `rel` is in a folder git ignores.
  (function walk(rel, inIgnored) {
    let ents;
    try {
      ents = fs.readdirSync(rel ? at(rel) : root, { withFileTypes: true, encoding: 'buffer' });
    } catch {
      return;
    }
    for (const e of ents) {
      const name = escaped(e.name);
      const f = rel ? `${rel}/${name}` : name;
      if (skipped(f)) continue;
      if (e.isDirectory()) {
        walk(f, inIgnored || ignoredDirs.has(f));
        continue;
      }
      if (e.isSymbolicLink()) continue;
      if (!visible.has(f)) grant(f, true);
      if (ruled.has(f) || (!visible.has(f) && (inIgnored || ignoredFiles.has(f)))) continue;
      const st = lstatIfThere(at(f), f);
      if (st && st.nlink > 1) linked.push(unescaped(f).toString('utf8'));
    }
  })('', false);

  return { root, report, rules, linked };
}
