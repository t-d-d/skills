import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lib, tempDir, makeRepo, PASS, tree } from './stamp.helpers.mjs';

// stamp.mjs: the tree `run` takes before a task runs, what differs from it after, the folders
// scratch takes, and the lines of the refusal log. stamp.helpers.mjs holds what the files share.

describe('stamp.mjs: the folders scratch takes', () => {
  test('a scratch glob takes a folder only when it takes everything under it', async () => {
    const { scratchOf } = await lib();
    assert.equal(scratchOf(['tmp/**']).has('tmp'), true);
    assert.equal(scratchOf(['tmp/*']).has('tmp'), false);
    assert.equal(scratchOf(['tmp/*']).has('tmp/t1'), true);
    assert.equal(scratchOf(['**/__pycache__/**']).has('pkg/__pycache__'), true);
    assert.equal(scratchOf(['dist/**/*.js']).has('dist'), false);
  });

  test('a folder that held something the scratch globs leave out is not scratch', async () => {
    const { scratchOf } = await lib();
    const kept = tree('dist/keep/f.txt', 'dist/o.js');
    const not = scratchOf(['dist/**', '!dist/keep/**'], kept);
    assert.deepEqual(['dist', 'dist/keep', 'dist/keep/f.txt', 'dist/o.js', 'dist/new'].map((f) => not.has(f)), [false, false, false, true, true]);
    const shallow = scratchOf(['build/*/*', 'tmp/**'], tree('build/top.txt', 'build/a/b'));
    assert.deepEqual(['build', 'build/a', 'build/a/b'].map((f) => shallow.has(f)), [false, false, true]);
  });

  test('a scratch glob takes only what it matches, whatever a folder is called', async () => {
    const { scratchOf } = await lib();
    const before = tree('b.txt', 'vendor/x/f', 'third_party/x/f', 'third_party/y', 'tmp/a/b');
    assert.equal(scratchOf(['**/x/**'], before).has('b.txt'), false);
    assert.equal(scratchOf(['**/x/**'], before).has('vendor/x'), true);
    assert.equal(scratchOf(['third_party/x/**'], before).has('third_party'), false);
    assert.equal(scratchOf(['*/*/**'], before).has('b.txt'), false);
    assert.equal(scratchOf(['tmp/*/*'], tree('tmp/a/b')).has('tmp'), false);
    const { buildTask } = await lib();
    assert.equal(scratchOf(buildTask('t', { run: 'x', inputs: ['a'], scratch: ['./out/**'] }).scratch).has('out/a'), true);
    // The result file is scratch whatever a "!" pattern says.
    assert.equal(scratchOf(['reports/**', '!reports/*.json'], before, ['reports/result.json']).has('reports/result.json'), true);
  });
});

describe('stamp.mjs: the lines of a log', () => {
  test('the lines of a log are read whole, across the pieces the file is read in', async () => {
    const { linesOf } = await lib();
    const dir = tempDir('stamped-lines-');
    const long = 'é'.repeat(700_000);
    const text = ['first', long, '', 'ünï', 'last'].join('\n');
    writeFileSync(join(dir, 'refusals.log'), `${text}\n`);
    assert.deepEqual([...linesOf(join(dir, 'refusals.log'))], text.split('\n'));
    writeFileSync(join(dir, 'open.log'), 'no newline at the end');
    assert.deepEqual([...linesOf(join(dir, 'open.log'))], ['no newline at the end']);
  });
});

describe('stamp.mjs: the tree before a run, and what differs after it', () => {
  const repoWith = () => {
    const root = realpathSync(makeRepo({ t: PASS }, { 'keep.txt': 'k\n', '.gitignore': 'tmp/\n', 'tmp/t1': 't\n' }));
    symlinkSync('src/a.txt', join(root, 'lnk'));
    mkdirSync(join(root, 'empty'));
    return root;
  };
  // Long enough for the file system's clock to move, so a change shows in a file's times.
  const tick = () => spawnSync('sleep', ['0.02']);

  test('scanTree lists every file, folder and link but .git and .stamps, ignored ones too', async () => {
    const { scanTree } = await lib();
    const root = repoWith();
    mkdirSync(join(root, '.stamps'));
    writeFileSync(join(root, '.stamps/t.json'), '{}');
    const t = scanTree(root);
    assert.deepEqual([...t.keys()].sort(), ['.gitignore', 'empty', 'keep.txt', 'lnk', 'src', 'src/a.txt', 'src/b.txt', 'stamp.config.json', 'tmp', 'tmp/t1']);
    assert.equal(t.get('src').kind, 'd');
    assert.equal(t.get('src/a.txt').kind, 'f');
    assert.deepEqual([t.get('lnk').kind, t.get('lnk').link], ['l', 'src/a.txt']);
  });

  test('scanTree keeps the links under .git and .stamps, and nothing else there', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    symlinkSync('../src', join(root, '.git/lnk'));
    mkdirSync(join(root, '.stamps'));
    symlinkSync('../keep.txt', join(root, '.stamps/l'));
    const t = scanTree(root);
    assert.deepEqual([...t.keys()].filter((k) => k.startsWith('.git/') || k.startsWith('.stamps/')).sort(), ['.git/lnk', '.stamps/l']);
    assert.deepEqual([t.get('.git/lnk').kind, t.get('.git/lnk').link], ['l', '../src']);
    rmSync(join(root, '.git/lnk'));
    assert.deepEqual(changedSince(root, t), []);
  });

  test('a file whose other name comes or goes differs as "linked", and one with a single name as "changed"', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const store = realpathSync(tempDir('store-'));
    spawnSync('ln', [join(root, 'src/a.txt'), join(store, 'a')]);
    const before = scanTree(root);
    tick();
    spawnSync('ln', [join(store, 'a'), join(store, 'b')]);
    chmodSync(join(root, 'src/b.txt'), 0o600);
    chmodSync(join(root, 'src/b.txt'), 0o644);
    assert.deepEqual(changedSince(root, before).map((c) => `${c.what} ${c.path}`).sort(), ['changed src/b.txt', 'linked src/a.txt']);
    rmSync(join(store, 'b'));
    rmSync(join(store, 'a'));
    assert.deepEqual(changedSince(root, before).filter((c) => c.path === 'src/a.txt').map((c) => c.what), ['linked']);
  });

  test('a folder from before the run whose mode changed differs as "changed"', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const before = scanTree(root);
    chmodSync(join(root, 'src'), 0o700);
    assert.deepEqual(changedSince(root, before), [{ path: 'src', what: 'changed' }]);
  });

  test('a folder from before the run whose owner changed differs as "changed"', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const before = scanTree(root);
    // Taken from the other side, as a chown needs a right a test may not have.
    before.get('src').gid += 1n;
    assert.deepEqual(changedSince(root, before), [{ path: 'src', what: 'changed' }]);
  });

  test('nothing differs after a run that only reads and makes new names', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const before = scanTree(root);
    readFileSync(join(root, 'src/a.txt'));
    writeFileSync(join(root, 'src/new.txt'), 'n');
    mkdirSync(join(root, 'empty/sub'));
    assert.deepEqual(changedSince(root, before), []);
  });

  test('a file written, removed, replaced, hard linked or given new times differs, and so does a link or a folder', async () => {
    const { scanTree, changedSince } = await lib();
    const changes = {
      'a file appended to': (root) => writeFileSync(join(root, 'src/a.txt'), 'more', { flag: 'a' }),
      'a file written with the same bytes': (root) => writeFileSync(join(root, 'src/a.txt'), 'a\n'),
      'a file removed': (root) => rmSync(join(root, 'src/a.txt')),
      'a file removed and made again': (root) => {
        rmSync(join(root, 'src/a.txt'));
        writeFileSync(join(root, 'src/a.txt'), 'a\n');
      },
      'a file moved away and back': (root) => {
        renameSync(join(root, 'src/a.txt'), join(root, 'x'));
        renameSync(join(root, 'x'), join(root, 'src/a.txt'));
      },
      'a file hard linked': (root) => spawnSync('ln', [join(root, 'src/a.txt'), join(root, 'hl')]),
    };
    for (const [name, change] of Object.entries(changes)) {
      const root = repoWith();
      const before = scanTree(root);
      tick();
      change(root);
      assert.deepEqual(changedSince(root, before).map((c) => c.path), ['src/a.txt'], name);
    }

    const root = repoWith();
    const before = scanTree(root);
    tick();
    rmSync(join(root, 'lnk'));
    symlinkSync('src/b.txt', join(root, 'lnk'));
    rmSync(join(root, 'empty'), { recursive: true });
    writeFileSync(join(root, 'empty'), 'now a file');
    assert.deepEqual(changedSince(root, before).map((c) => c.path).sort(), ['empty', 'lnk']);
  });

  test('a file whose name is not UTF-8 is in the tree, under the text its bytes decode to', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const raw = Buffer.concat([Buffer.from(`${root}/src/lat`), Buffer.from([0xe9]), Buffer.from('n.txt')]);
    writeFileSync(raw, 'l');
    const before = scanTree(root);
    const name = 'src/lat\uFFFDn.txt';
    assert.equal(before.get(name)?.kind, 'f', [...before.keys()].join(' '));
    assert.deepEqual(changedSince(root, before), []);
    tick();
    writeFileSync(raw, 'more', { flag: 'a' });
    assert.deepEqual(changedSince(root, before).map((c) => c.path), [name]);
  });

  // Root lists any folder, so this case needs another user.
  test('a folder that cannot be listed is named, so that a run can refuse to run the task', { skip: process.getuid?.() === 0 ? 'root lists every folder' : false }, async () => {
    const { scanTree } = await lib();
    const root = repoWith();
    mkdirSync(join(root, 'closed'));
    writeFileSync(join(root, 'closed/x'), 'x');
    chmodSync(join(root, 'closed'), 0o300);
    try {
      const unlisted = [];
      scanTree(root, unlisted);
      assert.deepEqual(unlisted, ['closed']);
    } finally {
      chmodSync(join(root, 'closed'), 0o700);
    }
    // A folder that can be listed and not searched hides what its names are.
    chmodSync(join(root, 'closed'), 0o400);
    try {
      const unlisted = [];
      scanTree(root, unlisted);
      assert.deepEqual(unlisted, ['closed']);
    } finally {
      chmodSync(join(root, 'closed'), 0o700);
    }
  });

  test('what an exempt path holds may differ', async () => {
    const { scanTree, changedSince, matcher } = await lib();
    const root = repoWith();
    const before = scanTree(root);
    tick();
    writeFileSync(join(root, 'tmp/t1'), 'again');
    assert.deepEqual(changedSince(root, before).map((c) => c.path), ['tmp/t1']);
    assert.deepEqual(changedSince(root, before, matcher(['tmp/**'])), []);
  });
});

