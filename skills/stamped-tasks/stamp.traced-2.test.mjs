import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { temps, tempDir, git, write, makeRepo, stamp, stampOf, hasStamp, makeLinkedRepo, LINKED, refusedReads, enforceNeeds, committedOf } from './stamp.helpers.mjs';

// stamp.mjs: tasks run with the kernel enforcing their globs, end to end, second half:
// scratch, .git and .stamps, folders a task may not remove, the result file, and folders
// above the repo. The cases skip where this machine cannot enforce. stamp.helpers.mjs holds
// what the files share.

const { skip } = await enforceNeeds();

describe('stamp.mjs: scratch is emptied before the task runs', () => {
  // A task that writes, into the repo's scratch, what it found there when it started.
  const SEEN = 'mkdir -p seen && { find cache -print | sort; } > seen/list && cat src/a.txt';
  const repoWith = (scratch, files = {}) => makeRepo({ t: { run: SEEN, inputs: ['src/**'], scratch: [...scratch, 'seen/**'] } }, { '.gitignore': 'cache/\nseen/\n', ...files });
  const seen = (repo) => readFileSync(join(repo, 'seen/list'), 'utf-8').trim().split('\n');

  for (const [how, env] of [['enforced', {}], ['unenforced', { STAMP_LANDLOCK_MAX_ABI: '1' }]]) {
    test(`run, ${how}: a file an earlier run left under P/** is gone when the command starts, and P stays`, { skip: how === 'enforced' && skip }, () => {
      const repo = repoWith(['cache/**']);
      write(repo, 'cache/old.txt', 'old\n');
      write(repo, 'cache/deep/er/old.txt', 'old\n');
      const r = stamp(repo, ['run'], env);
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(seen(repo), ['cache']);
    });
  }

  test('discover and audit empty scratch too', { skip }, () => {
    const repo = repoWith(['cache/**']);
    write(repo, 'cache/old.txt', 'old\n');
    assert.equal(stamp(repo, ['discover', 't']).status, 0);
    assert.deepEqual(seen(repo), ['cache']);
    assert.equal(stamp(repo, ['run', '--write']).status, 0);
    write(repo, 'cache/old.txt', 'old\n');
    assert.equal(stamp(repo, ['audit']).status, 0);
    assert.deepEqual(seen(repo), ['cache']);
  });

  test('a link under scratch that points outside the repo is removed as a link, and its target is untouched', { skip }, () => {
    const out = realpathSync(tempDir('outside-'));
    writeFileSync(join(out, 'target.txt'), 'keep me\n');
    mkdirSync(join(out, 'dir'));
    writeFileSync(join(out, 'dir/inside.txt'), 'keep me too\n');
    const repo = repoWith(['cache/**']);
    mkdirSync(join(repo, 'cache'));
    symlinkSync(join(out, 'target.txt'), join(repo, 'cache/l'));
    symlinkSync(join(out, 'dir'), join(repo, 'cache/d'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(seen(repo), ['cache']);
    assert.equal(readFileSync(join(out, 'target.txt'), 'utf-8'), 'keep me\n');
    assert.equal(readFileSync(join(out, 'dir/inside.txt'), 'utf-8'), 'keep me too\n');
  });

  test('a file a scratch glob names with no wildcard is empty when the command starts, and gone after where the task left it empty', { skip }, () => {
    const run = 'wc -c < notes.txt > seen/size && cat src/a.txt';
    const repo = makeRepo({ t: { run, inputs: ['src/**'], scratch: ['notes.txt', 'seen/**'] } }, { '.gitignore': 'notes.txt\nseen/\n' });
    write(repo, 'notes.txt', 'left by an earlier run\n');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(join(repo, 'seen/size'), 'utf-8').trim(), '0');
    assert.ok(!existsSync(join(repo, 'notes.txt')));
  });

  test('with scratch empty at the start, a read under scratch needs no "covered" glob', { skip }, () => {
    const repo = makeRepo({ t: { run: 'mkdir -p cache && cp src/a.txt cache/a && cat cache/a', inputs: ['src/**'], scratch: ['cache/**'] } }, { '.gitignore': 'cache/\n' });
    write(repo, 'cache/old', 'old\n');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /refused/);
  });

  test('a task that rewrites, removes and renames files under scratch is stamped', { skip }, () => {
    const repo = makeRepo({ t: { run: 'echo x > cache/c; rm -r cache/deep; mv cache/c cache/c2; cat src/a.txt', inputs: ['src/**'], scratch: ['cache/**'] } }, { '.gitignore': 'cache/\n' });
    write(repo, 'cache/deep/d', 'd\n');
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.equal(committedOf(repo, 't').enforced, true);
  });
});

describe('stamp.mjs: .git is read-only, and .stamps is like any undeclared file', () => {
  test('a task that reads a file under .stamps ends REFUSED', { skip }, () => {
    const repo = makeRepo({ other: { run: 'cat src/b.txt', inputs: ['src/b.txt'] }, t: { run: 'cat .stamps/other.json; cat src/a.txt', inputs: ['src/a.txt'] } });
    assert.equal(stamp(repo, ['run', '--write', 'other']).status, 0);
    const r = stamp(repo, ['run', 't']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(refusedReads(r.out), ['.stamps/other.json']);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('git status, git diff, git log and git ls-files print in an enforced task what they print outside it', { skip }, () => {
    const cmds = 'git status --porcelain && git diff --stat && git log -1 --format=%H && git ls-files -co --exclude-standard';
    const repo = makeRepo({ t: { run: `mkdir -p out && { ${cmds}; } > out/git.txt`, inputs: ['**'], scratch: ['out/**'] } }, { '.gitignore': 'out/\n' });
    write(repo, 'src/a.txt', 'changed and not committed\n');
    const outside = spawnSync('sh', ['-c', cmds], { cwd: repo, encoding: 'utf-8' });
    assert.equal(outside.status, 0, outside.stderr);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /refused/);
    assert.equal(readFileSync(join(repo, 'out/git.txt'), 'utf-8'), outside.stdout);
  });

  for (const cmd of ['git add -A', 'git config x.y z']) {
    test(`a task that runs ${cmd} fails and leaves .git as it was`, { skip }, () => {
      const repo = makeRepo({ t: { run: `cat src/a.txt && ${cmd}`, inputs: ['**'] } });
      write(repo, 'src/new.txt', 'n\n');
      const files = () => Object.fromEntries(['index', 'config'].map((f) => [f, readFileSync(join(repo, '.git', f), 'hex')]));
      const before = files();
      const r = stamp(repo, ['run']);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /^FAILED   t /m);
      assert.match(r.out, /an enforced task may not write under \.git or \.stamps/);
      assert.doesNotMatch(r.out, /"scratch" glob that names them/);
      assert.deepEqual(files(), before);
    });
  }
});

describe('stamp.mjs: a task may empty a scratch or output folder, and may not remove it', () => {
  test('"rm -rf dist && mkdir dist" fails, and the line names dist and the fix', { skip }, () => {
    const repo = makeRepo({ t: { run: 'rm -rf dist && mkdir dist && echo x > dist/out', inputs: ['src/**'], outputs: ['dist/**'] } }, { 'dist/old': 'o\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^FAILED   t /m);
    assert.match(r.out, /^t: the task tried to remove or rename the folder dist, which its "outputs" names\. An enforced task may empty such a folder and may not remove it\. Change "rm -rf dist" to "find dist -mindepth 1 -delete"\.$/m);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('the same task with "find dist -mindepth 1 -delete" gets a stamp', { skip }, () => {
    const repo = makeRepo({ t: { run: 'find dist -mindepth 1 -delete && echo x > dist/out', inputs: ['src/**'], outputs: ['dist/**'] } }, { 'dist/old': 'o\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').outputs), ['dist/out']);
  });

  test('run never removes or moves an output, before or after a task', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['src/**'], outputs: ['dist/**'] } }, { 'dist/old': 'o\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(join(repo, 'dist/old'), 'utf-8'), 'o\n');
  });
});

describe('stamp.mjs: the result file', () => {
  const MSG = /^t: the task tried to remove or replace result\.json, which its "result" names\. .* Put the file in a folder the task owns, as "result": "out\/result\.json" with "scratch": \["out\/\*\*"\]\.$/m;

  test('a result left by an earlier run is not copied into the stamp where the task no longer writes one', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['src/**'], result: 'result.json' } }, { '.gitignore': 'result.json\n' });
    write(repo, 'result.json', '{"old": true}\n');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').result, null);
    assert.match(r.out, /note: t names "result\.json" as its "result", and the run did not write it/);
  });

  test('a task that removes its result gets the line that says so, and the fix', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt && rm result.json', inputs: ['src/**'], result: 'result.json' } }, { '.gitignore': 'result.json\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, MSG);
  });

  test('a task that renames a temporary file over its result gets the line that says so', { skip }, () => {
    const repo = makeRepo({ t: { run: 'f=$(mktemp) && echo 1 > "$f" && mv -f "$f" result.json; cat src/a.txt', inputs: ['src/**'], result: 'result.json' } }, { '.gitignore': 'result.json\n' });
    const r = stamp(repo, ['run']);
    assert.match(r.out, MSG);
    assert.ok(!hasStamp(repo, 't') || stampOf(repo, 't').result === null, r.out);
  });

  test('the same task with its result under a scratch folder works', { skip }, () => {
    const run = 'f=$(mktemp -p out) && echo 1 > "$f" && mv -f "$f" out/result.json && cat src/a.txt';
    const repo = makeRepo({ t: { run, inputs: ['src/**'], result: 'out/result.json', scratch: ['out/**'] } }, { '.gitignore': 'out/\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').result, 1);
  });
});

describe('stamp.mjs: a folder above the repo', () => {
  test('a task that makes a folder directly in a folder above the repo gets a line naming the path and the mkdir -p command', { skip }, () => {
    const repo = realpathSync(makeRepo({ t: { run: 'mkdir "$NEW" && cat src/a.txt', inputs: ['src/**'] } }));
    const made = join(dirname(repo), `stamped-new-${randomBytes(6).toString('hex')}`);
    temps.push(made);
    const r = stamp(repo, ['run'], { NEW: made });
    assert.equal(r.status, 1, r.out);
    assert.ok(r.out.includes(`t: the task tried to make the folder ${made}, directly in a folder above the repo, where an enforced task may not make a new entry. Run "mkdir -p ${made}" before "stamp run".`), r.out);
    mkdirSync(made);
    assert.equal(stamp(repo, ['run'], { NEW: join(made, 'sub') }).status, 0, 'inside a folder made before the run, it may');
  });
});

describe('stamp.mjs: an enforced run, links and mounts', () => {
  test('a read through tracked symlinks to declared files is stamped', { skip }, () => {
    const repo = makeLinkedRepo(LINKED);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').enforced, true);
  });

  // A repo whose git-ignored node_modules holds files that each have a second name in a store
  // outside the repo, as pnpm makes them.
  const STORE_LINKED = { 'node_modules/p/a.js': 'a\n', 'node_modules/p/b.js': 'b\n' };
  const storeRepo = (task, files = {}) => {
    const repo = makeRepo({ t: task }, { '.gitignore': 'node_modules/\nran.txt\n', ...STORE_LINKED, ...files });
    const store = realpathSync(tempDir('store-'));
    for (const [i, f] of Object.keys(STORE_LINKED).entries()) linkSync(join(repo, f), join(store, String(i)));
    return { repo, store };
  };
  const LINKED_LINE = /^LINKED   t: these files have a second name/m;

  test('a task that does not read an ignored folder whose files have a second name outside the repo runs, enforced, and passes', { skip }, () => {
    const { repo } = storeRepo({ run: 'cat src/a.txt', inputs: ['src/**'] });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, LINKED_LINE);
    assert.match(r.out, /^STAMPED  t  \(2 files, enforced, \d+s\)$/m);
    assert.equal(stampOf(repo, 't').enforced, true);
  });

  test('the same task, reading one of those files by its path in the repo, ends REFUSED', { skip }, () => {
    const { repo } = storeRepo({ run: 'cat node_modules/p/a.js; cat src/a.txt', inputs: ['src/**'] });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^REFUSED  t:/m);
    assert.deepEqual(refusedReads(r.out), ['node_modules/p/a.js']);
    assert.ok(!hasStamp(repo, 't'));
  });

  const endsLinked = (repo, file) => {
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, LINKED_LINE);
    assert.match(r.out, new RegExp(`^\\s+files \\(1\\):\\n\\s+${file.replace(/[./]/g, '\\$&')}$`, 'm'));
    assert.ok(!existsSync(join(repo, 'ran.txt')), 'the task ran');
    assert.ok(!hasStamp(repo, 't'));
  };
  const TASK = { run: 'echo ran > ran.txt; cat src/a.txt', inputs: ['src/**'], scratch: ['ran.txt'] };

  test('beside an ignored linked folder, an undeclared tracked file with a second name still ends LINKED', { skip }, () => {
    const { repo, store } = storeRepo(TASK, { 'lib/h.txt': 'h\n' });
    linkSync(join(repo, 'lib/h.txt'), join(store, 'h'));
    endsLinked(repo, 'lib/h.txt');
  });

  test('an undeclared file neither tracked nor ignored, with a second name, still ends LINKED', { skip }, () => {
    const { repo, store } = storeRepo(TASK);
    write(repo, 'new.txt', 'n\n');
    linkSync(join(repo, 'new.txt'), join(store, 'n'));
    endsLinked(repo, 'new.txt');
  });

  test('an undeclared tracked file that a .gitignore pattern matches, with a second name, still ends LINKED', { skip }, () => {
    const { repo, store } = storeRepo(TASK);
    write(repo, 'node_modules/kept.js', 'k\n');
    git(repo, 'add', '-f', 'node_modules/kept.js');
    git(repo, 'commit', '-q', '-m', 'kept');
    linkSync(join(repo, 'node_modules/kept.js'), join(store, 'k'));
    endsLinked(repo, 'node_modules/kept.js');
  });

  const can = (...cmd) => spawnSync(cmd[0], cmd.slice(1), { stdio: 'ignore', timeout: 10000 }).status === 0;
  test('a task that mounts fails, since an enforced task may not mount', { skip: skip || (can('unshare', '-rm', 'true') ? false : 'no mount namespace can be made here') }, () => {
    const repo = makeRepo({ t: { run: 'unshare -rm sh -c "mount --bind src src" && cat src/a.txt', inputs: ['src/**'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.ok(!hasStamp(repo, 't'));
    assert.ok(lstatSync(join(repo, 'src')).isDirectory());
    assert.deepEqual(readdirSync(join(repo, 'src')).sort(), ['a.txt', 'b.txt']);
    rmSync(join(repo, 'src'), { recursive: true, force: true });
  });
});
