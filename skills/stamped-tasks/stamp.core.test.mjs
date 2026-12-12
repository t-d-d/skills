import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT, lib, tempDir, git, initRepo, write, config, makeRepo, stamp, stampOf, hasStamp, PASS, makeLinkedRepo, LINKED, BUILD, enforceNeeds, refusedReads } from './stamp.helpers.mjs';

// stamp.mjs records a slow command's passing result in git as a stamp, and
// reruns the command only when its input files change. The stamp*.test.mjs
// files beside it test it, and this one its stamps: when one is fresh, what
// it hashes, and when it is written. stamp.helpers.mjs holds what the files share.

describe('stamp.mjs: fresh, stale and missing', () => {
  test('a task never stamped is missing, and check exits 1', () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1);
    assert.match(r.out, /MISSING\s+t/);
  });

  test('a stamped task is fresh, and check exits 0', () => {
    const repo = makeRepo({ t: PASS });
    assert.equal(stamp(repo, ['run', '--no-enforce']).status, 0);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /fresh\s+t/);
  });

  test('a stale report names the changed, added and removed files', () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-enforce']);
    write(repo, 'src/a.txt', 'a2\n');
    write(repo, 'src/new.txt', 'n\n');
    git(repo, 'rm', '-q', 'src/b.txt');
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1);
    assert.match(r.out, /STALE\s+t/);
    assert.match(r.out, /changed\s+src\/a\.txt/);
    assert.match(r.out, /added\s+src\/new\.txt/);
    assert.match(r.out, /removed\s+src\/b\.txt/);
  });

  test('check exits 0 only when every task is fresh', () => {
    const repo = makeRepo({ t: PASS, u: { run: 'cat src/b.txt', inputs: ['src/b.txt'] } });
    stamp(repo, ['run', '--no-enforce', 't']);
    assert.equal(stamp(repo, ['check']).status, 1);
    stamp(repo, ['run', '--no-enforce', 'u']);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a file a "!" pattern excludes can change and the stamp stays fresh', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**', '!src/b.txt'] } });
    stamp(repo, ['run', '--no-enforce']);
    write(repo, 'src/b.txt', 'changed\n');
    assert.equal(stamp(repo, ['check']).status, 0);
    assert.ok(!('src/b.txt' in stampOf(repo, 't').files));
  });
});

describe("stamp.mjs: a task's own definition is part of its hash", () => {
  const other = { run: 'cat src/b.txt', inputs: ['src/b.txt'] };
  const changes = {
    run: { run: 'cat src/a.txt src/a.txt' },
    inputs: { inputs: ['src/**', 'docs/**'] },
    covered: { covered: ['vendor/**'] },
    env: { env: ['SOME_NAME'] },
    tools: { tools: ['echo v2'] },
    untraceable: { untraceable: true },
    scratch: { scratch: ['tmp/**'] },
    outputs: { outputs: ['out/**'] },
  };
  for (const [field, change] of Object.entries(changes)) {
    test(`a change to "${field}" makes that task stale and leaves the other fresh`, () => {
      const repo = makeRepo({ t: PASS, other });
      stamp(repo, ['run', '--no-enforce']);
      config(repo, { t: { ...PASS, ...change }, other });
      const r = stamp(repo, ['check']);
      assert.match(r.out, /STALE\s+t/);
      assert.match(r.out, /fresh\s+other/);
    });
  }

  test('an env value changes the hash, and the stamp does not hold the value', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    stamp(repo, ['run', '--no-enforce'], { MODEL: 'secret-model-one' });
    assert.equal(stamp(repo, ['check'], { MODEL: 'secret-model-one' }).status, 0);
    assert.equal(stamp(repo, ['check'], { MODEL: 'secret-model-two' }).status, 1);
    assert.ok(!readFileSync(join(repo, '.stamps/t.json'), 'utf-8').includes('secret-model-one'));
  });

  test('an env variable that is unset and one set to "" hash apart, either way round', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    const unset = stamp(repo, ['run', '--no-enforce']);
    assert.equal(unset.status, 0, unset.out);
    assert.equal(stamp(repo, ['check']).status, 0);
    assert.match(stamp(repo, ['check'], { MODEL: '' }).out, /STALE\s+t/);

    const empty = stamp(repo, ['run', '--no-enforce'], { MODEL: '' });
    assert.equal(empty.status, 0, empty.out);
    assert.equal(stamp(repo, ['check'], { MODEL: '' }).status, 0);
    assert.match(stamp(repo, ['check']).out, /STALE\s+t/);
  });

  test("a tool's output is recorded, and a change to it is named as drift", () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['cat tool-version'] } }, { 'tool-version': '1.0\n' });
    stamp(repo, ['run', '--no-enforce']);
    assert.equal(stampOf(repo, 't').tools['cat tool-version'], '1.0');
    write(repo, 'tool-version', '2.0\n');
    assert.match(stamp(repo, ['check']).out, /tool\s+cat tool-version: 1\.0 -> 2\.0/);
  });

  test('a changed "run" is named in the drift with its old and new value', () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-enforce']);
    config(repo, { t: { ...PASS, run: 'cat src/a.txt src/b.txt' } });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /run {6}cat src\/a\.txt -> cat src\/a\.txt src\/b\.txt/);
    assert.doesNotMatch(r.out, /undefined/);
  });

  test('a changed glob list is named in the drift with its old and new value', () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-enforce']);
    config(repo, { t: { ...PASS, covered: ['vendor/**'] } });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /covered\s+\[\] -> \["vendor\/\*\*"\]/);
    assert.doesNotMatch(r.out, /undefined/);
  });

  test('a tool added to "tools" reads as added, with its output', () => {
    const repo = makeRepo({ t: PASS }, { 'tool-version': '1.0\n' });
    stamp(repo, ['run', '--no-enforce']);
    config(repo, { t: { ...PASS, tools: ['cat tool-version'] } });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /tool {5}added cat tool-version: 1\.0/);
    assert.doesNotMatch(r.out, /undefined/);
    assert.doesNotMatch(r.out, /tools\s+\[/, 'the tool line says it, and the list need not again');
  });

  test('a value over several lines stays on its drift line', () => {
    const repo = makeRepo({ t: PASS }, { 'tool-version': '1.0\n2.0\n' });
    stamp(repo, ['run', '--no-enforce']);
    config(repo, { t: { ...PASS, run: 'cat src/a.txt\ntrue', tools: ['cat tool-version'] } });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /run {6}cat src\/a\.txt -> "cat src\/a\.txt\\ntrue"/);
    assert.match(r.out, /tool {5}added cat tool-version: "1\.0\\n2\.0"/);
    assert.doesNotMatch(r.out, /^2\.0/m);
  });

  test('a tool removed from "tools" reads as removed', () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['cat tool-version'] } }, { 'tool-version': '1.0\n' });
    stamp(repo, ['run', '--no-enforce']);
    config(repo, { t: PASS });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /tool {5}removed cat tool-version/);
    assert.doesNotMatch(r.out, /undefined/);
  });

  test('a changed env value names the variable and not its value', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    stamp(repo, ['run', '--no-enforce'], { MODEL: 'secret-model-one' });
    const r = stamp(repo, ['check'], { MODEL: 'secret-model-two' });
    assert.match(r.out, /env {6}a value changed: MODEL/);
    assert.doesNotMatch(r.out, /secret-model/);
    assert.doesNotMatch(r.out, /task definition or an env value/);
  });

  test('a stamp from before the definition was kept still reads fresh, and keeps the old line when stale', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    stamp(repo, ['run', '--no-enforce'], { MODEL: 'one' });
    const s = stampOf(repo, 't');
    assert.ok(s.definition, 'the stamp holds the definition');
    delete s.definition;
    write(repo, '.stamps/t.json', JSON.stringify(s, null, 2) + '\n');
    assert.equal(stamp(repo, ['check'], { MODEL: 'one' }).status, 0);
    const r = stamp(repo, ['check'], { MODEL: 'two' });
    assert.match(r.out, /the task definition or an env value changed/);
  });

  test('the format version is in the hash and the stamp, so raising it makes every stamp stale', async () => {
    const { FORMAT } = await lib();
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-enforce']);
    assert.equal(stampOf(repo, 't').format, FORMAT);
    const source = readFileSync(SCRIPT, 'utf-8');
    const line = `export const FORMAT = ${FORMAT};`;
    assert.ok(source.includes(line), `the script has no line "${line}"`);
    const raised = join(tempDir('stamped-script-'), 'stamp.mjs');
    writeFileSync(raised, source.replace(line, `export const FORMAT = ${FORMAT + 1};`));
    assert.equal(stamp(repo, ['check'], {}, raised).status, 1);
  });
});

describe('stamp.mjs: globs', () => {
  test('a glob that ends in / takes everything under that folder, and not the folder or a name that starts the same', async () => {
    const { matcher } = await lib();
    const m = matcher(['dir/']);
    assert.deepEqual(['dir/a', 'dir/b/c', 'dir', 'dirx/a'].map(m), [true, true, false, false]);
  });
});

describe('stamp.mjs: symlinks', () => {
  test('a symlink to a folder is hashed by where it points, so repointing it makes the stamp stale', () => {
    const repo = makeLinkedRepo(LINKED);
    assert.equal(stamp(repo, ['run', '--no-enforce']).status, 0);
    assert.ok('web/fonts' in stampOf(repo, 't').files, 'the folder link is in the manifest');
    assert.equal(stamp(repo, ['check']).status, 0);

    rmSync(join(repo, 'web/fonts'));
    symlinkSync('../shared2/fonts', join(repo, 'web/fonts'));
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /changed\s+web\/fonts/);
  });

  test('a symlink to a file is stale when repointed, and when the file it reaches changes', () => {
    const repo = makeLinkedRepo({ ...LINKED, inputs: ['web/**'] });
    assert.equal(stamp(repo, ['run', '--no-enforce']).status, 0);
    write(repo, 'shared/app.js', 'changed\n');
    assert.equal(stamp(repo, ['check']).status, 1);
    write(repo, 'shared/app.js', 'app\n');
    assert.equal(stamp(repo, ['check']).status, 0);
    rmSync(join(repo, 'web/app.js'));
    symlinkSync('../shared2/fonts/a.txt', join(repo, 'web/app.js'));
    assert.equal(stamp(repo, ['check']).status, 1);
  });
});

describe('stamp.mjs: when a stamp is not written', () => {
  test('a task that exits non-zero gets no stamp, and run exits 1', () => {
    const repo = makeRepo({ t: { run: 'exit 3', inputs: ['src/**'] } });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1);
    assert.match(r.out, /FAILED\s+t\s+\(exit 3\)/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a task that writes to one of its own inputs gets no stamp, and the output names the file', () => {
    const repo = makeRepo({ t: { run: 'echo more >> src/a.txt', inputs: ['src/**'] } });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1);
    assert.match(r.out, /UNSTABLE\s+t/);
    assert.match(r.out, /changed\s+src\/a\.txt/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a fresh task is skipped, not rerun', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    stamp(repo, ['run', '--no-enforce']);
    stamp(repo, ['run', '--no-enforce']);
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\n');
  });

  test("a result file's contents are copied into the stamp", () => {
    const repo = makeRepo({ t: { run: `echo '{"score": 0.9}' > result.json`, inputs: ['src/**'], result: 'result.json' } });
    stamp(repo, ['run', '--no-enforce']);
    assert.deepEqual(stampOf(repo, 't').result, { score: 0.9 });
  });
});

describe('stamp.mjs: outputs a task writes and the repo commits', () => {
  test('a stamp records each output, and check is fresh while they match', () => {
    const repo = makeRepo({ t: BUILD });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    const s = stampOf(repo, 't');
    assert.deepEqual(Object.keys(s.outputs), ['out/a.txt']);
    assert.match(s.outputHash, /^[0-9a-f]{64}$/);
    assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\n');
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a task with no outputs keeps a stamp that names none', () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-enforce']);
    assert.ok(!('outputHash' in stampOf(repo, 't')));
    assert.ok(!('outputs' in stampOf(repo, 't')));
  });

  for (const [what, change, named] of [
    ['changed', (repo) => write(repo, 'out/a.txt', 'edited by hand\n'), /^\s+changed\s+out\/a\.txt$/m],
    ['added', (repo) => write(repo, 'out/extra.txt', 'x\n'), /^\s+added\s+out\/extra\.txt$/m],
    ['removed', (repo) => rmSync(join(repo, 'out/b.txt')), /^\s+removed\s+out\/b\.txt$/m],
  ]) {
    test(`an output ${what} after the stamp is ALTERED, check names the file, and list shows altered`, () => {
      // Two outputs, so a removal leaves one behind.
      const repo = makeRepo({ t: { ...BUILD, run: `${BUILD.run} && cp out/a.txt out/b.txt` } });
      stamp(repo, ['run', '--no-enforce']);
      assert.equal(stamp(repo, ['check']).status, 0);
      change(repo);
      const r = stamp(repo, ['check']);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /^ALTERED\s+t/m);
      assert.match(r.out, named);
      assert.match(stamp(repo, ['list']).out, /altered\s+t/);
    });
  }

  test('run rebuilds an altered task, and it is fresh again', () => {
    const repo = makeRepo({ t: BUILD });
    stamp(repo, ['run', '--no-enforce']);
    write(repo, 'out/a.txt', 'edited by hand\n');
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /RUN\s+t/);
    assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\n');
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test("a file under a task's outputs is not one of its inputs, whatever its inputs match", () => {
    const repo = makeRepo({ t: { ...BUILD, inputs: ['src/**', 'out/**'] } }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').files), ['src/a.txt', 'src/b.txt']);
  });

  test('a task that declares outputs and writes none git sees gets no stamp', () => {
    const repo = makeRepo({ t: BUILD }, { '.gitignore': 'out/\n' });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /NO OUTPUT\s+t/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('`outputs` prints each output path of the tasks named, and a tracked one the run removed', () => {
    const other = { run: 'cp src/b.txt gen.txt', inputs: ['src/b.txt'], outputs: ['gen.txt'] };
    const repo = makeRepo({ t: { ...BUILD, run: `rm -f out/old.txt && ${BUILD.run}` }, other, plain: PASS }, { 'out/old.txt': 'left over\n' });
    stamp(repo, ['run', '--no-enforce']);
    const all = stamp(repo, ['outputs']);
    assert.equal(all.status, 0, all.out);
    assert.equal(all.out, 'gen.txt\nout/a.txt\nout/old.txt\n');
    assert.equal(stamp(repo, ['outputs', 't']).out, 'out/a.txt\nout/old.txt\n');
    assert.equal(stamp(repo, ['outputs', '--nul']).out, 'gen.txt\0out/a.txt\0out/old.txt\0');
    assert.equal(stamp(repo, ['outputs', 'plain']).out, '');
  });

  test('an outputs glob that starts with ./ matches as it would without it', () => {
    const repo = makeRepo({ t: { ...BUILD, outputs: ['./out/**'] } });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').outputs), ['out/a.txt']);
    assert.equal(stamp(repo, ['outputs']).out, 'out/a.txt\n');
  });

  test('`outputs` prints nothing for a task whose stamp is not fresh, so a failed build is not committed', () => {
    const repo = makeRepo({ t: { ...BUILD, run: `${BUILD.run} && test ! -e broken` } });
    stamp(repo, ['run', '--no-enforce']);
    assert.equal(stamp(repo, ['outputs']).out, 'out/a.txt\n');
    write(repo, 'src/a.txt', 'changed\n');
    write(repo, 'broken', '');
    assert.equal(stamp(repo, ['run', '--no-enforce']).status, 1);
    const r = stamp(repo, ['outputs']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.out, '');
  });
});

describe('stamp.mjs: a task that reads what another task writes', () => {
  const USE = { run: 'echo ran >> log.txt; cat out/a.txt', inputs: ['out/**'] };
  const runs = (repo) => readFileSync(join(repo, 'log.txt'), 'utf-8').split('\n').filter(Boolean).length;

  test('listed after the task that writes its inputs, it runs once', () => {
    const repo = makeRepo({ build: BUILD, use: USE }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.equal(runs(repo), 1);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('listed before it, with its inputs in the tree, run exits 2 before any task runs', () => {
    const repo = makeRepo({ use: USE, build: BUILD }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /list build before use\b/);
    assert.match(r.out, /out\/a\.txt/);
    assert.ok(!existsSync(join(repo, 'log.txt')), 'no task ran');
    assert.ok(!hasStamp(repo, 'build') && !hasStamp(repo, 'use'));
  });

  test('listed before it, with its inputs made only by the run, run exits 2 once the writer has made them', () => {
    const repo = makeRepo({ use: USE, build: BUILD });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /list build before use\b/);
    assert.match(r.out, /out\/a\.txt/);
    assert.doesNotMatch(r.out, /ran before a task/);
    assert.equal(runs(repo), 1);
  });

  test('a task whose tools give new output on each call runs once', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'], tools: ['date +%s%N'] }, other: PASS });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1, r.out);
    assert.equal(runs(repo), 1);
    assert.doesNotMatch(r.out, /another task changes its inputs/);
  });

  test('--force reruns each task once', () => {
    const repo = makeRepo({ build: BUILD, use: USE }, { 'out/a.txt': 'old\n' });
    stamp(repo, ['run', '--no-enforce']);
    const r = stamp(repo, ['run', '--no-enforce', '--force']);
    assert.equal(r.status, 0, r.out);
    assert.equal(runs(repo), 2);
  });

  test("two tasks that read each other's outputs cannot be listed in order, and run exits 2", () => {
    const repo = makeRepo(
      {
        a: { run: 'echo x >> p/a.txt', inputs: ['q/**'], outputs: ['p/**'] },
        b: { run: 'echo y >> q/b.txt', inputs: ['p/**'], outputs: ['q/**'] },
      },
      { 'p/a.txt': '', 'q/b.txt': '' },
    );
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /list b before a\b.*q\/b\.txt/);
    assert.equal(readFileSync(join(repo, 'p/a.txt'), 'utf-8'), '', 'a did not run');
  });

  test('a task listed after that changes its inputs outside its "outputs" leaves it STALE, and run exits 1', () => {
    const repo = makeRepo({
      t: { run: 'cat mid/x.txt; true', inputs: ['mid/**', 'src/**'] },
      w: { run: 'mkdir -p mid && cp src/a.txt mid/x.txt', inputs: ['src/**'], scratch: ['mid/**'] },
    });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^STALE\s+t: a task listed after it changed its inputs/m);
    assert.match(r.out, /added\s+mid\/x\.txt/);
  });

  test('tasks named on the command line run in the order the config lists them, with no note', () => {
    const repo = makeRepo({ build: BUILD, use: USE });
    const r = stamp(repo, ['run', '--no-enforce', 'use', 'build']);
    assert.equal(r.status, 0, r.out);
    assert.ok(r.out.indexOf('RUN      build') < r.out.indexOf('RUN      use'), r.out);
    assert.doesNotMatch(r.out, /note:/);
    assert.equal(runs(repo), 1);
  });

  test('a task named twice runs once', () => {
    const repo = makeRepo({ use: USE }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--no-enforce', '--force', 'use', 'use']);
    assert.equal(r.status, 0, r.out);
    assert.equal(runs(repo), 1);
  });

  test('a task named twice is checked once', () => {
    const repo = makeRepo({ use: USE }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['check', 'use', 'use']);
    assert.equal(r.out.match(/\buse\b/g).length, 1, r.out);
  });
});

describe('stamp.mjs: two tasks whose outputs match one file', () => {
  const OVERLAP = {
    a: { run: 'mkdir -p out; echo a > out/a.txt', inputs: ['in.txt'], outputs: ['out/**'] },
    b: { run: 'mkdir -p out; echo b > out/b.txt', inputs: ['in.txt'], outputs: ['out/**'] },
  };

  test('run exits 2 once the first has made the file, and names both tasks and the file', () => {
    const repo = makeRepo(OVERLAP, { 'in.txt': 'x\n' });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /\ba\b.*\bb\b.*out\/a\.txt/);
    assert.ok(!existsSync(join(repo, 'out/b.txt')), 'b did not run');
  });

  test('run exits 2 before any task runs where the file is in the tree', () => {
    const repo = makeRepo(OVERLAP, { 'in.txt': 'x\n', 'out/b.txt': 'b\n' });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /\ba\b.*\bb\b.*out\/b\.txt/);
    assert.ok(!existsSync(join(repo, 'out/a.txt')), 'a did not run');
  });

  test('check exits 2 and names both tasks and the file', () => {
    const repo = makeRepo(OVERLAP, { 'in.txt': 'x\n', 'out/b.txt': 'b\n' });
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /\ba\b.*\bb\b.*out\/b\.txt/);
  });
});

// What a stamp hashes besides a file's bytes: its executable bit, all a tool says and how it
// exits, a file whose name holds a newline or is not UTF-8, and a submodule's commit.
describe('stamp.mjs: what a file, a tool and a submodule are hashed by', async () => {
  const { skip: noEnforce } = await enforceNeeds();
  // Some file systems, such as APFS, refuse a name that is not UTF-8.
  const noOddName = (() => {
    const dir = tempDir('stamped-name-');
    try {
      writeFileSync(Buffer.concat([Buffer.from(`${dir}/b`), Buffer.from([0xff])]), '');
      return false;
    } catch {
      return 'this file system refuses a name that is not UTF-8';
    }
  })();
  // A stamped repo whose stamp is committed, so check reads it as it stands.
  const stamped = (repo) => {
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamp');
    assert.equal(stamp(repo, ['check']).status, 0);
  };
  const stale = (repo, drift) => {
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /STALE\s+t/);
    if (drift) assert.match(r.out, drift);
    return r;
  };

  test('an input that loses its executable bit makes the stamp stale', () => {
    const repo = makeRepo({ t: { run: './t.sh', inputs: ['t.sh'] } }, { 't.sh': '#!/bin/sh\ntrue\n' });
    chmodSync(join(repo, 't.sh'), 0o755);
    stamped(repo);
    chmodSync(join(repo, 't.sh'), 0o644);
    stale(repo, /changed\s+t\.sh/);
  });

  test('an output that gains its executable bit is altered', () => {
    const repo = makeRepo({ t: BUILD });
    stamped(repo);
    chmodSync(join(repo, 'out/a.txt'), 0o755);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /ALTERED\s+t/);
  });

  test("a change to what a tool prints on stderr makes the stamp stale", () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['sh -c "cat ver >&2"'] } }, { ver: '1.0\n' });
    stamped(repo);
    write(repo, 'ver', '2.0\n');
    stale(repo, /tool\s+sh -c "cat ver >&2"/);
  });

  test('a task whose tool fails gets no stamp, and run names the task and the tool', () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['echo broken >&2; exit 3'] } });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1, r.out);
    assert.ok(!hasStamp(repo, 't'), r.out);
    assert.match(r.out, /^TOOL\s+t: the tool "echo broken >&2; exit 3" failed \(exit 3\): broken\./m);
  });

  test('a tool that cannot be found gets no stamp, and check reads a stamp whose tool now fails as stale, naming it', () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['sh -c "test -e ok && echo v1"'] } }, { ok: '' });
    stamped(repo);
    rmSync(join(repo, 'ok'));
    stale(repo, /tool\s+sh -c "test -e ok && echo v1": v1 -> failed \(exit 1\)/);
    config(repo, { t: { ...PASS, tools: ['no-such-tool-anywhere --version'] } });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^TOOL\s+t: the tool "no-such-tool-anywhere --version" failed \(exit 127\): .*not found/m);
  });

  test('a change to a file whose name holds a newline makes the stamp stale', () => {
    const repo = makeRepo({ t: PASS }, { 'src/new\nline': 'x\n' });
    stamped(repo);
    assert.ok(Object.hasOwn(stampOf(repo, 't').files, 'src/new\nline'));
    write(repo, 'src/new\nline', 'y\n');
    stale(repo);
  });

  test('a change to a file whose name is not UTF-8 makes the stamp stale', { skip: noOddName }, () => {
    const repo = makeRepo({ t: PASS });
    const name = Buffer.concat([Buffer.from(`${repo}/src/b`), Buffer.from([0xff])]);
    writeFileSync(name, 'x\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'odd name');
    stamped(repo);
    assert.ok(Object.hasOwn(stampOf(repo, 't').files, 'src/b�'));
    writeFileSync(name, 'y\n');
    stale(repo);
  });

  test('a file whose name is not UTF-8 that the task reads is declared by the glob that names it', { skip: noEnforce || noOddName }, () => {
    const repo = makeRepo({ t: { run: `cat src/b$(printf '\\377')`, inputs: ['src/**'] } });
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/src/b`), Buffer.from([0xff])]), 'x\n');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(refusedReads(r.out), []);
    assert.match(r.out, /STAMPED\s+t\s+\(3 files/);
  });

  test('a repo whose own path is not UTF-8 exits 2 and says so', { skip: noOddName }, () => {
    const dir = tempDir('stamped-path-');
    const r = spawnSync('sh', ['-c', 'mkdir "$(printf "r\\377")" && cd "$(printf "r\\377")" && git init -q && "$0" "$1" check', process.execPath, SCRIPT], { cwd: dir, encoding: 'utf-8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
    assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /^stamp: the repo's path .* is not UTF-8/m);
  });

  test('two names that are not UTF-8 and read as the same text are both hashed', { skip: noOddName }, () => {
    const repo = makeRepo({ t: PASS });
    const names = [0xfe, 0xff].map((byte) => Buffer.concat([Buffer.from(`${repo}/src/b`), Buffer.from([byte])]));
    for (const name of names) writeFileSync(name, 'x\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'odd names');
    stamped(repo);
    for (const name of names) {
      writeFileSync(name, 'y\n');
      stale(repo);
      writeFileSync(name, 'x\n');
      assert.equal(stamp(repo, ['check']).status, 0);
    }
  });

  test('with core.fileMode false, the executable bit is the one git records, not the one on disk', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['t.sh'] } }, { 't.sh': '#!/bin/sh\n' });
    git(repo, 'update-index', '--chmod=+x', 't.sh');
    git(repo, 'commit', '-q', '-m', 'executable');
    git(repo, 'config', 'core.fileMode', 'false');
    stamped(repo);
    chmodSync(join(repo, 't.sh'), 0o755);
    assert.equal(stamp(repo, ['check']).status, 0);
    git(repo, 'update-index', '--chmod=-x', 't.sh');
    stale(repo, /changed\s+t\.sh/);
  });

  // A repo with a submodule at lib that holds l.txt, and the commit lib moves to next.
  const withSubmodule = (task) => {
    const sub = tempDir('stamped-sub-');
    initRepo(sub);
    write(sub, 'l.txt', 'one\n');
    git(sub, 'add', '-A');
    git(sub, 'commit', '-q', '-m', 'one');
    const repo = makeRepo({ t: task });
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib');
    git(repo, 'commit', '-q', '-m', 'lib');
    return repo;
  };
  const SUB = { run: 'cat lib/l.txt', inputs: ['lib'], covered: ['lib/**'] };

  test('a submodule moved to a new commit makes the stamp stale', () => {
    const repo = withSubmodule(SUB);
    stamped(repo);
    assert.ok(Object.hasOwn(stampOf(repo, 't').files, 'lib'));
    const lib = join(repo, 'lib');
    git(lib, 'config', 'user.name', 'someone');
    git(lib, 'config', 'user.email', 'someone@example.com');
    write(lib, 'l.txt', 'two\n');
    stale(repo, /changed\s+lib/);
    git(lib, 'commit', '-q', '-am', 'two');
    git(repo, 'add', 'lib');
    git(repo, 'commit', '-q', '-m', 'lib at two');
    stale(repo, /changed\s+lib/);
  });

  test('a file edited again in a submodule makes the stamp stale', () => {
    const repo = withSubmodule(SUB);
    write(join(repo, 'lib'), 'l.txt', 'edited\n');
    stamped(repo);
    write(join(repo, 'lib'), 'l.txt', 'edited again\n');
    stale(repo, /changed\s+lib/);
  });

  test('a submodule not checked out is hashed by the commit git records', () => {
    const repo = withSubmodule(SUB);
    const copy = tempDir('stamped-clone-');
    git(copy, 'clone', '-q', repo, 'c');
    const c = join(copy, 'c');
    config(c, { t: { run: 'true', inputs: ['lib'] } });
    const r = stamp(c, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.ok(Object.hasOwn(stampOf(c, 't').files, 'lib'), r.out);
    assert.equal(stamp(c, ['check']).status, 0);
  });

  test('a stamp written with the submodule checked out is fresh where it is not', () => {
    const repo = withSubmodule({ run: 'true', inputs: ['lib'] });
    stamped(repo);
    const copy = tempDir('stamped-clone-');
    git(copy, 'clone', '-q', repo, 'c');
    const r = stamp(join(copy, 'c'), ['check']);
    assert.equal(r.status, 0, r.out);
  });

  test('a submodule named in "inputs" with its files in "covered" stamps an enforced run', { skip: noEnforce }, () => {
    const repo = withSubmodule(SUB);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(refusedReads(r.out), []);
  });
});

describe('stamp.mjs: a failure that is reported, not hidden', () => {
  test('a stamp that is not a JSON object is UNREADABLE: check, list and audit say so, and run writes a new one', () => {
    const repo = makeRepo({ t: PASS });
    write(repo, '.stamps/t.json', '[]\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /UNREADABLE\s+t\b.*\.stamps\/t\.json/);
    assert.match(stamp(repo, ['list']).out, /unreadable\s+t\b/);
    const a = stamp(repo, ['audit']);
    assert.equal(a.status, 1, a.out);
    assert.match(a.out, /UNREADABLE\s+t\b/);
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /STAMPED\s+t\b/);
    assert.equal(stampOf(repo, 't').task, 't');
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a git failure other than "no commit yet" ends check with exit 2 and git\'s message', () => {
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const bin = tempDir('stamped-bin-');
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nif [ "$1" = diff ]; then echo "fatal: the index is broken" >&2; exit 128; fi\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    const repo = makeRepo({ t: { ...BUILD, local: 'defer' } });
    const r = stamp(repo, ['check'], { PATH: `${bin}:${process.env.PATH ?? ''}` });
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /the index is broken/);
  });

  test('a repo with no commit yet is no git failure: check leaves a deferred task with no outputs built', () => {
    const repo = tempDir('stamped-');
    initRepo(repo);
    write(repo, 'src/a.txt', 'a\n');
    config(repo, { t: { ...BUILD, local: 'defer' } });
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /DEFERRED\s+t\b/);
  });

  test('an UNREADABLE line from check is one line, and says to fix or delete the file or name the task', () => {
    const repo = makeRepo({ t: PASS });
    write(repo, '.stamps/t.json', '<<<<<<< HEAD\n{}\n');
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNREADABLE\s+t\b.*\.stamps\/t\.json.*fix or delete it, or run "stamp run t"/);
  });

  test('a stamp that is a folder gets only "fix or delete it", and fails run for a deferred task too', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'], local: 'defer' } });
    write(repo, '.stamps/t.json/x', 'x\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /UNREADABLE\s+t\b.*fix or delete it\)/);
    assert.doesNotMatch(c.out, /stamp run t/);
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNREADABLE\s+t\b.*Not run/);
    assert.doesNotMatch(r.out, /DEFERRED/);
  });

  test('a deferred task whose stamp is a folder fails run, and blocks no task that reads the outputs git holds', () => {
    const a = { run: 'mkdir -p gen && cp src/a.txt gen/a.txt', inputs: ['src/**'], outputs: ['gen/**'], local: 'defer' };
    const repo = makeRepo({ a, b: { run: 'cat gen/a.txt', inputs: ['gen/**'] } }, { 'gen/a.txt': 'a\n' });
    write(repo, '.stamps/a.json/x', 'x\n');
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNREADABLE\s+a\b/);
    assert.doesNotMatch(r.out, /BLOCKED/);
    assert.match(r.out, /STAMPED\s+b\b/);
  });

  test("an UNREADABLE line keeps the stamp's path as the error gives it", () => {
    const repo = join(tempDir('stamped-'), 'my  repo');
    mkdirSync(repo);
    initRepo(repo);
    write(repo, 'src/a.txt', 'a\n');
    config(repo, { t: PASS });
    mkdirSync(join(repo, '.stamps'));
    symlinkSync('t.json', join(repo, '.stamps', 't.json'));
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNREADABLE\s+t\b.*my  repo/);
  });

  test('a stamp that is a folder is UNREADABLE with the reason, and run does not run the task over it', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    write(repo, '.stamps/t.json/x', 'x\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /UNREADABLE\s+t\b.*directory/);
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNREADABLE\s+t\b.*Not run/);
    assert.doesNotMatch(r.out, /\n\s+at /, 'no stack trace');
    assert.ok(!existsSync(join(repo, 'log.txt')), 'the task did not run');
  });

  test('a "result" that is there and cannot be read gets a note', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**'], result: 'result.json' } });
    mkdirSync(join(repo, 'result.json'));
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /note: .*\bt\b.*result\.json.*cannot be read/);
  });

  test('a "result" under a path that is a file gets a note, not a crash', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**'], result: 'out/result.json' }, }, { out: 'a file\n' });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /note: .*\bt\b.*out\/result\.json/);
  });

  test('a task that passes without writing the "result" it names gets a note, and its stamp', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**'], result: 'result.json' } });
    const r = stamp(repo, ['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /note: .*\bt\b.*result\.json/);
    assert.equal(stampOf(repo, 't').result, null);
  });
});

describe('stamp.mjs: one command reads the tree once until a task runs', () => {
  // Each tool and each git call writes a line to a file outside the repo, so counting the lines
  // counts the calls. git is found through a wrapper first in PATH.
  const wrapGit = () => {
    const dir = tempDir('stamp-count-');
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    write(dir, 'bin/git', `#!/bin/sh\nprintf '%s\\n' "$*" >> '${dir}/git.log'\nexec '${real}' "$@"\n`);
    chmodSync(join(dir, 'bin/git'), 0o755);
    return dir;
  };
  const counted = () => {
    const dir = wrapGit();
    const repo = makeRepo({
      a: { run: 'cat in.txt', inputs: ['in.txt'], tools: [`echo x >> '${dir}/a.log'`] },
      b: { run: 'cat in.txt', inputs: ['in.txt'], tools: [`echo y >> '${dir}/b.log'`] },
    }, { 'in.txt': 'in\n' });
    const lines = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf-8').split('\n').filter(Boolean) : []);
    const run = (args) => {
      for (const name of ['a.log', 'b.log', 'git.log']) rmSync(join(dir, name), { force: true });
      const r = stamp(repo, args, { PATH: `${dir}/bin:${process.env.PATH ?? ''}` });
      return { ...r, a: lines('a.log').length, b: lines('b.log').length, listings: lines('git.log').filter((l) => l.startsWith('ls-files -co')).length };
    };
    return run;
  };

  test("run runs a task's tools before and after its run, and once more only where a later task ran", () => {
    const run = counted();
    const r = run(['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    // a: before its run, after it, and after b ran, to see b left its stamp fresh.
    assert.equal(r.a, 3, r.out);
    assert.equal(r.b, 2, r.out);
  });

  test("run of one task runs its tools twice, once before the run and once after it", () => {
    const r = counted()(['run', '--no-enforce', 'a']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.a, 2, r.out);
    assert.equal(r.b, 0, r.out);
  });

  test("check runs each task's tools once", () => {
    const run = counted();
    assert.equal(run(['run', '--no-enforce']).status, 0);
    const r = run(['check']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.a, 1, r.out);
    assert.equal(r.b, 1, r.out);
  });

  test('git lists the tree once per command, and once more after each task that runs', () => {
    const run = counted();
    const r = run(['run', '--no-enforce']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.listings, 3, r.out);
    assert.equal(run(['check']).listings, 1);
    assert.equal(run(['list']).listings, 1);
  });

  test('git asks which files changed once in a run that runs no task', () => {
    const dir = wrapGit();
    const DEFER = { run: 'true', inputs: ['src/**'], local: 'defer' };
    const repo = makeRepo({ a: { ...DEFER, outputs: ['oa/**'] }, b: { ...DEFER, outputs: ['ob/**'] } });
    const r = stamp(repo, ['run', '--no-enforce'], { PATH: `${dir}/bin:${process.env.PATH ?? ''}` });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /DEFERRED\s+a\b[\s\S]*DEFERRED\s+b\b/);
    const diffs = readFileSync(join(dir, 'git.log'), 'utf-8').split('\n').filter((l) => l.startsWith('diff --name-only'));
    assert.equal(diffs.length, 1, r.out);
  });
});
