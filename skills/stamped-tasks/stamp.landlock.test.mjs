import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { TRACED, git, initRepo, tempDir, temps, traced, write } from './stamp.helpers.mjs';
import { HELPER, buildPolicy, enforced, landlockAbi } from './landlock.mjs';

// The Landlock runner: landlock.py, which applies a ruleset and execs a command, and
// landlock.mjs, which builds the ruleset from a task and the repo's files. stamp.mjs runs a task
// with them.
//
// Each case builds the toy repo below in a temporary folder and runs a bash command under the
// ruleset. A refused case first runs the same command without Landlock in a second repo, to
// show that it would leak there. The cases need python3 and bash. Where the kernel's Landlock
// ABI is below 2 they skip, but for the cases that check the helper refuses to start before it
// reads the ABI, which need only python3.
//
// A case that the kernel refuses skips where this process is traced, as in an enforced stamp
// run of these tests: that run would see the refusal and end REFUSED. See TRACED.

const ABI = landlockAbi();
const NO_LANDLOCK = ABI < 2 && `Landlock ABI ${ABI} here is below 2, or python3 is missing`;
const NO_REFUSAL = NO_LANDLOCK || TRACED;
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

const SECRET = 'SECRET-MARKER';
const TASK = {
  inputs: ['src/**', 'stamp.config.json'],
  covered: ['node_modules/**'],
  scratch: ['scratch/**'],
  outputs: [],
  results: ['res.json'],
};

/** The toy repo, committed, by its real path: in `repo` where given, an empty folder, or else in a new temporary one. */
function toyRepo(repo = realpathSync(tempDir('landlock-'))) {
  initRepo(repo);
  write(repo, 'src/in.txt', 'IN-MARKER\n');
  write(repo, 'secret/s.txt', `${SECRET}\n`);
  symlinkSync('../secret/s.txt', join(repo, 'src/link-to-secret'));
  symlinkSync('in.txt', join(repo, 'src/link-to-in'));
  write(repo, 'scratch/keep', 'keep\n');
  write(repo, 'res.json', '{"old":1}\n');
  write(repo, '.gitignore', 'node_modules/\nbuild/\n');
  write(repo, 'node_modules/x.js', 'NODE-MARKER\n');
  write(repo, 'build/x.txt', 'BUILD-MARKER\n');
  write(repo, '.stamps/old.json', `{"note":"${SECRET}"}\n`);
  write(repo, 'stamp.config.json', JSON.stringify({ tasks: { toy: { run: 'true', ...TASK } } }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'start');
  return repo;
}

/** A folder beside the repo, made now, before any policy is built. */
const beside = () => realpathSync(tempDir('landlock-side-'));

const env = (home) => ({ PATH: process.env.PATH ?? '', HOME: home, TMPDIR: home, LANG: 'C', LC_ALL: 'C' });

/** Runs `cmd` with bash in `repo`, with no Landlock. */
function plain(repo, cmd, { stdio } = {}) {
  const side = beside();
  return spawnSync('bash', ['-c', cmd], { cwd: repo, encoding: 'utf8', stdio, env: env(side) });
}

/** Runs `cmd` with bash in `repo` under the policy for `task`. Gives spawnSync's result and the report. */
function enforce(repo, cmd, { maxAbi, stdio, task = TASK } = {}) {
  const side = beside();
  const report = join(side, 'report.json');
  const policyPath = join(side, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(buildPolicy(repo, task, { report })));
  const [file, ...args] = enforced(policyPath, ['bash', '-c', cmd], { maxAbi });
  const r = spawnSync(file, args, { cwd: repo, encoding: 'utf8', stdio, env: env(side) });
  r.report = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null;
  return r;
}

const DENIED = /Permission denied|Operation not permitted/;
// A link or rename that would give a file more rights than it has fails with EXDEV.
const CROSS = /Invalid cross-device link/;
const printsSecret = (repo, r) => (r.stdout ?? '').includes(SECRET);

/**
 * A command the ruleset refuses. `cmd` takes the repo and gives the command; `leaked` says
 * whether the command got through. The command must leak without Landlock, and must not under
 * it, failing with a refusal the kernel gave.
 */
function refused(name, cmd, leaked = printsSecret, { skip = NO_REFUSAL, denied = DENIED, control = true, task = TASK } = {}) {
  test(`refused: ${name}`, { skip }, (t) => {
    if (control) {
      const open = toyRepo();
      const r = plain(open, cmd(open));
      if (control === 'skip-if-not-leaking' && !leaked(open, r)) return t.skip('it fails here without Landlock too');
      assert.ok(leaked(open, r), `the command does not leak without Landlock either: ${r.stdout} ${r.stderr}`);
    }
    const repo = toyRepo();
    const r = enforce(repo, cmd(repo), { task });
    assert.ok(!leaked(repo, r), `the command leaked under Landlock: ${r.stdout} ${r.stderr}`);
    assert.notEqual(r.status, 0, 'the command exits 0');
    assert.match(r.stderr, denied);
    assert.equal(r.report, null, `the helper refused to start: ${JSON.stringify(r.report)}`);
  });
}

/** A command the ruleset lets through. `check` looks at the repo and the result. */
function allowed(name, cmd, check = () => {}, { skip = NO_LANDLOCK, maxAbi } = {}) {
  test(`allowed: ${name}`, { skip }, () => {
    const repo = toyRepo();
    const r = enforce(repo, cmd(repo), { maxAbi });
    assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
    check(repo, r);
  });
}

const prints = (text) => (repo, r) => assert.ok(r.stdout.includes(text), `"${text}" not in: ${r.stdout}`);
const body = (repo, path) => readFileSync(join(repo, path), 'utf8');

// ---------- refused reads ----------

refused('a plain read of an undeclared file', () => 'cat secret/s.txt');
refused('a read through ..', () => 'cat src/../secret/s.txt');
refused('a read from a subfolder', () => 'cd src && cat ../secret/s.txt');
refused('a read through a declared link', () => 'cat src/link-to-secret');
refused('a read through a link beside the repo, made before the run', (repo) => {
  const side = beside();
  symlinkSync(join(repo, 'secret/s.txt'), join(side, 'l'));
  return `cat ${side}/l`;
});
refused('a read through a link the task makes in scratch', (repo) => `ln -s ${repo}/secret/s.txt scratch/l && cat scratch/l`);
refused('a read through /proc/self/root', (repo) => `cat /proc/self/root${repo}/secret/s.txt`);
refused('a read of a stamp under .stamps, which gets no rule', () => 'cat .stamps/old.json');
refused('a write under .git, which is read-only', () => 'echo LEAK >> .git/config', (repo) => body(repo, '.git/config').includes('LEAK'), { control: false });
refused('a new file under .git', () => 'touch .git/new', (repo) => existsSync(join(repo, '.git/new')), { control: false });
refused('a git config by the task', () => 'git config x.y LEAK', (repo) => body(repo, '.git/config').includes('LEAK'), { control: false });
refused('a git-ignored file that is not covered', () => 'cat build/x.txt', (repo, r) => r.stdout.includes('BUILD-MARKER'));
refused(
  'a read by node',
  () => `node -e "process.stdout.write(require('fs').readFileSync('secret/s.txt', 'utf8'))"`,
  printsSecret,
  { denied: /EACCES/ },
);

// ---------- refused links and renames ----------

refused('a hard link into scratch', () => 'ln secret/s.txt scratch/h && cat scratch/h', printsSecret, { denied: CROSS });
refused('a hard link into a folder beside the repo', () => {
  const side = beside();
  return `ln secret/s.txt ${side}/h && cat ${side}/h`;
}, printsSecret, { denied: CROSS });
refused('a rename into scratch', () => 'mv secret/s.txt scratch/m && cat scratch/m');

// ---------- inherited descriptors ----------

test('refused: a descriptor opened on an undeclared file before the run', { skip: NO_REFUSAL }, () => {
  const cmd = 'cat <&3; cat /proc/self/fd/3';
  const open = toyRepo();
  const fd0 = openSync(join(open, 'secret/s.txt'), 'r');
  try {
    assert.ok(plain(open, cmd, { stdio: ['ignore', 'pipe', 'pipe', fd0] }).stdout.includes(SECRET), 'no leak without Landlock');
  } finally {
    closeSync(fd0);
  }
  const repo = toyRepo();
  const fd = openSync(join(repo, 'secret/s.txt'), 'r');
  try {
    const r = enforce(repo, cmd, { stdio: ['ignore', 'pipe', 'pipe', fd] });
    assert.ok(!r.stdout.includes(SECRET), `leaked: ${r.stdout}`);
    assert.notEqual(r.status, 0);
  } finally {
    closeSync(fd);
  }
});

// ---------- refused writes ----------

refused('a write to a declared input', () => 'echo LEAK > src/in.txt', (repo) => body(repo, 'src/in.txt').includes('LEAK'));
refused('a new file in a source folder', () => 'touch src/new', (repo) => existsSync(join(repo, 'src/new')));
refused('a new folder in a source folder', () => 'mkdir src/d', (repo) => existsSync(join(repo, 'src/d')));
refused('removing a declared input', () => 'rm src/in.txt', (repo) => !existsSync(join(repo, 'src/in.txt')));
refused('a rename out of scratch', () => 'mv scratch/keep src/x', (repo) => existsSync(join(repo, 'src/x')));
// truncate(2) by path, which needs no open for writing. Coreutils' truncate opens the file, which
// WRITE_FILE refuses at any ABI.
const TRUNCATE = 'python3 -c "import os; os.truncate(\'src/in.txt\', 0)"';
refused('a truncate of a declared input', () => TRUNCATE, (repo) => statSync(join(repo, 'src/in.txt')).size === 0, {
  skip: NO_REFUSAL || (ABI < 3 && `Landlock ABI ${ABI} here handles no truncate`),
});
allowed(
  'a truncate of a declared input below ABI 3 (a limit, which the tree check covers)',
  () => TRUNCATE,
  (repo) => assert.equal(statSync(join(repo, 'src/in.txt')).size, 0),
  { maxAbi: 2 },
);
refused('a new entry in the repo\'s parent folder', (repo) => {
  const leak = join(dirname(repo), `landlock-leak-${randomBytes(6).toString('hex')}`);
  temps.push(leak);
  return `touch ${leak} && echo MADE`;
}, (repo, r) => r.stdout.includes('MADE'));
refused(
  'a bind mount in a new namespace',
  () => 'unshare -rm sh -c "mount --bind secret scratch && echo MOUNTED"',
  (repo, r) => r.stdout.includes('MOUNTED'),
  {
    skip: NO_REFUSAL || (spawnSync('unshare', ['--help']).error && 'unshare is missing'),
    control: 'skip-if-not-leaking',
  },
);

// ---------- allowed ----------

allowed('reading a declared input', () => 'cat src/in.txt', prints('IN-MARKER'));
allowed('reading a declared link to a declared input', () => 'cat src/link-to-in', prints('IN-MARKER'));
allowed('reading the config', () => 'cat stamp.config.json', prints('"tasks"'));
allowed('reading a covered git-ignored file', () => 'cat node_modules/x.js', prints('NODE-MARKER'));
allowed('listing a folder of undeclared files', () => 'ls secret', prints('s.txt'));
allowed('listing the repo\'s parent folder', (repo) => `ls ${dirname(repo)}`, (repo, r) => prints(repo.split('/').at(-1))(repo, r));
allowed('stat of an undeclared file (a limit)', () => 'stat secret/s.txt', prints('s.txt'));
allowed('git show of an undeclared committed file (a limit)', () => 'git show HEAD:secret/s.txt', prints(SECRET));
allowed('reading under .git', () => 'cat .git/HEAD', prints('ref: refs/heads/main'));
allowed('git rev-parse', () => 'git rev-parse HEAD', (repo, r) => assert.match(r.stdout, /^[0-9a-f]{40}$/m));
allowed('node starts', () => 'node -e 0');
allowed('a write in scratch', () => 'echo NEW > scratch/new', (repo) => assert.equal(body(repo, 'scratch/new'), 'NEW\n'));
allowed('a rename within scratch', () => 'mv scratch/keep scratch/moved', (repo) => assert.equal(body(repo, 'scratch/moved'), 'keep\n'));
allowed('a rewrite of a results file in place', () => 'echo \'{"new":1}\' > res.json', (repo) => assert.equal(body(repo, 'res.json'), '{"new":1}\n'));
allowed('reading a file beside the repo', () => {
  const side = beside();
  writeFileSync(join(side, 'f'), 'BESIDE-MARKER\n');
  return `cat ${side}/f`;
}, prints('BESIDE-MARKER'));
test('allowed: writing in a folder made beside the repo before the run', { skip: NO_LANDLOCK }, () => {
  const repo = toyRepo();
  const r = enforce(repo, 'echo T > "$TMPDIR/t" && cat "$TMPDIR/t"');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'T\n');
});
test('allowed: the helper writes nothing to stderr on a clean run', { skip: NO_LANDLOCK }, () => {
  const r = enforce(toyRepo(), 'true');
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

// ---------- descriptors 0 to 2, and refusals to start ----------

/** Runs `cmd` with descriptor `n` open on `path` in the repo with `flags`. */
function withDescriptor(n, path, flags, cmd) {
  const repo = toyRepo();
  const fd = openSync(join(repo, path), flags);
  try {
    const stdio = ['ignore', 'pipe', 'pipe'];
    stdio[n] = fd;
    return { repo, r: enforce(repo, cmd, { stdio }) };
  } finally {
    closeSync(fd);
  }
}

const refusedToStart = (r, reason) => {
  assert.equal(r.status, 125, `exit ${r.status}: ${r.stderr}`);
  assert.match(r.report?.refused ?? '', reason);
  assert.match(r.stderr, new RegExp(`^stamp landlock: .*${reason.source}`, 'm'));
};

test('refused to start: stdin from an undeclared repo file', { skip: NO_LANDLOCK }, () => {
  const { r } = withDescriptor(0, 'secret/s.txt', 'r', 'cat; echo RAN');
  refusedToStart(r, /descriptor 0/);
  assert.ok(!r.stdout.includes('RAN'));
});
test('allowed: stdin from a declared repo file', { skip: NO_LANDLOCK }, () => {
  const { r } = withDescriptor(0, 'src/in.txt', 'r', 'cat');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'IN-MARKER\n');
});
test('allowed: stdout to a repo file opened for writing', { skip: NO_LANDLOCK }, () => {
  const { repo, r } = withDescriptor(1, 'out.log', 'w', 'echo LOGGED');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(body(repo, 'out.log'), 'LOGGED\n');
});
test('refused to start: stdout to an undeclared repo file opened for reading and writing', { skip: NO_LANDLOCK }, () => {
  const { repo, r } = withDescriptor(1, 'out.log', 'w+', 'echo LOGGED');
  refusedToStart(r, /descriptor 1/);
  assert.equal(body(repo, 'out.log'), '');
});

test('refused to start: --max-abi=1', { skip: !HAS_PYTHON && 'python3 is missing' }, () => {
  const r = enforce(toyRepo(), 'echo RAN', { maxAbi: 1 });
  refusedToStart(r, ABI >= 1 ? /below 2/ : /no Landlock/);
  assert.ok(!r.stdout.includes('RAN'));
});
test('refused to start: --max-abi=0', { skip: !HAS_PYTHON && 'python3 is missing' }, () => {
  const r = enforce(toyRepo(), 'echo RAN', { maxAbi: 0 });
  refusedToStart(r, /no Landlock/);
  assert.ok(!r.stdout.includes('RAN'));
});

// ---------- buildPolicy, run nothing ----------

const pathsOf = (policy) => policy.rules.map((r) => r.path);

test('buildPolicy: a covered folder glob is one folder rule', () => {
  const repo = toyRepo();
  write(repo, 'node_modules/a/y.js', 'y\n');
  const policy = buildPolicy(repo, TASK, { report: '/nowhere' });
  const rule = policy.rules.find((r) => r.path === 'node_modules');
  assert.ok(rule, JSON.stringify(policy.rules));
  assert.deepEqual([...rule.rights].sort(), ['EXECUTE', 'READ_DIR', 'READ_FILE']);
  assert.deepEqual(pathsOf(policy).filter((p) => p.startsWith('node_modules/')), []);
  assert.equal(policy.root, repo);
  assert.equal(policy.report, '/nowhere');
});

test('buildPolicy: a covered folder glob with an exclusion under it gives file rules', () => {
  const repo = toyRepo();
  write(repo, 'node_modules/a/y.js', 'y\n');
  const policy = buildPolicy(repo, { ...TASK, covered: ['node_modules/**', '!node_modules/a/**'] }, { report: '/nowhere' });
  const paths = pathsOf(policy);
  assert.ok(!paths.includes('node_modules'));
  assert.ok(paths.includes('node_modules/x.js'));
  assert.ok(!paths.includes('node_modules/a/y.js'));
});

test('buildPolicy: each scratch and output folder P/** names gets one rule, and a file named gets its own', () => {
  const repo = toyRepo();
  write(repo, 'cache/old.txt', 'old\n');
  write(repo, 'one.txt', '');
  const policy = buildPolicy(repo, { ...TASK, scratch: ['cache/**', 'seen/'], outputs: ['docs/**', 'one.txt'] }, { report: '/nowhere' });
  for (const p of ['cache', 'seen', 'docs']) assert.deepEqual(policy.rules.find((r) => r.path === p)?.rights, ['ALL'], p);
  assert.ok(!pathsOf(policy).includes('cache/old.txt'), 'the folder rule writes it');
  assert.deepEqual(policy.rules.find((r) => r.path === 'one.txt')?.rights, ['ALL_FILE']);
});

test('buildPolicy: a scratch folder glob makes the folder', () => {
  const repo = toyRepo();
  const policy = buildPolicy(repo, { ...TASK, scratch: ['out/**'] }, { report: '/nowhere' });
  assert.ok(statSync(join(repo, 'out')).isDirectory());
  assert.deepEqual(policy.rules.find((r) => r.path === 'out')?.rights, ['ALL']);
});

test('buildPolicy: linked lists an undeclared file with a second name', () => {
  const repo = toyRepo();
  const side = beside();
  linkSync(join(repo, 'secret/s.txt'), join(side, 's'));
  linkSync(join(repo, 'src/in.txt'), join(side, 'in'));
  linkSync(join(repo, '.git/HEAD'), join(side, 'head'));
  const { linked } = buildPolicy(repo, TASK, { report: '/nowhere' });
  assert.deepEqual(linked, ['secret/s.txt']);
});

test('buildPolicy: linked leaves out an ignored file, and keeps a tracked one a .gitignore pattern matches', () => {
  const repo = toyRepo();
  write(repo, 'build/kept.txt', 'kept\n');
  git(repo, 'add', '-f', 'build/kept.txt');
  const side = beside();
  linkSync(join(repo, 'build/x.txt'), join(side, 'x'));
  linkSync(join(repo, 'node_modules/x.js'), join(side, 'n'));
  linkSync(join(repo, 'build/kept.txt'), join(side, 'kept'));
  const { linked } = buildPolicy(repo, { ...TASK, covered: [] }, { report: '/nowhere' });
  assert.deepEqual(linked, ['build/kept.txt']);
});

test('buildPolicy: linked leaves out a file a pattern ignores, and a folder that holds only ignored files', () => {
  const repo = toyRepo();
  write(repo, '.gitignore', 'node_modules/\nbuild/\n*.log\n');
  write(repo, 'src/x.log', 'x\n');
  write(repo, 'logs/a.log', 'a\n');
  const side = beside();
  linkSync(join(repo, 'src/x.log'), join(side, 'x'));
  linkSync(join(repo, 'logs/a.log'), join(side, 'a'));
  const { linked } = buildPolicy(repo, { ...TASK, covered: [] }, { report: '/nowhere' });
  assert.deepEqual(linked, []);
});

test('buildPolicy: a file that only info/exclude or a global excludes file ignores is ruled as on a machine without the rule', () => {
  const repo = toyRepo();
  write(repo, 'notes/x.log', 'x\n');
  write(repo, 'src/y.log', 'y\n');
  linkSync(join(repo, 'notes/x.log'), join(beside(), 'x'));
  const task = { ...TASK, covered: [] };
  const without = buildPolicy(repo, task, { report: '/nowhere' });
  assert.deepEqual(without.linked, ['notes/x.log']);
  const home = tempDir('landlock-home-');
  write(home, 'ignore', 'notes/\n');
  write(home, 'gitconfig', `[core]\n\texcludesFile = ${join(home, 'ignore')}\n`);
  write(repo, '.git/info/exclude', '*.log\n');
  const was = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig');
  try {
    for (const f of ['notes/x.log', 'src/y.log']) git(repo, 'check-ignore', '-q', f);
    const policy = buildPolicy(repo, task, { report: '/nowhere' });
    assert.deepEqual(policy.linked, without.linked);
    assert.deepEqual(pathsOf(policy), pathsOf(without));
  } finally {
    if (was === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = was;
  }
});

test('buildPolicy: a results file under a covered folder gets a write rule', () => {
  const repo = toyRepo();
  write(repo, 'node_modules/res.json', '{}\n');
  const policy = buildPolicy(repo, { ...TASK, results: ['node_modules/res.json'] }, { report: '/nowhere' });
  assert.deepEqual(policy.rules.find((r) => r.path === 'node_modules/res.json')?.rights, ['ALL_FILE']);
  assert.ok(policy.rules.some((r) => r.path === 'node_modules'), 'the covered folder keeps its one rule');
});

test('buildPolicy: a folder glob through a link in the repo gives no folder rule', () => {
  const repo = toyRepo();
  write(repo, 'secret/sub/k', 'k\n');
  symlinkSync('secret', join(repo, 'vendor'));
  const policy = buildPolicy(repo, { ...TASK, covered: ['vendor/sub/**'], scratch: ['vendor/new/**'] }, { report: '/nowhere' });
  const paths = pathsOf(policy);
  assert.ok(!paths.some((p) => p.startsWith('vendor')), JSON.stringify(paths));
  assert.ok(!existsSync(join(repo, 'secret/new')), 'made a folder through the link');
});

refused('a read through a link in the repo that a covered folder glob passes', (repo) => {
  write(repo, 'secret/sub/k', `${SECRET}\n`);
  symlinkSync('secret', join(repo, 'vendor'));
  return 'cat vendor/sub/k';
}, printsSecret, { task: { ...TASK, covered: ['vendor/sub/**'] } });

test('allowed: a rule whose folder became a file after the policy was built is left out', { skip: NO_LANDLOCK }, () => {
  const repo = toyRepo();
  const side = beside();
  const policyPath = join(side, 'policy.json');
  const policy = buildPolicy(repo, TASK, { report: join(side, 'report.json') });
  assert.ok(pathsOf(policy).includes('src/in.txt'), JSON.stringify(pathsOf(policy)));
  writeFileSync(policyPath, JSON.stringify(policy));
  rmSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src'), 'now a file\n');
  const [file, ...args] = enforced(policyPath, ['true']);
  const r = spawnSync(file, args, { cwd: repo, encoding: 'utf8', env: env(side) });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /Traceback/);
});

test('refused: a rule whose folder became a link after the policy was built grants nothing', { skip: NO_REFUSAL }, () => {
  const repo = toyRepo();
  write(repo, 'secret/deep/in.txt', `${SECRET}\n`);
  const side = beside();
  const policyPath = join(side, 'policy.json');
  const policy = buildPolicy(repo, TASK, { report: join(side, 'report.json') });
  assert.ok(pathsOf(policy).includes('src/in.txt'), JSON.stringify(pathsOf(policy)));
  writeFileSync(policyPath, JSON.stringify(policy));
  // src is now a link to secret/deep, so src/in.txt names the secret through a folder.
  rmSync(join(repo, 'src'), { recursive: true });
  symlinkSync('secret/deep', join(repo, 'src'));
  assert.ok(plain(repo, 'cat src/in.txt').stdout.includes(SECRET), 'no leak without Landlock');
  const [file, ...args] = enforced(policyPath, ['bash', '-c', 'cat src/in.txt']);
  const r = spawnSync(file, args, { cwd: repo, encoding: 'utf8', env: env(side) });
  assert.ok(!r.stdout.includes(SECRET), `leaked: ${r.stdout}`);
  assert.notEqual(r.status, 0, 'the command exits 0');
  assert.match(r.stderr, /^cat: src\/in\.txt: Permission denied/m, 'the kernel, not the helper, refused the read');
});

test('refused to start: a folder above the repo became a link after the policy was built', { skip: NO_LANDLOCK }, () => {
  // up/repo, then up moves to up-moved and up becomes a link to an empty folder. Walked by
  // name, the entries beside the path would get every right, up-moved/repo among them.
  const up = beside();
  const repo = join(up, 'repo');
  mkdirSync(repo);
  toyRepo(repo);
  const side = beside();
  const report = join(side, 'report.json');
  const policyPath = join(side, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(buildPolicy(repo, TASK, { report })));
  const moved = `${up}-moved`;
  temps.push(moved);
  renameSync(up, moved);
  mkdirSync(join(side, 'empty/repo'), { recursive: true });
  symlinkSync(join(side, 'empty'), up);
  temps.push(up);
  const [file, ...args] = enforced(policyPath, ['bash', '-c', `cat ${moved}/repo/secret/s.txt; echo RAN`]);
  const r = spawnSync(file, args, { cwd: side, encoding: 'utf8', env: env(side) });
  r.report = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null;
  assert.ok(!r.stdout.includes(SECRET), `leaked: ${r.stdout}`);
  refusedToStart(r, /is a link/);
  assert.ok(!r.stdout.includes('RAN'));
});

for (const [what, bad] of [
  ['with a NUL in it', 'src\u0000x'],
  ['with .. in it', 'src/../secret/s.txt'],
  ['with .. as its folder', '../x'],
  ['with a NUL under a missing folder', 'gone/a\u0000b/x'],
  ['with .. under a missing folder', 'gone/../secret/s.txt'],
  ['that is not a string', ['src']],
]) {
  test(`refused to start: a rule path ${what} exits 125 with no traceback`, { skip: !HAS_PYTHON && 'python3 is missing' }, () => {
    const repo = toyRepo();
    const side = beside();
    const report = join(side, 'report.json');
    const policyPath = join(side, 'policy.json');
    const policy = buildPolicy(repo, TASK, { report });
    policy.rules.push({ path: bad, rights: ['ALL'] });
    writeFileSync(policyPath, JSON.stringify(policy));
    const [file, ...args] = enforced(policyPath, ['bash', '-c', 'echo RAN']);
    const r = spawnSync(file, args, { cwd: repo, encoding: 'utf8', env: env(side) });
    r.report = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null;
    refusedToStart(r, /cannot read the policy/);
    assert.doesNotMatch(r.stderr, /Traceback/);
    assert.ok(!r.stdout.includes('RAN'));
  });
}

test('refused to start: a relative report path is read from where the helper started', { skip: NO_LANDLOCK }, () => {
  const repo = toyRepo();
  const side = beside();
  const policyPath = join(side, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(buildPolicy(repo, TASK, { report: 'report.json' })));
  const fd = openSync(join(repo, 'secret/s.txt'), 'r');
  try {
    const [file, ...args] = enforced(policyPath, ['cat']);
    const r = spawnSync(file, args, { cwd: side, encoding: 'utf8', stdio: [fd, 'pipe', 'pipe'], env: env(side) });
    assert.equal(r.status, 125, r.stderr);
    assert.match(JSON.parse(readFileSync(join(side, 'report.json'), 'utf8')).refused, /descriptor 0/);
    assert.ok(!existsSync(join(repo, 'report.json')), 'the report went into the repo');
  } finally {
    closeSync(fd);
  }
});

test('refused to start: the repo became a link after the policy was built', { skip: NO_LANDLOCK }, () => {
  const up = beside();
  const repo = join(up, 'repo');
  mkdirSync(repo);
  toyRepo(repo);
  const side = beside();
  const report = join(side, 'report.json');
  const policyPath = join(side, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(buildPolicy(repo, TASK, { report })));
  renameSync(repo, join(up, 'moved'));
  symlinkSync('moved', repo);
  const [file, ...args] = enforced(policyPath, ['bash', '-c', 'echo RAN']);
  const r = spawnSync(file, args, { cwd: side, encoding: 'utf8', env: env(side) });
  r.report = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null;
  refusedToStart(r, /the repo, .* is a link/);
  assert.ok(!r.stdout.includes('RAN'));
});

for (const [what, change] of [
  ['a root with . in it', (p) => { p.root = p.root.replace(/\/([^/]+)$/, '/./$1'); }],
  ['a root with .. in it', (p) => { p.root = p.root.replace(/\/([^/]+)$/, '/$1/../$1'); }],
  ['a relative root', (p) => { p.root = p.root.slice(1); }],
  ['/ as its root', (p) => { p.root = '/'; }],
  ['a root that is not a string', (p) => { p.root = null; }],
  ['rights that are not a list', (p) => { p.rules[0].rights = null; }],
  ['a right that is not a string', (p) => { p.rules[0].rights = [1]; }],
]) {
  test(`refused to start: a policy with ${what} exits 125 with no traceback`, { skip: !HAS_PYTHON && 'python3 is missing' }, () => {
    const repo = toyRepo();
    const side = beside();
    const report = join(side, 'report.json');
    const policyPath = join(side, 'policy.json');
    const policy = buildPolicy(repo, TASK, { report });
    change(policy);
    writeFileSync(policyPath, JSON.stringify(policy));
    const [file, ...args] = enforced(policyPath, ['bash', '-c', 'cat src/../secret/s.txt; echo RAN']);
    const r = spawnSync(file, args, { cwd: repo, encoding: 'utf8', env: env(side) });
    r.report = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null;
    assert.ok(!r.stdout.includes(SECRET), `leaked: ${r.stdout}`);
    refusedToStart(r, /cannot read the policy/);
    assert.doesNotMatch(r.stderr, /Traceback/);
  });
}

test('refused to start: the report is written where the task may not write', { skip: NO_LANDLOCK }, () => {
  const repo = toyRepo();
  const report = join(dirname(repo), `landlock-report-${randomBytes(6).toString('hex')}.json`);
  temps.push(report);
  const side = beside();
  const policyPath = join(side, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(buildPolicy(repo, TASK, { report })));
  const fd = openSync(join(repo, 'secret/s.txt'), 'r');
  try {
    const [file, ...args] = enforced(policyPath, ['cat']);
    const r = spawnSync(file, args, { cwd: repo, encoding: 'utf8', stdio: [fd, 'pipe', 'pipe'], env: env(side) });
    assert.equal(r.status, 125, r.stderr);
    assert.match(JSON.parse(readFileSync(report, 'utf8')).refused, /descriptor 0/);
  } finally {
    closeSync(fd);
  }
});

test('refused to start: a bad --max-abi or a missing policy exits 125 with no traceback', { skip: !HAS_PYTHON && 'python3 is missing' }, () => {
  const side = beside();
  for (const args of [['--max-abi=x', join(side, 'p.json'), '--', 'true'], [join(side, 'missing.json'), '--', 'true']]) {
    const r = spawnSync('python3', ['-I', HELPER, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 125, `${args}: ${r.stderr}`);
    assert.match(r.stderr, /^stamp landlock: /);
    assert.doesNotMatch(r.stderr, /Traceback/);
  }
});

test('buildPolicy: a nested repo git lists as a folder gets no folder rule', () => {
  const repo = toyRepo();
  write(repo, 'src/nested/secret.txt', 's\n');
  initRepo(join(repo, 'src/nested'));
  const paths = pathsOf(buildPolicy(repo, TASK, { report: '/nowhere' }));
  assert.ok(!paths.some((p) => p.startsWith('src/nested')), JSON.stringify(paths));
});

test('buildPolicy: a tracked path whose folder is now a link gets no rule', () => {
  const repo = toyRepo();
  write(repo, 'secret/in.txt', 's\n');
  rmSync(join(repo, 'src'), { recursive: true });
  symlinkSync('secret', join(repo, 'src'));
  const paths = pathsOf(buildPolicy(repo, TASK, { report: '/nowhere' }));
  assert.ok(!paths.includes('src/in.txt'), JSON.stringify(paths));
});

test('buildPolicy: a tracked file whose folder is now a file gets no rule', () => {
  const repo = toyRepo();
  rmSync(join(repo, 'src'), { recursive: true });
  write(repo, 'src', 'now a file\n');
  const paths = pathsOf(buildPolicy(repo, TASK, { report: '/nowhere' }));
  assert.ok(!paths.some((p) => p.startsWith('src/')), JSON.stringify(paths));
});

test('buildPolicy: a tracked file whose folder is now a link to itself gets no rule', () => {
  const repo = toyRepo();
  rmSync(join(repo, 'src'), { recursive: true });
  symlinkSync('src', join(repo, 'src'));
  const task = { ...TASK, scratch: ['src/tmp/**'] };
  const paths = pathsOf(buildPolicy(repo, task, { report: '/nowhere' }));
  assert.ok(!paths.some((p) => p.startsWith('src/')), JSON.stringify(paths));
});

test('buildPolicy: a tracked file in a folder that cannot be searched stops it with a line that names the file', {
  skip: process.getuid?.() === 0 && 'root searches every folder',
}, () => {
  const repo = toyRepo();
  chmodSync(join(repo, 'src'), 0o600);
  try {
    assert.throws(() => buildPolicy(repo, TASK, { report: '/nowhere' }), (e) => {
      assert.match(e.message, /src\/in\.txt\b.*EACCES/);
      assert.equal(e.stack.includes('lstatSync'), false, 'the error is the readable one, not lstat\'s own');
      return true;
    });
  } finally {
    chmodSync(join(repo, 'src'), 0o755);
  }
});

test('buildPolicy: a covered or writable folder under a file gets no rule', () => {
  const repo = toyRepo();
  const task = { ...TASK, covered: ['src/in.txt/lib/**'], scratch: ['src/in.txt/tmp/**'] };
  const paths = pathsOf(buildPolicy(repo, task, { report: '/nowhere' }));
  assert.ok(!paths.some((p) => p.startsWith('src/in.txt/')), JSON.stringify(paths));
});

// ---------- traced, which says when a refusal would reach an enforced run's strace ----------

test('traced: reads TracerPid, and a status file that cannot be read says no', () => {
  const side = beside();
  writeFileSync(join(side, 'free'), 'Name:\tnode\nTracerPid:\t0\nUid:\t0\n');
  writeFileSync(join(side, 'held'), 'Name:\tnode\nTracerPid:\t4242\nUid:\t0\n');
  assert.equal(traced(join(side, 'free')), false);
  assert.equal(traced(join(side, 'held')), true);
  assert.equal(traced(join(side, 'missing')), false);
});

test('traced: a process strace runs is traced', {
  skip: TRACED || (spawnSync('strace', ['-o', '/dev/null', 'true']).status !== 0 && 'strace cannot run here'),
}, () => {
  const helpers = join(dirname(HELPER), 'stamp.helpers.mjs');
  const probe = `import(${JSON.stringify(helpers)}).then((h) => console.log(h.traced(), String(h.TRACED)))`;
  const plainRun = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8' });
  assert.equal(plainRun.stdout.trim(), 'false false', plainRun.stderr);
  const underStrace = spawnSync('strace', ['-f', '-o', '/dev/null', process.execPath, '-e', probe], { encoding: 'utf8' });
  assert.match(underStrace.stdout, /^true this process is traced/, underStrace.stderr);
});
