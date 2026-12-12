// The Landlock runner's two halves: buildPolicy says which repo paths a task may reach and how,
// and landlock.py, beside this file, applies that as a Landlock ruleset and execs the task.
// Nothing in stamp.mjs calls them yet.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matcher } from './stamp.mjs';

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
    return null; // not UTF-8: out of scope here, and left to the caller
  }
};
const literal = (g) => !/[*?[]/.test(g);
const under = (f, dirs) => dirs.some((d) => f === d || f.startsWith(`${d}/`));

/**
 * The folders the globs name whole: each `P/**` (or `P/`) with a literal P, where no `!`
 * pattern could name a path under P. One rule on such a folder stands for every file in it.
 */
function wholeFolders(globs) {
  const excl = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1));
  const out = [];
  for (const g0 of globs) {
    if (g0.startsWith('!')) continue;
    const g = g0.endsWith('/') ? `${g0}**` : g0;
    if (!g.endsWith('/**')) continue;
    const p = g.slice(0, -3);
    if (!p || !literal(p)) continue;
    if (excl.some((e) => e === p || e.startsWith(`${p}/`) || !literal(e))) continue;
    out.push(p);
  }
  return out;
}

const isFolder = (abs) => fs.lstatSync(abs, { throwIfNoEntry: false })?.isDirectory() ?? false;

/**
 * The policy landlock.py applies for `task` in the repo at `root`. `task` holds the globs as
 * the config writes them, with a leading ./ taken off, and `result`, a path or null. Makes each
 * scratch or output folder its globs name whole, so it can be granted.
 *
 * Gives `{ root, report, rules, linked }`. `rules` holds `{ path, rights }`, with `path`
 * relative to `root` unless it starts with `/`. `linked` lists the repo files with more than
 * one name that no rule lets the task read: such a file can be read through a name made
 * outside the repo before the run.
 */
export function buildPolicy(root0, task, { report }) {
  const root = fs.realpathSync(root0);
  const inputs = task.inputs ?? [];
  const covered = task.covered ?? [];
  const writable = [...(task.scratch ?? []), ...(task.outputs ?? [])];
  const isDeclared = matcher(inputs);
  const isCovered = matcher(covered);
  const isWritableGlob = matcher(writable);
  const isWritable = (f) => isWritableGlob(f) || f === task.result;

  // A folder rule lands on the folder a path names, so none goes through a link in the repo,
  // where it would grant the link's target.
  const real = (abs) => fs.realpathSync(abs) === abs;
  const coveredDirs = wholeFolders(covered).filter((p) => isFolder(path.join(root, p)) && real(path.join(root, p)));
  const writableDirs = [];
  for (const p of wholeFolders(writable)) {
    const abs = path.join(root, p);
    let have = abs;
    while (!fs.lstatSync(have, { throwIfNoEntry: false })) have = path.dirname(have);
    if (!isFolder(have) || !real(have)) continue;
    fs.mkdirSync(abs, { recursive: true }); // a rule needs the folder to exist
    writableDirs.push(p);
  }
  // A covered folder whose one rule only reads, but where a writable glob or the result may name
  // a file. Its files are walked for those.
  const prefix = (g) => g.slice(0, g.search(/[*?[]|$/));
  const mayWrite = (d) => d === task.result || (task.result ?? '').startsWith(`${d}/`)
    || writable.some((g) => !g.startsWith('!') && (prefix(g).startsWith(`${d}/`) || `${d}/`.startsWith(prefix(g))));
  const readDirs = coveredDirs.filter((d) => !mayWrite(d));
  const writeInRead = coveredDirs.filter(mayWrite);

  const rules = [{ path: '/', rights: ['READ_DIR'] }];
  for (const d of coveredDirs) rules.push({ path: d, rights: [...READ, 'READ_DIR'] });
  for (const d of writableDirs) rules.push({ path: d, rights: ['ALL'] });
  rules.push({ path: '.git', rights: ['ALL'] });
  if (fs.existsSync(path.join(root, '.stamps'))) rules.push({ path: '.stamps', rights: ['ALL'] });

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

  const realFolders = new Map();
  const realFolder = (abs) => {
    if (!realFolders.has(abs)) realFolders.set(abs, real(abs));
    return realFolders.get(abs);
  };

  // Files git sees.
  const listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, maxBuffer: 1 << 30 });
  const visible = new Set();
  let start = 0;
  for (let i = 0; i < listed.length; i++) {
    if (listed[i] !== 0) continue;
    const f = decode(listed.subarray(start, i));
    start = i + 1;
    if (f === null) continue;
    visible.add(f);
    if (skipped(f)) continue;
    const abs = path.join(root, f);
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    // A link gets no rule, so its target has to be declared itself. A folder git lists, such as
    // a nested repo, is walked below like an ignored one. A path whose folder is now a link
    // would land on the link's target.
    if (!st || st.isSymbolicLink() || st.isDirectory() || !realFolder(path.dirname(abs))) continue;
    grant(f, false);
  }

  // Files git ignores, and a second name of any file.
  const linked = [];
  (function walk(rel) {
    let ents;
    try {
      ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true, encoding: 'buffer' });
    } catch {
      return;
    }
    for (const e of ents) {
      const name = decode(e.name);
      if (name === null) continue;
      const f = rel ? `${rel}/${name}` : name;
      if (skipped(f)) continue;
      if (e.isDirectory()) {
        walk(f);
        continue;
      }
      if (e.isSymbolicLink()) continue;
      if (!visible.has(f)) grant(f, true);
      if (ruled.has(f)) continue;
      const st = fs.lstatSync(path.join(root, f), { throwIfNoEntry: false });
      if (st && st.nlink > 1) linked.push(f);
    }
  })('');

  return { root, report, rules, linked };
}
