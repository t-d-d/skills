import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT, lib, tempDir, git, initRepo, write, config, makeRepo, stamp, stampOf, hasStamp, PASS, makeLinkedRepo, LINKED, BUILD, enforceNeeds, refusedReads, runUnenforced, runToStamps, committedOf } from './stamp.helpers.mjs';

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
    assert.equal(runUnenforced(repo).status, 0);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /fresh \(here\) t\b/);
  });

  test('a stale report names the changed, added and removed files', () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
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
    runUnenforced(repo, ['t']);
    assert.equal(stamp(repo, ['check']).status, 1);
    runUnenforced(repo, ['u']);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a file a "!" pattern excludes can change and the stamp stays fresh', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**', '!src/b.txt'] } });
    runUnenforced(repo);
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
    scratch: { scratch: ['tmp/**'] },
    outputs: { outputs: ['out/**'] },
  };
  for (const [field, change] of Object.entries(changes)) {
    test(`a change to "${field}" makes that task stale and leaves the other fresh`, () => {
      const repo = makeRepo({ t: PASS, other });
      runUnenforced(repo);
      config(repo, { t: { ...PASS, ...change }, other });
      const r = stamp(repo, ['check']);
      assert.match(r.out, /STALE\s+t/);
      assert.match(r.out, /fresh \(here\) other\b/);
    });
  }

  test('an env value changes the hash, and the stamp does not hold the value', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    runUnenforced(repo, [], { MODEL: 'secret-model-one' });
    assert.equal(stamp(repo, ['check'], { MODEL: 'secret-model-one' }).status, 0);
    assert.equal(stamp(repo, ['check'], { MODEL: 'secret-model-two' }).status, 1);
    assert.ok(!JSON.stringify(stampOf(repo, 't')).includes('secret-model-one'));
  });

  test('an env variable that is unset and one set to "" hash apart, either way round', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    const unset = runUnenforced(repo);
    assert.equal(unset.status, 0, unset.out);
    assert.equal(stamp(repo, ['check']).status, 0);
    assert.match(stamp(repo, ['check'], { MODEL: '' }).out, /STALE\s+t/);

    const empty = runUnenforced(repo, [], { MODEL: '' });
    assert.equal(empty.status, 0, empty.out);
    assert.equal(stamp(repo, ['check'], { MODEL: '' }).status, 0);
    assert.match(stamp(repo, ['check']).out, /STALE\s+t/);
  });

  test("a tool's output is recorded, and a change to it is named as drift", () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['cat tool-version'] } }, { 'tool-version': '1.0\n' });
    runUnenforced(repo);
    assert.equal(stampOf(repo, 't').tools['cat tool-version'], '1.0');
    write(repo, 'tool-version', '2.0\n');
    assert.match(stamp(repo, ['check']).out, /tool\s+cat tool-version: 1\.0 -> 2\.0/);
  });

  test('a changed "run" is named in the drift with its old and new value', () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
    config(repo, { t: { ...PASS, run: 'cat src/a.txt src/b.txt' } });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /run {6}cat src\/a\.txt -> cat src\/a\.txt src\/b\.txt/);
    assert.doesNotMatch(r.out, /undefined/);
  });

  test('a changed glob list is named in the drift with its old and new value', () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
    config(repo, { t: { ...PASS, covered: ['vendor/**'] } });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /covered\s+\[\] -> \["vendor\/\*\*"\]/);
    assert.doesNotMatch(r.out, /undefined/);
  });

  test('a tool added to "tools" reads as added, with its output', () => {
    const repo = makeRepo({ t: PASS }, { 'tool-version': '1.0\n' });
    runUnenforced(repo);
    config(repo, { t: { ...PASS, tools: ['cat tool-version'] } });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /tool {5}added cat tool-version: 1\.0/);
    assert.doesNotMatch(r.out, /undefined/);
    assert.doesNotMatch(r.out, /tools\s+\[/, 'the tool line says it, and the list need not again');
  });

  test('a value over several lines stays on its drift line', () => {
    const repo = makeRepo({ t: PASS }, { 'tool-version': '1.0\n2.0\n' });
    runUnenforced(repo);
    config(repo, { t: { ...PASS, run: 'cat src/a.txt\ntrue', tools: ['cat tool-version'] } });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /run {6}cat src\/a\.txt -> "cat src\/a\.txt\\ntrue"/);
    assert.match(r.out, /tool {5}added cat tool-version: "1\.0\\n2\.0"/);
    assert.doesNotMatch(r.out, /^2\.0/m);
  });

  test('a tool removed from "tools" reads as removed', () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['cat tool-version'] } }, { 'tool-version': '1.0\n' });
    runUnenforced(repo);
    config(repo, { t: PASS });
    const r = stamp(repo, ['check']);
    assert.match(r.out, /tool {5}removed cat tool-version/);
    assert.doesNotMatch(r.out, /undefined/);
  });

  test('a changed env value names the variable and not its value', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    runUnenforced(repo, [], { MODEL: 'secret-model-one' });
    const r = stamp(repo, ['check'], { MODEL: 'secret-model-two' });
    assert.match(r.out, /env {6}a value changed: MODEL/);
    assert.doesNotMatch(r.out, /secret-model/);
    assert.doesNotMatch(r.out, /task definition or an env value/);
  });

  test('a stamp from before the definition was kept still reads fresh, and keeps the old line when stale', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    runUnenforced(repo, [], { MODEL: 'one' });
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
    runUnenforced(repo);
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
    assert.equal(runUnenforced(repo).status, 0);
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
    assert.equal(runUnenforced(repo).status, 0);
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
    const r = runUnenforced(repo);
    assert.equal(r.status, 1);
    assert.match(r.out, /FAILED\s+t\s+\(exit 3\)/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a task that writes to one of its own inputs gets no stamp, and the output names the file', () => {
    const repo = makeRepo({ t: { run: 'echo more >> src/a.txt', inputs: ['src/**'] } });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1);
    assert.match(r.out, /UNSTABLE\s+t/);
    assert.match(r.out, /changed\s+src\/a\.txt/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a fresh task is skipped, not rerun', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    runUnenforced(repo);
    runUnenforced(repo);
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\n');
  });

  test("a results file's hash is in the stamp, and its contents are not", () => {
    const repo = makeRepo({ t: { run: `echo '{"score": 0.9}' > result.json`, inputs: ['src/**'], results: ['result.json'] } });
    runUnenforced(repo);
    const s = stampOf(repo, 't');
    assert.deepEqual(Object.keys(s.results), ['result.json']);
    assert.match(s.resultHash, /^[0-9a-f]{64}$/);
    assert.ok(!Object.hasOwn(s, 'result'));
  });
});

describe('stamp.mjs: outputs a task writes and the repo commits', () => {
  test('a stamp records each output, and check is fresh while they match', () => {
    const repo = makeRepo({ t: BUILD });
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    const s = stampOf(repo, 't');
    assert.deepEqual(Object.keys(s.outputs), ['out/a.txt']);
    assert.match(s.outputHash, /^[0-9a-f]{64}$/);
    assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\n');
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a task with no outputs keeps a stamp that names none', () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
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
      runUnenforced(repo);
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
    runUnenforced(repo);
    write(repo, 'out/a.txt', 'edited by hand\n');
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /RUN\s+t/);
    assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\n');
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test("a file under a task's outputs is not one of its inputs, whatever its inputs match", () => {
    const repo = makeRepo({ t: { ...BUILD, inputs: ['src/**', 'out/**'] } }, { 'out/a.txt': 'old\n' });
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').files), ['src/a.txt', 'src/b.txt']);
  });

  test('a task that declares outputs and writes none git sees gets no stamp', () => {
    const repo = makeRepo({ t: BUILD }, { '.gitignore': 'out/\n' });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /NO OUTPUT\s+t/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('`outputs` prints each output path of the tasks named, and a tracked one the run removed', () => {
    const other = { run: 'cp src/b.txt gen.txt', inputs: ['src/b.txt'], outputs: ['gen.txt'] };
    const repo = makeRepo({ t: { ...BUILD, run: `rm -f out/old.txt && ${BUILD.run}` }, other, plain: PASS }, { 'out/old.txt': 'left over\n' });
    runToStamps(repo);
    const all = stamp(repo, ['outputs']);
    assert.equal(all.status, 0, all.out);
    assert.equal(all.out, 'gen.txt\nout/a.txt\nout/old.txt\n');
    assert.equal(stamp(repo, ['outputs', 't']).out, 'out/a.txt\nout/old.txt\n');
    assert.equal(stamp(repo, ['outputs', '--nul']).out, 'gen.txt\0out/a.txt\0out/old.txt\0');
    assert.equal(stamp(repo, ['outputs', 'plain']).out, '');
  });

  test('an outputs glob that starts with ./ matches as it would without it', () => {
    const repo = makeRepo({ t: { ...BUILD, outputs: ['./out/**'] } });
    const r = runToStamps(repo);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(committedOf(repo, 't').outputs), ['out/a.txt']);
    assert.equal(stamp(repo, ['outputs']).out, 'out/a.txt\n');
  });

  test('`outputs` prints nothing for a task whose stamp is not fresh, so a failed build is not committed', () => {
    const repo = makeRepo({ t: { ...BUILD, run: `${BUILD.run} && test ! -e broken` } });
    runToStamps(repo);
    assert.equal(stamp(repo, ['outputs']).out, 'out/a.txt\n');
    write(repo, 'src/a.txt', 'changed\n');
    write(repo, 'broken', '');
    assert.equal(runUnenforced(repo).status, 1);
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
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.equal(runs(repo), 1);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('listed before it, with its inputs in the tree, run exits 2 before any task runs', () => {
    const repo = makeRepo({ use: USE, build: BUILD }, { 'out/a.txt': 'old\n' });
    const r = runUnenforced(repo);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /list build before use\b/);
    assert.match(r.out, /out\/a\.txt/);
    assert.ok(!existsSync(join(repo, 'log.txt')), 'no task ran');
    assert.ok(!hasStamp(repo, 'build') && !hasStamp(repo, 'use'));
  });

  test('listed before it, with its inputs made only by the run, run exits 2 once the writer has made them', () => {
    const repo = makeRepo({ use: USE, build: BUILD });
    const r = runUnenforced(repo);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /list build before use\b/);
    assert.match(r.out, /out\/a\.txt/);
    assert.doesNotMatch(r.out, /ran before a task/);
    assert.equal(runs(repo), 1);
  });

  test('a task whose tools give new output on each call runs once', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'], tools: ['date +%s%N'] }, other: PASS });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.equal(runs(repo), 1);
    assert.doesNotMatch(r.out, /another task changes its inputs/);
  });

  test('--force reruns each task once', () => {
    const repo = makeRepo({ build: BUILD, use: USE }, { 'out/a.txt': 'old\n' });
    runUnenforced(repo);
    const r = runUnenforced(repo, ['--force']);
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
    const r = runUnenforced(repo);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /list b before a\b.*q\/b\.txt/);
    assert.equal(readFileSync(join(repo, 'p/a.txt'), 'utf-8'), '', 'a did not run');
  });

  test('a task listed after that changes its inputs outside its "outputs" leaves it STALE, and run exits 1', () => {
    const repo = makeRepo({
      t: { run: 'cat mid/x.txt; true', inputs: ['mid/**', 'src/**'] },
      w: { run: 'mkdir -p mid && cp src/a.txt mid/x.txt', inputs: ['src/**'], scratch: ['mid/**'] },
    });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^STALE\s+t: a task listed after it changed its inputs/m);
    assert.match(r.out, /added\s+mid\/x\.txt/);
  });

  test('tasks named on the command line run in the order the config lists them, with no note', () => {
    const repo = makeRepo({ build: BUILD, use: USE });
    const r = runUnenforced(repo, ['use', 'build']);
    assert.equal(r.status, 0, r.out);
    assert.ok(r.out.indexOf('RUN      build') < r.out.indexOf('RUN      use'), r.out);
    assert.doesNotMatch(r.out, /note: (?!enforcing a task's globs)/);
    assert.equal(runs(repo), 1);
  });

  test('a task named twice runs once', () => {
    const repo = makeRepo({ use: USE }, { 'out/a.txt': 'old\n' });
    const r = runUnenforced(repo, ['--force', 'use', 'use']);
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
    const r = runUnenforced(repo);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /\ba\b.*\bb\b.*out\/a\.txt/);
    assert.ok(!existsSync(join(repo, 'out/b.txt')), 'b did not run');
  });

  test('run exits 2 before any task runs where the file is in the tree', () => {
    const repo = makeRepo(OVERLAP, { 'in.txt': 'x\n', 'out/b.txt': 'b\n' });
    const r = runUnenforced(repo);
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
    const r = runToStamps(repo);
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
    const r = runUnenforced(repo);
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
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^TOOL\s+t: the tool "no-such-tool-anywhere --version" failed \(exit 127\): .*not found/m);
  });

  test('a change to a file whose name holds a newline makes the stamp stale', () => {
    const repo = makeRepo({ t: PASS }, { 'src/new\nline': 'x\n' });
    stamped(repo);
    assert.ok(Object.hasOwn(committedOf(repo, 't').files, 'src/new\nline'));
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
    assert.ok(Object.hasOwn(committedOf(repo, 't').files, 'src/b�'));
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
    assert.ok(Object.hasOwn(committedOf(repo, 't').files, 'lib'));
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

  test('an untracked file in a submodule inside a submodule makes the stamp stale', () => {
    const repo = withNested();
    stamped(repo);
    write(join(repo, 'lib/nest'), 'untracked.txt', 'u\n');
    stale(repo, /changed\s+lib/);
  });

  test('a file renamed and staged in a submodule, then edited, makes the stamp stale', () => {
    const repo = withSubmodule({ run: 'true', inputs: ['lib'] });
    git(join(repo, 'lib'), 'mv', 'l.txt', 'm.txt');
    stamped(repo);
    write(join(repo, 'lib'), 'm.txt', 'edited\n');
    stale(repo, /changed\s+lib/);
  });

  test('a submodule not checked out is hashed by the commit git records', () => {
    const repo = withSubmodule(SUB);
    const copy = tempDir('stamped-clone-');
    git(copy, 'clone', '-q', repo, 'c');
    const c = join(copy, 'c');
    config(c, { t: { run: 'true', inputs: ['lib'] } });
    const r = runUnenforced(c);
    assert.equal(r.status, 0, r.out);
    assert.ok(Object.hasOwn(stampOf(c, 't').files, 'lib'), r.out);
    assert.equal(stamp(c, ['check']).status, 0);
  });

  // withSubmodule's lib, with a clean submodule of its own at lib/nest, and its index.
  const withNested = () => {
    const nest = tempDir('stamped-nest-');
    initRepo(nest);
    write(nest, 'n.txt', 'n\n');
    git(nest, 'add', '-A');
    git(nest, 'commit', '-q', '-m', 'nest');
    const repo = withSubmodule({ run: 'true', inputs: ['lib'] });
    const lib = join(repo, 'lib');
    git(lib, 'config', 'user.name', 'someone');
    git(lib, 'config', 'user.email', 'someone@example.com');
    git(lib, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', nest, 'nest');
    git(lib, 'commit', '-q', '-m', 'nest');
    git(repo, 'add', 'lib');
    git(repo, 'commit', '-q', '-m', 'lib with nest');
    return repo;
  };

  test('a submodule inside the submodule moved to a new commit, and staged, makes the stamp stale', () => {
    const repo = withNested();
    stamped(repo);
    const nest = join(repo, 'lib/nest');
    git(nest, 'config', 'user.name', 'someone');
    git(nest, 'config', 'user.email', 'someone@example.com');
    git(nest, 'commit', '-q', '--allow-empty', '-m', 'next');
    git(join(repo, 'lib'), 'add', 'nest');
    stale(repo, /changed\s+lib/);
  });

  test('a stamp written with a clean submodule inside the submodule checked out is fresh where neither is', () => {
    const repo = withNested();
    stamped(repo);
    const copy = tempDir('stamped-clone-');
    git(copy, 'clone', '-q', repo, 'c');
    const r = stamp(join(copy, 'c'), ['check']);
    assert.equal(r.status, 0, r.out);
  });

  test('a submodule inside the submodule whose name is not UTF-8 is hashed by the commit recorded for it', { skip: noOddName }, () => {
    const repo = withNested();
    const lib = join(repo, 'lib');
    const object = git(lib, 'rev-parse', 'HEAD:nest');
    // Node passes arguments as UTF-8, so the name's bytes go to git through its input.
    const r = spawnSync('git', ['update-index', '--index-info'], { cwd: lib, input: Buffer.concat([Buffer.from(`160000 ${object}\t`), Buffer.from([0x6e, 0xe9]), Buffer.from('\n')]) });
    assert.equal(r.status, 0, r.stderr?.toString());
    git(lib, 'commit', '-q', '-m', 'odd');
    git(repo, 'add', 'lib');
    git(repo, 'commit', '-q', '-m', 'lib with an odd name');
    stamped(repo);
  });

  test('a stamp written with the submodule checked out is fresh where it is not', () => {
    const repo = withSubmodule({ run: 'true', inputs: ['lib'] });
    stamped(repo);
    const copy = tempDir('stamped-clone-');
    git(copy, 'clone', '-q', repo, 'c');
    const r = stamp(join(copy, 'c'), ['check']);
    assert.equal(r.status, 0, r.out);
  });

  test('a folder in a submodule that has become a file makes the stamp stale', () => {
    const repo = withSubmodule(SUB);
    const lib = join(repo, 'lib');
    git(lib, 'config', 'user.name', 'someone');
    git(lib, 'config', 'user.email', 'someone@example.com');
    write(lib, 'd/x.txt', 'x\n');
    git(lib, 'add', '-A');
    git(lib, 'commit', '-q', '-m', 'd');
    git(repo, 'add', 'lib');
    git(repo, 'commit', '-q', '-m', 'lib with d');
    stamped(repo);
    rmSync(join(lib, 'd'), { recursive: true });
    write(lib, 'd', 'now a file\n');
    stale(repo, /changed\s+lib/);
  });

  test('an input that cannot be read ends check with a line that names it', {
    skip: process.getuid?.() === 0 && 'root reads a file whatever its mode',
  }, () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['a.txt'] } }, { 'a.txt': 'a\n' });
    stamped(repo);
    chmodSync(join(repo, 'a.txt'), 0o000);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /^stamp: .*\ba\.txt\b.*EACCES/m);
    assert.doesNotMatch(r.out, /\n\s+at /);
  });

  for (const key of ['inputs', 'outputs', 'results']) {
    test(`a file "${key}" matches in a folder that cannot be searched ends each command with a line that names it`, {
      skip: process.getuid?.() === 0 && 'root searches every folder',
    }, () => {
      const repo = makeRepo({ t: { run: 'touch ran', inputs: ['a.txt'], [key]: ['shut/**'] } }, { 'a.txt': 'a\n', 'shut/f.txt': 'f\n' });
      chmodSync(join(repo, 'shut'), 0o600);
      try {
        for (const r of [stamp(repo, ['check']), stamp(repo, ['list']), runUnenforced(repo)]) {
          assert.equal(r.status, 2, r.out);
          assert.match(r.out, /^stamp: could not look at shut\/f\.txt: EACCES/m);
          assert.doesNotMatch(r.out, /\n\s+at /);
        }
        assert.equal(existsSync(join(repo, 'ran')), false, 'the task ran');
        assert.equal(hasStamp(repo, 't'), false);
      } finally {
        chmodSync(join(repo, 'shut'), 0o755);
      }
    });
  }

  test('a changed file in a submodule that cannot be read ends check with a line that names it', {
    skip: process.getuid?.() === 0 && 'root reads a file whatever its mode',
  }, () => {
    const repo = withSubmodule(SUB);
    stamped(repo);
    write(join(repo, 'lib'), 'l.txt', 'edited\n');
    chmodSync(join(repo, 'lib/l.txt'), 0o000);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /^stamp: .*lib\/l\.txt\b.*EACCES/m);
    assert.doesNotMatch(r.out, /\n\s+at /);
  });

  test('a submodule named in "inputs" with its files in "covered" stamps an enforced run', { skip: noEnforce }, () => {
    const repo = withSubmodule(SUB);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(refusedReads(r.out), []);
  });
});

describe('stamp.mjs: a failure that is reported, not hidden', async () => {
  const { skip } = await enforceNeeds();
  test('a tracked folder that has become a file does not stop an enforced run', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat a.txt >/dev/null', inputs: ['a.txt'] } }, { 'a.txt': 'a\n', 'docs/pages/a.html': '<p>\n' });
    rmSync(join(repo, 'docs/pages'), { recursive: true });
    write(repo, 'docs/pages', 'f\n');
    const r = stamp(repo, ['run', 't', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /STAMPED\s+t/);
    assert.doesNotMatch(r.out, /ENOTDIR/);
  });
  test('a tracked folder that has become a link to itself does not stop an enforced run', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat a.txt >/dev/null', inputs: ['a.txt'] } }, { 'a.txt': 'a\n', 'docs/pages/a.html': '<p>\n' });
    rmSync(join(repo, 'docs/pages'), { recursive: true });
    symlinkSync('pages', join(repo, 'docs/pages'));
    const r = stamp(repo, ['run', 't', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /STAMPED\s+t/);
    assert.doesNotMatch(r.out, /ELOOP/);
  });
  test('a tracked folder that cannot be searched ends an enforced run with a line that names it', {
    skip: skip || (process.getuid?.() === 0 && 'root searches every folder'),
  }, () => {
    const repo = makeRepo({ t: { run: 'cat a.txt >/dev/null', inputs: ['a.txt'] } }, { 'a.txt': 'a\n', 'docs/pages/a.html': '<p>\n' });
    chmodSync(join(repo, 'docs/pages'), 0o000);
    try {
      const r = stamp(repo, ['run', 't', '--write']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.out, /docs\/pages/);
      assert.doesNotMatch(r.out, /\n\s+at /);
      assert.equal(hasStamp(repo, 't'), false);
    } finally {
      chmodSync(join(repo, 'docs/pages'), 0o755);
    }
  });
  test('a stamp that is not a JSON object is UNREADABLE: check, list and audit say so, and a plain run leaves it as it is', () => {
    const repo = makeRepo({ t: PASS });
    write(repo, '.stamps/t.json', '[]\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /UNREADABLE\s+t\b.*\.stamps\/t\.json/);
    assert.match(stamp(repo, ['list']).out, /unreadable\s+t\b/);
    const a = stamp(repo, ['audit']);
    assert.equal(a.status, 1, a.out);
    assert.match(a.out, /UNREADABLE\s+t\b/);
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /STAMPED\s+t\b/);
    assert.equal(stampOf(repo, 't').task, 't');
    assert.equal(readFileSync(join(repo, '.stamps/t.json'), 'utf-8'), '[]\n');
    assert.equal(stamp(repo, ['check']).status, 1);
  });

  test('in a repo with no commit yet, a plain run remembers a pass and check passes on it', () => {
    const repo = tempDir('stamped-');
    initRepo(repo);
    write(repo, 'src/a.txt', 'a\n');
    config(repo, { t: PASS });
    assert.equal(runUnenforced(repo).status, 0);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /fresh \(here\) t\b/);
  });

  test('an UNREADABLE line from check is one line, and says to fix or delete the file or name the task', () => {
    const repo = makeRepo({ t: PASS });
    write(repo, '.stamps/t.json', '<<<<<<< HEAD\n{}\n');
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNREADABLE\s+t\b.*\.stamps\/t\.json.*fix or delete it, or have "stamp run --write t" write a new one\)/);
  });

  test('a stamp that is a folder gets only "fix or delete it", and check fails on it after a plain run remembers a pass', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    write(repo, '.stamps/t.json/x', 'x\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /UNREADABLE\s+t\b.*fix or delete it\)/);
    assert.doesNotMatch(c.out, /stamp run --write/);
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /STAMPED\s+t\b/);
    const again = stamp(repo, ['check']);
    assert.equal(again.status, 1, again.out);
    assert.match(again.out, /UNREADABLE\s+t\b/);
  });

  test('a plain run whose local stamp cannot be written fails that task, with no stack trace, and runs the next', () => {
    const repo = makeRepo({ t: PASS, u: { run: 'cat src/b.txt', inputs: ['src/b.txt'] } });
    mkdirSync(join(repo, '.git', 'stamps', 't.json'), { recursive: true });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^UNWRITABLE t: the task passed, and its stamp could not be written: /m);
    assert.doesNotMatch(r.out, /\n\s+at /);
    assert.match(r.out, /STAMPED\s+u\b/);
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

  test('a stamp that is a folder is UNREADABLE with the reason, and run --write does not run the task over it', { skip }, () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    write(repo, '.stamps/t.json/x', 'x\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /UNREADABLE\s+t\b.*directory/);
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNREADABLE\s+t\b.*Not run/);
    assert.doesNotMatch(r.out, /\n\s+at /, 'no stack trace');
    assert.ok(!existsSync(join(repo, 'log.txt')), 'the task did not run');
  });

  test('a folder where "results" names a file ends NO RESULT, not a crash, and the folder stays', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**'], results: ['result.json'] } });
    mkdirSync(join(repo, 'result.json'));
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /NO RESULT t\b/);
    assert.doesNotMatch(r.out, /\n\s+at /);
    assert.ok(existsSync(join(repo, 'result.json')));
  });

  test('a "results" file under a path that is a file ends NO RESULT, not a crash', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**'], results: ['out/result.json'] }, }, { out: 'a file\n' });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /NO RESULT t\b/);
    assert.doesNotMatch(r.out, /\n\s+at /);
  });

  test('a task that passes without writing the "results" it names gets no stamp, and the empty file made for it is gone', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**'], results: ['result.json'] } });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /NO RESULT t\b/);
    assert.ok(!hasStamp(repo, 't'));
    assert.ok(!existsSync(join(repo, 'result.json')));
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
      const r = stamp(repo, args, { STAMP_LANDLOCK_MAX_ABI: '1', PATH: `${dir}/bin:${process.env.PATH ?? ''}` });
      return { ...r, a: lines('a.log').length, b: lines('b.log').length, listings: lines('git.log').filter((l) => l.startsWith('ls-files -co')).length };
    };
    return run;
  };

  test("run runs a task's tools before and after its run, and once more only where a later task ran", () => {
    const run = counted();
    const r = run(['run']);
    assert.equal(r.status, 0, r.out);
    // a: before its run, after it, and after b ran, to see b left its stamp fresh.
    assert.equal(r.a, 3, r.out);
    assert.equal(r.b, 2, r.out);
  });

  test("run of one task runs its tools twice, once before the run and once after it", () => {
    const r = counted()(['run', 'a']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.a, 2, r.out);
    assert.equal(r.b, 0, r.out);
  });

  test("check runs each task's tools once", () => {
    const run = counted();
    assert.equal(run(['run']).status, 0);
    const r = run(['check']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.a, 1, r.out);
    assert.equal(r.b, 1, r.out);
  });

  test('git lists the tree once per command, and once more after each task that runs', () => {
    const run = counted();
    const r = run(['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.listings, 3, r.out);
    assert.equal(run(['check']).listings, 1);
    assert.equal(run(['list']).listings, 1);
  });
});

// git also ignores what .git/info/exclude and the user's core.excludesFile name. Those differ
// from machine to machine, so the files a stamp counts follow the repo's .gitignore files alone.
describe("stamp.mjs: the files counted follow the repo's own ignore rules, not the machine's", () => {
  // Makes `pattern` ignored on this machine only, as `where` says: through a global excludes
  // file, which the environment it gives names, or through .git/info/exclude.
  const machineRule = (repo, where, pattern) => {
    if (where === 'info/exclude') {
      write(join(git(repo, 'rev-parse', '--absolute-git-dir')), 'info/exclude', `${pattern}\n`);
      return {};
    }
    const dir = tempDir('stamped-home-');
    write(dir, 'ignore', `${pattern}\n`);
    write(dir, 'gitconfig', `[core]\n\texcludesFile = ${join(dir, 'ignore')}\n`);
    return { GIT_CONFIG_GLOBAL: join(dir, 'gitconfig') };
  };
  const WHERE = ['a global excludes file', 'info/exclude'];

  for (const where of WHERE) {
    test(`an input that only ${where} ignores is hashed, and the stamp is the one a machine without the rule writes`, () => {
      const repo = makeRepo({ t: PASS });
      write(repo, 'src/c.log', 'c\n');
      assert.equal(runUnenforced(repo).status, 0);
      const without = stampOf(repo, 't');
      assert.ok(Object.hasOwn(without.files, 'src/c.log'), JSON.stringify(without.files));
      const env = machineRule(repo, where, '*.log');
      git(repo, 'check-ignore', '-q', 'src/c.log', { env });
      assert.equal(stamp(repo, ['check'], env).status, 0, stamp(repo, ['check'], env).out);
      assert.equal(runUnenforced(repo, ['--force'], env).status, 0);
      assert.equal(stampOf(repo, 't').inputHash, without.inputHash);
      write(repo, 'src/c.log', 'edited\n');
      const r = stamp(repo, ['check'], env);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /changed\s+src\/c\.log/);
    });

    test(`an output and a result that only ${where} ignores are hashed as on a machine without the rule`, () => {
      const task = { run: 'mkdir -p out reports && cp src/a.txt out/build.log && echo 1 > reports/r.log', inputs: ['src/**'], outputs: ['out/**'], results: ['reports/**'] };
      const plain = makeRepo({ t: task });
      assert.equal(runUnenforced(plain).status, 0);
      const without = stampOf(plain, 't');
      assert.deepEqual(Object.keys(without.outputs), ['out/build.log']);
      const repo = makeRepo({ t: task });
      const env = machineRule(repo, where, '*.log');
      for (const f of ['out/build.log', 'reports/r.log']) git(repo, 'check-ignore', '-q', f, { env });
      const r = runUnenforced(repo, [], env);
      assert.equal(r.status, 0, r.out);
      const s = stampOf(repo, 't');
      assert.deepEqual(Object.keys(s.outputs), ['out/build.log']);
      assert.equal(s.outputHash, without.outputHash);
      assert.deepEqual(s.results, without.results);
      assert.equal(stamp(repo, ['check'], env).status, 0);
    });

    test(`\`outputs\` prints an output that only ${where} ignores`, () => {
      const repo = makeRepo({ t: { ...BUILD, run: 'mkdir -p out && cp src/a.txt out/build.log' } });
      const env = machineRule(repo, where, '*.log');
      git(repo, 'check-ignore', '-q', 'out/build.log', { env });
      const r = runToStamps(repo, [], env);
      assert.equal(r.status, 0, r.out);
      assert.equal(stamp(repo, ['outputs'], env).out, 'out/build.log\n');
    });

    test(`an untracked file in a submodule that only ${where} ignores is hashed`, () => {
      const sub = tempDir('stamped-sub-');
      initRepo(sub);
      write(sub, 'l.txt', 'one\n');
      git(sub, 'add', '-A');
      git(sub, 'commit', '-q', '-m', 'one');
      const repo = makeRepo({ t: { run: 'true', inputs: ['lib'] } });
      git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib');
      git(repo, 'commit', '-q', '-m', 'lib');
      const dir = join(repo, 'lib');
      write(dir, 'new.log', 'n\n');
      assert.equal(runUnenforced(repo).status, 0);
      const env = machineRule(dir, where, '*.log');
      git(dir, 'check-ignore', '-q', 'new.log', { env });
      const c = stamp(repo, ['check'], env);
      assert.equal(c.status, 0, c.out);
      write(dir, 'new.log', 'edited\n');
      const r = stamp(repo, ['check'], env);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /changed\s+lib/);
    });
  }
});
