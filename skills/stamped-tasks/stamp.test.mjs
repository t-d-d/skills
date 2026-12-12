import { after, test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// stamp.mjs records a slow command's passing result in git as a stamp, and
// reruns the command only when its input files change. The command is a test,
// or a build whose outputs the repo commits. This file sits beside
// the script and goes wherever it is copied, so a repo's copy stays tested.
//
// Every case builds a git repo in a temporary folder and runs offline. It
// needs Node and git, and nothing else. Tracing is off except in the one
// end-to-end case, which skips where strace cannot trace.

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'stamp.mjs');

// Loaded lazily so a missing script fails each case with its own message.
const lib = () => import(SCRIPT);

// Every temporary folder a case makes, removed when the run ends.
const temps = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

// The machine's git config can turn on commit signing, and a signer that is
// missing or refuses would fail every commit. Each repo here turns it off.
const NO_SIGN = ['-c', 'commit.gpgsign=false'];

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

const write = (repo, path, text) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

const config = (repo, tasks) => write(repo, 'stamp.config.json', JSON.stringify({ tasks }, null, 2));

/** A repo with two source files and the given tasks, committed. */
function makeRepo(tasks, files = {}) {
  const repo = tempDir('stamped-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'user.name', 'someone');
  git(repo, 'config', 'user.email', 'someone@example.com');
  for (const [path, text] of Object.entries({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n', ...files })) write(repo, path, text);
  config(repo, tasks);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'start');
  return repo;
}

/** Runs the script in `repo` with a bare environment, so no STAMP_RUNNER leaks in. */
function stamp(repo, args, env = {}, script = SCRIPT) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: repo, ...env },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const stampOf = (repo, task) => JSON.parse(readFileSync(join(repo, '.stamps', `${task}.json`), 'utf-8'));
const hasStamp = (repo, task) => existsSync(join(repo, '.stamps', `${task}.json`));

const PASS = { run: 'cat src/a.txt', inputs: ['src/**'] };

/**
 * A repo where web/ serves files from shared/ through tracked symlinks, one to a folder and
 * one to a file. shared2/ holds other text for a link to be repointed at.
 */
function makeLinkedRepo(task, files = {}) {
  const repo = makeRepo(
    { t: task },
    { 'shared/fonts/a.txt': 'font\n', 'shared/app.js': 'app\n', 'shared2/fonts/a.txt': 'other font\n', ...files },
  );
  mkdirSync(join(repo, 'web'), { recursive: true });
  symlinkSync('../shared/fonts', join(repo, 'web/fonts'));
  symlinkSync('../shared/app.js', join(repo, 'web/app.js'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'links');
  return repo;
}
const LINKED = { run: 'cat web/fonts/a.txt web/app.js > /dev/null', inputs: ['shared/**', 'web/**'] };

describe('stamp.mjs: fresh, stale and missing', () => {
  test('a task never stamped is missing, and check exits 1', () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1);
    assert.match(r.out, /MISSING\s+t/);
  });

  test('a stamped task is fresh, and check exits 0', () => {
    const repo = makeRepo({ t: PASS });
    assert.equal(stamp(repo, ['run', '--no-trace']).status, 0);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /fresh\s+t/);
  });

  test('a stale report names the changed, added and removed files', () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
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
    stamp(repo, ['run', '--no-trace', 't']);
    assert.equal(stamp(repo, ['check']).status, 1);
    stamp(repo, ['run', '--no-trace', 'u']);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a file a "!" pattern excludes can change and the stamp stays fresh', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**', '!src/b.txt'] } });
    stamp(repo, ['run', '--no-trace']);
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
      stamp(repo, ['run', '--no-trace']);
      config(repo, { t: { ...PASS, ...change }, other });
      const r = stamp(repo, ['check']);
      assert.match(r.out, /STALE\s+t/);
      assert.match(r.out, /fresh\s+other/);
    });
  }

  test('an env value changes the hash, and the stamp does not hold the value', () => {
    const repo = makeRepo({ t: { ...PASS, env: ['MODEL'] } });
    stamp(repo, ['run', '--no-trace'], { MODEL: 'secret-model-one' });
    assert.equal(stamp(repo, ['check'], { MODEL: 'secret-model-one' }).status, 0);
    assert.equal(stamp(repo, ['check'], { MODEL: 'secret-model-two' }).status, 1);
    assert.ok(!readFileSync(join(repo, '.stamps/t.json'), 'utf-8').includes('secret-model-one'));
  });

  test("a tool's output is recorded, and a change to it is named as drift", () => {
    const repo = makeRepo({ t: { ...PASS, tools: ['cat tool-version'] } }, { 'tool-version': '1.0\n' });
    stamp(repo, ['run', '--no-trace']);
    assert.equal(stampOf(repo, 't').tools['cat tool-version'], '1.0');
    write(repo, 'tool-version', '2.0\n');
    assert.match(stamp(repo, ['check']).out, /tool\s+cat tool-version: 1\.0 -> 2\.0/);
  });

  test('the format version is in the hash and the stamp, so raising it makes every stamp stale', async () => {
    const { FORMAT } = await lib();
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    assert.equal(stampOf(repo, 't').format, FORMAT);
    const source = readFileSync(SCRIPT, 'utf-8');
    const line = `export const FORMAT = ${FORMAT};`;
    assert.ok(source.includes(line), `the script has no line "${line}"`);
    const raised = join(tempDir('stamped-script-'), 'stamp.mjs');
    writeFileSync(raised, source.replace(line, `export const FORMAT = ${FORMAT + 1};`));
    assert.equal(stamp(repo, ['check'], {}, raised).status, 1);
  });
});

describe('stamp.mjs: symlinks', () => {
  test('a symlink to a folder is hashed by where it points, so repointing it makes the stamp stale', () => {
    const repo = makeLinkedRepo(LINKED);
    assert.equal(stamp(repo, ['run', '--no-trace']).status, 0);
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
    assert.equal(stamp(repo, ['run', '--no-trace']).status, 0);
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
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1);
    assert.match(r.out, /FAILED\s+t\s+\(exit 3\)/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a task that writes to one of its own inputs gets no stamp, and the output names the file', () => {
    const repo = makeRepo({ t: { run: 'echo more >> src/a.txt', inputs: ['src/**'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1);
    assert.match(r.out, /UNSTABLE\s+t/);
    assert.match(r.out, /changed\s+src\/a\.txt/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a fresh task is skipped, not rerun', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    stamp(repo, ['run', '--no-trace']);
    stamp(repo, ['run', '--no-trace']);
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\n');
  });

  test("a result file's contents are copied into the stamp", () => {
    const repo = makeRepo({ t: { run: `echo '{"score": 0.9}' > result.json`, inputs: ['src/**'], result: 'result.json' } });
    stamp(repo, ['run', '--no-trace']);
    assert.deepEqual(stampOf(repo, 't').result, { score: 0.9 });
  });
});

// A task that builds a file the repo commits: out/a.txt is src/a.txt in capitals.
const BUILD = { run: 'mkdir -p out && tr a-z A-Z < src/a.txt > out/a.txt', inputs: ['src/**'], outputs: ['out/**'] };

describe('stamp.mjs: outputs a task writes and the repo commits', () => {
  test('a stamp records each output, and check is fresh while they match', () => {
    const repo = makeRepo({ t: BUILD });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    const s = stampOf(repo, 't');
    assert.deepEqual(Object.keys(s.outputs), ['out/a.txt']);
    assert.match(s.outputHash, /^[0-9a-f]{64}$/);
    assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\n');
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a task with no outputs keeps a stamp that names none', () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    assert.ok(!('outputHash' in stampOf(repo, 't')));
    assert.ok(!('outputs' in stampOf(repo, 't')));
  });

  test('an output changed, added or removed after the stamp is ALTERED, and check names the file', () => {
    const repo = makeRepo({ t: { ...BUILD, run: `${BUILD.run} && cp out/a.txt out/b.txt` } });
    stamp(repo, ['run', '--no-trace']);
    assert.equal(stamp(repo, ['check']).status, 0);
    write(repo, 'out/a.txt', 'edited by hand\n');
    rmSync(join(repo, 'out/b.txt'));
    write(repo, 'out/extra.txt', 'x\n');
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /ALTERED\s+t/);
    assert.match(r.out, /changed\s+out\/a\.txt/);
    assert.match(r.out, /removed\s+out\/b\.txt/);
    assert.match(r.out, /added\s+out\/extra\.txt/);
    assert.match(stamp(repo, ['list']).out, /altered\s+t/);
  });

  for (const [what, change] of [
    ['edited', (repo) => write(repo, 'out/a.txt', 'edited by hand\n')],
    ['added', (repo) => write(repo, 'out/extra.txt', 'x\n')],
    ['removed', (repo) => rmSync(join(repo, 'out/a.txt'))],
  ]) {
    test(`an output ${what} after the run makes check print ALTERED`, () => {
      const repo = makeRepo({ t: BUILD });
      stamp(repo, ['run', '--no-trace']);
      change(repo);
      const r = stamp(repo, ['check']);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /^ALTERED\s+t/m);
    });
  }

  test('run rebuilds an altered task, and it is fresh again', () => {
    const repo = makeRepo({ t: BUILD });
    stamp(repo, ['run', '--no-trace']);
    write(repo, 'out/a.txt', 'edited by hand\n');
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /RUN\s+t/);
    assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\n');
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test("a file under a task's outputs is not one of its inputs, whatever its inputs match", () => {
    const repo = makeRepo({ t: { ...BUILD, inputs: ['src/**', 'out/**'] } }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').files), ['src/a.txt', 'src/b.txt']);
  });

  test('a task that declares outputs and writes none git sees gets no stamp', () => {
    const repo = makeRepo({ t: BUILD }, { '.gitignore': 'out/\n' });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /NO OUTPUT\s+t/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('`outputs` prints each output path of the tasks named, and a tracked one the run removed', () => {
    const other = { run: 'cp src/b.txt gen.txt', inputs: ['src/b.txt'], outputs: ['gen.txt'] };
    const repo = makeRepo({ t: { ...BUILD, run: `rm -f out/old.txt && ${BUILD.run}` }, other, plain: PASS }, { 'out/old.txt': 'left over\n' });
    stamp(repo, ['run', '--no-trace']);
    const all = stamp(repo, ['outputs']);
    assert.equal(all.status, 0, all.out);
    assert.equal(all.out, 'gen.txt\nout/a.txt\nout/old.txt\n');
    assert.equal(stamp(repo, ['outputs', 't']).out, 'out/a.txt\nout/old.txt\n');
    assert.equal(stamp(repo, ['outputs', '--nul']).out, 'gen.txt\0out/a.txt\0out/old.txt\0');
    assert.equal(stamp(repo, ['outputs', 'plain']).out, '');
  });

  test('an outputs glob that starts with ./ matches as it would without it', () => {
    const repo = makeRepo({ t: { ...BUILD, outputs: ['./out/**'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').outputs), ['out/a.txt']);
    assert.equal(stamp(repo, ['outputs']).out, 'out/a.txt\n');
  });

  test('`outputs` prints nothing for a task whose stamp is not fresh, so a failed build is not committed', () => {
    const repo = makeRepo({ t: { ...BUILD, run: `${BUILD.run} && test ! -e broken` } });
    stamp(repo, ['run', '--no-trace']);
    assert.equal(stamp(repo, ['outputs']).out, 'out/a.txt\n');
    write(repo, 'src/a.txt', 'changed\n');
    write(repo, 'broken', '');
    assert.equal(stamp(repo, ['run', '--no-trace']).status, 1);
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
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.equal(runs(repo), 1);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('listed before it, it is run again once the inputs are written, and both end fresh', () => {
    const repo = makeRepo({ use: USE, build: BUILD }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.equal(runs(repo), 2);
    assert.match(r.out, /use ran before a task that wrote its inputs/);
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 0, c.out);
  });

  test('listed before it and failing for want of them, it is run again and passes', () => {
    const repo = makeRepo({ use: USE, build: BUILD });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /FAILED\s+use/);
    assert.equal(runs(repo), 2);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a task that fails with its inputs as they were is not run again', () => {
    const repo = makeRepo({ bad: { run: 'echo ran >> log.txt; false', inputs: ['out/**'] }, build: BUILD }, { 'out/a.txt': 'A\n' });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1, r.out);
    assert.equal(runs(repo), 1);
  });

  test('a task whose tools give new output on each call runs once', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'], tools: ['date +%s%N'] }, other: PASS });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1, r.out);
    assert.equal(runs(repo), 1);
    assert.doesNotMatch(r.out, /another task changes its inputs/);
  });

  test('--force reruns each task once', () => {
    const repo = makeRepo({ build: BUILD, use: USE }, { 'out/a.txt': 'old\n' });
    stamp(repo, ['run', '--no-trace']);
    const r = stamp(repo, ['run', '--no-trace', '--force']);
    assert.equal(r.status, 0, r.out);
    assert.equal(runs(repo), 2);
  });

  test("two tasks that keep changing each other's inputs end UNSTABLE, and run exits 1", () => {
    const repo = makeRepo(
      {
        a: { run: 'echo x >> p/a.txt', inputs: ['q/**'], outputs: ['p/**'] },
        b: { run: 'echo y >> q/b.txt', inputs: ['p/**'], outputs: ['q/**'] },
      },
      { 'p/a.txt': '', 'q/b.txt': '' },
    );
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^UNSTABLE\s+\w+: another task changes its inputs/m);
    assert.equal(stamp(repo, ['check']).status, 1);
  });
});

describe('stamp.mjs: audit', () => {
  test('fails when a fresh stamp says pass and the rerun fails, and writes nothing', () => {
    const repo = makeRepo({ t: { run: 'test ! -e flaky', inputs: ['src/**'] } });
    stamp(repo, ['run', '--no-trace']);
    const before = readFileSync(join(repo, '.stamps/t.json'), 'utf-8');
    assert.equal(stamp(repo, ['audit']).status, 0);
    write(repo, 'flaky', '');
    const r = stamp(repo, ['audit']);
    assert.equal(r.status, 1);
    assert.match(r.out, /DISAGREE\s+t/);
    assert.equal(readFileSync(join(repo, '.stamps/t.json'), 'utf-8'), before);
  });

  test('fails when a task it was asked to audit has a stale or missing stamp, and names it', () => {
    const repo = makeRepo({ t: PASS, u: { run: 'cat src/b.txt', inputs: ['src/b.txt'] } });
    stamp(repo, ['run', '--no-trace', 't']);
    const missing = stamp(repo, ['audit']);
    assert.equal(missing.status, 1, missing.out);
    assert.match(missing.out, /MISSING\s+u/);
    assert.equal(stamp(repo, ['audit', 't']).status, 0);
    write(repo, 'src/a.txt', 'a2\n');
    const stale = stamp(repo, ['audit', 't']);
    assert.equal(stale.status, 1, stale.out);
    assert.match(stale.out, /STALE\s+t/);
  });

  test('prints a result that differs from the stamped one, and still passes', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['src/**'], result: 'out.txt' } });
    write(repo, '.gitignore', 'out.txt\n');
    write(repo, 'out.txt', 'one\n');
    stamp(repo, ['run', '--no-trace']);
    write(repo, 'out.txt', 'two\n');
    const r = stamp(repo, ['audit']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /agree\s+t\s+the result differs: stamped "one"\s+now\s+"two"/);
  });

  test('fails when the rerun writes an output that differs from the stamped one, and names it', () => {
    const run = 'mkdir -p out && cat src/a.txt > out/a.txt && { cat flaky >> out/a.txt 2>/dev/null || true; }';
    const repo = makeRepo({ t: { run, inputs: ['src/**'], outputs: ['out/**'] } });
    stamp(repo, ['run', '--no-trace']);
    const before = readFileSync(join(repo, '.stamps/t.json'), 'utf-8');
    const same = stamp(repo, ['audit']);
    assert.equal(same.status, 0, same.out);
    write(repo, 'flaky', 'not the same bytes\n');
    const r = stamp(repo, ['audit']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /DISAGREE\s+t/);
    assert.match(r.out, /changed\s+out\/a\.txt/);
    assert.equal(readFileSync(join(repo, '.stamps/t.json'), 'utf-8'), before);
  });

  test('does not audit a task whose outputs are altered, and fails', () => {
    const repo = makeRepo({ t: BUILD });
    stamp(repo, ['run', '--no-trace']);
    write(repo, 'out/a.txt', 'edited by hand\n');
    const r = stamp(repo, ['audit']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /ALTERED\s+t\s+\(not audited/);
    assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'edited by hand\n');
  });
});

describe('stamp.mjs: flags and config the script does not take', () => {
  const stamped = () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    return repo;
  };

  for (const args of [
    ['check', '--require-trace'],
    ['check', '--force'],
    ['run', '--no-trace', '--forse'],
    ['audit', '--strict'],
    ['list', '--x'],
    ['outputs', '--force'],
    ['check', '--nul'],
  ]) {
    test(`${args.join(' ')} exits 2 and names the flag`, () => {
      const r = stamp(stamped(), args);
      assert.equal(r.status, 2, r.out);
      assert.ok(r.out.includes(args.at(-1)), r.out);
    });
  }

  for (const flag of ['--require-author', '--require-author=']) {
    test(`check ${flag} with no value exits 2 and names the flag`, () => {
      const r = stamp(stamped(), ['check', flag]);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /--require-author/);
    });
  }

  test('run --strict --no-trace exits 2 and writes no stamp', () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['run', '--strict', '--no-trace']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /--strict/);
    assert.ok(!hasStamp(repo, 't'));
  });

  for (const key of ['inputs', 'covered', 'scratch', 'env', 'tools', 'outputs']) {
    test(`a string in place of a list for "${key}" exits 2 and names the key`, () => {
      const repo = makeRepo({ t: { ...PASS, [key]: 'src/a.txt' } });
      const r = stamp(repo, ['list']);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, new RegExp(`"${key}"`));
    });
  }
});

describe('stamp.mjs: a config or a command that would crash', () => {
  test('a task that is not an object exits 2 and names the task', () => {
    for (const t of [null, 'x', ['cat src/a.txt']]) {
      const r = stamp(makeRepo({ t }), ['check']);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /task "t" must be an object/);
      assert.doesNotMatch(r.out, /\n\s+at /);
    }
  });

  test('a "tasks" or a config that is not an object exits 2', () => {
    for (const text of ['{"tasks": []}', '{"tasks": "t"}', 'null', '[]']) {
      const repo = makeRepo({ t: PASS });
      write(repo, 'stamp.config.json', text);
      const r = stamp(repo, ['check']);
      assert.equal(r.status, 2, `${text}: ${r.out}`);
      assert.match(r.out, /stamp\.config\.json/);
      assert.doesNotMatch(r.out, /\n\s+at /);
    }
  });

  test('a config that is not JSON exits 2 and names the file and the fault', () => {
    const repo = makeRepo({ t: PASS });
    write(repo, 'stamp.config.json', '{"tasks": {"t": {"run": "true", "inputs": ["src/**"]},}}\n');
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /stamp\.config\.json is not valid JSON: \S/);
    assert.doesNotMatch(r.out, /\n\s+at /);
  });

  test('an "untraceable" that is not true or false exits 2 and names the key', () => {
    const r = stamp(makeRepo({ t: { ...PASS, untraceable: 'yes' } }), ['check']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /"untraceable"/);
  });

  test('a "result" that is not a path exits 2 and names the key', () => {
    const r = stamp(makeRepo({ t: { ...PASS, result: 1 } }), ['check']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /"result"/);
  });

  for (const cmd of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    test(`a command named "${cmd}" prints the usage and exits 2`, () => {
      const r = stamp(makeRepo({ t: PASS }), [cmd]);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /^usage: stamp\.mjs/m);
      assert.doesNotMatch(r.out, /\n\s+at /);
    });
  }

  for (const name of ['constructor', 'toString']) {
    test(`a task named "${name}" that the config lacks is an unknown task`, () => {
      const r = stamp(makeRepo({ t: PASS }), ['check', name]);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, new RegExp(`unknown task "${name}"`));
    });
  }
});

describe('stamp.mjs: who wrote the stamp', () => {
  const stamped = () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    return repo;
  };
  const commitAs = (repo, name) =>
    git(repo, '-c', `user.name=${name}`, '-c', `user.email=${name}@example.com`, 'commit', '-q', '-am', 'stamps', '--allow-empty');

  test('check --require-traced rejects a stamp written without a trace', () => {
    const repo = stamped();
    assert.equal(stampOf(repo, 't').traced, false);
    const r = stamp(repo, ['check', '--require-traced']);
    assert.equal(r.status, 1);
    assert.match(r.out, /UNTRACED\s+t/);
  });

  test('check --require-author accepts a stamp the named author committed last', () => {
    const repo = stamped();
    git(repo, 'add', '-A');
    commitAs(repo, 'stamp-bot');
    assert.equal(stamp(repo, ['check', '--require-author=stamp-bot']).status, 0);
  });

  test('it rejects a stamp another author committed last, naming both', () => {
    const repo = stamped();
    git(repo, 'add', '-A');
    commitAs(repo, 'someone');
    const r = stamp(repo, ['check', '--require-author=stamp-bot']);
    assert.equal(r.status, 1);
    assert.match(r.out, /UNTRUSTED\s+t/);
    assert.match(r.out, /someone/);
    assert.match(r.out, /stamp-bot/);
  });

  test('it matches the whole name or the whole email, not part of either', () => {
    const repo = stamped();
    git(repo, 'add', '-A');
    commitAs(repo, 'stamp-bot');
    assert.equal(stamp(repo, ['check', '--require-author=stamp-bot@example.com']).status, 0);
    for (const part of ['stamp', 'bot', 'example.com', 'stamp-bot <stamp-bot@example.com>']) {
      const r = stamp(repo, ['check', `--require-author=${part}`]);
      assert.equal(r.status, 1, `${part}: ${r.out}`);
      assert.match(r.out, /UNTRUSTED\s+t/);
    }
  });

  test('it rejects a stamp with uncommitted changes', () => {
    const repo = stamped();
    const r = stamp(repo, ['check', '--require-author=stamp-bot']);
    assert.equal(r.status, 1);
    assert.match(r.out, /uncommitted/);
  });

  test('it refuses to run in a shallow clone, where the last author cannot be known', () => {
    const repo = stamped();
    git(repo, 'add', '-A');
    commitAs(repo, 'stamp-bot');
    const shallow = join(tempDir('stamped-shallow-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, '--depth', '1', `file://${repo}`, shallow);
    const r = stamp(shallow, ['check', '--require-author=stamp-bot']);
    assert.equal(r.status, 2);
    assert.match(r.out, /full history/);
  });

  test('a named runner reruns a fresh stamp another runner wrote, and records its own name', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'] } });
    stamp(repo, ['run', '--no-trace']);
    assert.equal(stampOf(repo, 't').runner, 'local');
    stamp(repo, ['run', '--no-trace'], { STAMP_RUNNER: 'ci' });
    assert.equal(stampOf(repo, 't').runner, 'ci');
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\nran\n');
    stamp(repo, ['run', '--no-trace'], { STAMP_RUNNER: 'ci' });
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\nran\n', 'its own stamp is fresh, so it does not run again');
  });
});

// The example workflow's steps, read and run as a GitHub runner runs them.
const WORKFLOW = join(dirname(SCRIPT), 'assets', 'github-workflow.yml');
const text = () => readFileSync(WORKFLOW, 'utf-8');

/** The `run: |` script of the step with this name, read without a YAML parser. */
const step = (name) => {
  const lines = text().split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `the workflow has no step named "${name}"`);
  const indent = lines[at].indexOf('-') + 2;
  let runAt = -1;
  for (let i = at + 1; i < lines.length && runAt < 0; i++) {
    if (lines[i].trim().startsWith('- ')) break;
    if (lines[i].slice(indent) === 'run: |') runAt = i;
  }
  assert.ok(runAt >= 0, `the step "${name}" has no run: | script`);
  const body = [];
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() && l.search(/\S/) <= indent) break;
    body.push(l.slice(indent + 2));
  }
  return body.join('\n');
};

// The bash a GitHub runner gives a run: step, with `env` and PATH only.
const runStep = (name, env, cwd) =>
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step(name)], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf-8',
    cwd,
  });

// A named runner that meets a fresh stamp another runner wrote does what the task's "ci" says:
// skip it, rerun and fail where an output differs, or rerun and keep what the rerun wrote.
describe('stamp.mjs: what a named runner does with a stamp another runner wrote', async () => {
  const { straceAvailable } = await lib().catch(() => ({ straceAvailable: () => false }));
  // A build whose output says who ran it, so a runner can be made to write different bytes.
  const WHO = { run: 'mkdir -p out && { tr a-z A-Z < src/a.txt; printf %s "$WHO"; } > out/a.txt', inputs: ['src/**'], outputs: ['out/**'] };
  const withCi = (ci) => (ci === undefined ? { ...WHO } : { ...WHO, ci });
  const ci = (repo, who = '', args = ['run', '--no-trace']) => stamp(repo, args, { STAMP_RUNNER: 'ci', WHO: who });
  const stampText = (repo) => readFileSync(join(repo, '.stamps', 't.json'), 'utf-8');
  /** A repo with task t, stamped by the local runner. */
  const stampedLocally = (value, files = {}) => {
    const repo = makeRepo({ t: withCi(value) }, files);
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').runner, 'local');
    return repo;
  };

  test('a trust task is skipped, and its command does not run', () => {
    const repo = makeRepo({ t: { run: 'echo ran >> log.txt', inputs: ['src/**'], ci: 'trust' } });
    stamp(repo, ['run', '--no-trace']);
    const before = stampText(repo);
    const r = ci(repo);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /fresh\s+t .*skipped/);
    assert.equal(readFileSync(join(repo, 'log.txt'), 'utf-8'), 'ran\n');
    assert.equal(stampText(repo), before);
  });

  for (const value of ['confirm', undefined]) {
    const what = value ? 'a confirm task' : 'a task with no "ci" key';

    test(`${what} whose rerun writes the same outputs gets a stamp that names the runner`, () => {
      const repo = stampedLocally(value);
      const r = ci(repo);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /RUN\s+t/);
      assert.equal(stampOf(repo, 't').runner, 'ci');
      assert.equal(stamp(repo, ['check']).status, 0);
    });

    test(`${what} whose rerun writes a different output gets no stamp, and run names the task and the file`, () => {
      const repo = stampedLocally(value);
      const before = stampText(repo);
      const r = ci(repo, 'ci');
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /DIFFERS\s+t\b/);
      assert.match(r.out, /changed\s+out\/a\.txt/);
      assert.equal(stampText(repo), before, 'the stamp file is byte for byte what it was');
      assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\nci', "the rerun's output stays in the working tree");
      assert.match(stamp(repo, ['check']).out, /ALTERED\s+t/);
      assert.equal(stamp(repo, ['outputs']).out, '');
    });
  }

  test('a rebuild task whose rerun writes a different output gets a stamp with the new hashes', () => {
    const repo = stampedLocally('rebuild');
    const was = stampOf(repo, 't').outputs['out/a.txt'];
    const r = ci(repo, 'ci');
    assert.equal(r.status, 0, r.out);
    const s = stampOf(repo, 't');
    assert.equal(s.runner, 'ci');
    assert.notEqual(s.outputs['out/a.txt'], was);
    assert.equal(stamp(repo, ['check']).status, 0);
    assert.equal(stamp(repo, ['outputs']).out, 'out/a.txt\n');
  });

  for (const value of ['trust', 'confirm', 'rebuild', undefined]) {
    test(`a missing or a stale stamp is run and stamped, with no comparison, under ${value ?? 'no key'}`, () => {
      const missing = makeRepo({ t: withCi(value) });
      const r = ci(missing, 'ci');
      assert.equal(r.status, 0, r.out);
      assert.equal(stampOf(missing, 't').runner, 'ci');

      const stale = stampedLocally(value);
      write(stale, 'src/b.txt', 'changed\n');
      const s = ci(stale, 'ci');
      assert.equal(s.status, 0, s.out);
      assert.equal(stampOf(stale, 't').runner, 'ci');
      assert.equal(readFileSync(join(stale, 'out/a.txt'), 'utf-8'), 'A\nci');
      assert.equal(stamp(stale, ['check']).status, 0);
    });
  }

  for (const value of ['trust', 'confirm', 'rebuild']) {
    test(`with no runner named, a ${value} task runs as it does with no key`, () => {
      // A stamp the ci runner wrote is fresh to the local runner, and skipped.
      const repo = makeRepo({ t: withCi(value) });
      ci(repo);
      const r = stamp(repo, ['run', '--no-trace'], { WHO: 'local' });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /fresh\s+t .*skipped/);
      assert.equal(stampOf(repo, 't').runner, 'ci');
      // --force reruns it and keeps what the rerun wrote.
      const f = stamp(repo, ['run', '--no-trace', '--force'], { WHO: 'local' });
      assert.equal(f.status, 0, f.out);
      assert.equal(stampOf(repo, 't').runner, 'local');
      assert.equal(stamp(repo, ['check']).status, 0);
    });
  }

  for (const value of ['trust', 'confirm', undefined]) {
    test(`--force holds a rerun of another runner's stamp to confirm, under ${value ?? 'no key'}`, () => {
      const repo = stampedLocally(value);
      const before = stampText(repo);
      const r = ci(repo, 'ci', ['run', '--no-trace', '--force']);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /DIFFERS\s+t\b/);
      assert.equal(stampText(repo), before);
    });
  }

  test('a task that reads the outputs of a task that failed its confirm is not run, and gets no stamp', () => {
    const tasks = {
      t: WHO,
      u: { run: 'mkdir -p gen && cp out/a.txt gen/a.txt', inputs: ['out/**'], outputs: ['gen/**'] },
    };
    const repo = makeRepo(tasks);
    assert.equal(stamp(repo, ['run', '--no-trace']).status, 0);
    const before = readFileSync(join(repo, '.stamps', 'u.json'), 'utf-8');
    const r = ci(repo, 'ci');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /DIFFERS\s+t\b/);
    assert.match(r.out, /BLOCKED\s+u\b.*\bt\b/);
    assert.match(r.out, /out\/a\.txt/);
    assert.equal(readFileSync(join(repo, 'gen/a.txt'), 'utf-8'), 'A\n', 'u did not run');
    assert.equal(readFileSync(join(repo, '.stamps', 'u.json'), 'utf-8'), before);
    assert.equal(stamp(repo, ['outputs']).out, '');
  });

  test('a task that reads the outputs of a task that failed is not run', () => {
    const repo = makeRepo({
      t: { run: 'mkdir -p out && echo half > out/a.txt && false', inputs: ['src/**'], outputs: ['out/**'] },
      u: { run: 'mkdir -p gen && cp out/a.txt gen/a.txt', inputs: ['out/**'], outputs: ['gen/**'] },
    });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /FAILED\s+t\b/);
    assert.match(r.out, /BLOCKED\s+u\b/);
    assert.ok(!hasStamp(repo, 'u'));
    assert.ok(!existsSync(join(repo, 'gen')));
  });

  test('a task blocked by one that then gets a stamp later in the run is run again', () => {
    // t needs mid/a.txt, which s writes after it, so t fails in the first round and passes in
    // the second, writing out/a.txt as it did when it failed. u reads out/a.txt.
    const repo = makeRepo({
      u: { run: 'mkdir -p gen && cp out/a.txt gen/a.txt', inputs: ['out/**'], outputs: ['gen/**'] },
      t: { run: 'mkdir -p out && echo X > out/a.txt && cat mid/a.txt > /dev/null', inputs: ['mid/**'], outputs: ['out/**'] },
      s: { run: 'mkdir -p mid && cp src/a.txt mid/a.txt', inputs: ['src/**'], outputs: ['mid/**'] },
    }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /BLOCKED\s+u\b/);
    assert.equal(stamp(repo, ['check']).status, 0);
    assert.equal(readFileSync(join(repo, 'gen/a.txt'), 'utf-8'), 'X\n');
  });

  test('a task whose stamp names outputs that a failed task removed is not run', () => {
    const repo = makeRepo({
      t: { run: 'rm -rf out && mkdir out && test -e src/go && echo A > out/a.txt', inputs: ['src/**'], outputs: ['out/**'] },
      u: { run: 'mkdir -p gen && ls out > gen/list.txt', inputs: ['out/**'], outputs: ['gen/**'] },
    }, { 'src/go': '' });
    assert.equal(stamp(repo, ['run', '--no-trace']).status, 0);
    rmSync(join(repo, 'src/go'));
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /FAILED\s+t\b/);
    assert.match(r.out, /BLOCKED\s+u\b/);
    assert.equal(readFileSync(join(repo, 'gen/list.txt'), 'utf-8'), 'a.txt\n', 'u did not run');
  });

  test("changing a task's ci value leaves its stamp fresh", () => {
    const repo = stampedLocally('confirm');
    for (const value of ['trust', 'rebuild', undefined]) {
      config(repo, { t: withCi(value) });
      const r = stamp(repo, ['check']);
      assert.equal(r.status, 0, `${value}: ${r.out}`);
    }
  });

  for (const value of ['always', 'Trust', true, 1, null]) {
    test(`a ci value of ${JSON.stringify(value)} exits 2 and names the task and the key`, () => {
      const repo = makeRepo({ t: { ...PASS, ci: value } });
      for (const args of [['run', '--no-trace'], ['check']]) {
        const r = stamp(repo, args);
        assert.equal(r.status, 2, r.out);
        assert.match(r.out, /task "t"/);
        assert.match(r.out, /"ci"/);
      }
    });
  }

  describe('under a trace', () => {
    const skip = existsSync(SCRIPT) && !straceAvailable() ? 'strace is absent or cannot trace here' : false;

    test('a run that can trace reruns a fresh untraced stamp under trust, and fails it where an output differs', { skip }, () => {
      const same = stampedLocally('trust');
      const r = ci(same, '', ['run']);
      assert.equal(r.status, 0, r.out);
      assert.equal(stampOf(same, 't').traced, true);
      assert.equal(stampOf(same, 't').runner, 'ci');

      const differs = stampedLocally('trust');
      const before = stampText(differs);
      const d = ci(differs, 'ci', ['run']);
      assert.equal(d.status, 1, d.out);
      assert.match(d.out, /DIFFERS\s+t\b/);
      assert.equal(stampText(differs), before);
    });

    test('with no runner named, a traced run replaces an untraced stamp under trust, as with no key', { skip }, () => {
      const repo = stampedLocally('trust');
      const r = stamp(repo, ['run'], { WHO: 'local' });
      assert.equal(r.status, 0, r.out);
      assert.equal(stampOf(repo, 't').traced, true);
      assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\nlocal');
    });
  });

  describe('and the commit step', () => {
    const commit = (work) => runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);
    /** An origin, and a clone of it whose local stamp and output are pushed. */
    const pushedLocally = (value) => {
      const origin = makeRepo({ t: withCi(value) });
      const work = join(tempDir('stamped-work-'), 'clone');
      git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
      git(origin, 'checkout', '-q', '--detach');
      stamp(work, ['run', '--no-trace']);
      git(work, 'add', '-A');
      git(work, '-c', 'user.name=someone', '-c', 'user.email=someone@example.com', 'commit', '-q', '-m', 'local stamp');
      git(work, 'push', '-q', 'origin', 'HEAD:main');
      return { origin, work };
    };

    for (const value of ['confirm', undefined]) {
      test(`commits nothing after a failed confirm, under ${value ?? 'no key'}`, () => {
        const { origin, work } = pushedLocally(value);
        const head = git(origin, 'rev-parse', 'main');
        assert.equal(ci(work, 'ci').status, 1);
        const r = commit(work);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(git(origin, 'rev-parse', 'main'), head);
      });
    }

    test('commits the stamp with the outputs after a rebuild', () => {
      const { origin, work } = pushedLocally('rebuild');
      assert.equal(ci(work, 'ci').status, 0);
      const r = commit(work);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json\nout/a.txt');
      assert.equal(git(origin, 'show', 'main:out/a.txt'), 'A\nci');
    });
  });
});

// A task whose "local" is defer is left to a named runner where no runner is named: check does
// not fail on its missing or stale stamp, and run with no task named skips it.
describe('stamp.mjs: a task left to a named runner', async () => {
  const { straceAvailable } = await lib().catch(() => ({ straceAvailable: () => false }));
  const DEFER = { run: 'echo ran >> log.txt && mkdir -p out && tr a-z A-Z < src/a.txt > out/a.txt', inputs: ['src/**'], outputs: ['out/**'], local: 'defer' };
  const named = { STAMP_RUNNER: 'ci' };
  const ran = (repo) => (existsSync(join(repo, 'log.txt')) ? readFileSync(join(repo, 'log.txt'), 'utf-8') : '');
  /** A repo with task t, stamped and committed, and then made stale. */
  const stale = (task = DEFER) => {
    const repo = makeRepo({ t: task });
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    rmSync(join(repo, 'log.txt'));
    write(repo, 'src/b.txt', 'changed\n');
    return repo;
  };

  test('with no runner named, check prints DEFERRED for a missing and a stale stamp, and exits 0', () => {
    for (const repo of [makeRepo({ t: DEFER }), stale()]) {
      const r = stamp(repo, ['check']);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /DEFERRED\s+t\b.*named runner/);
      assert.doesNotMatch(r.out, /need "stamp run"/);
    }
  });

  test('with no runner named, check still fails on another task beside a deferred one', () => {
    const repo = makeRepo({ t: DEFER, u: PASS });
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /DEFERRED\s+t\b/);
    assert.match(r.out, /MISSING\s+u\b/);
  });

  test('with no runner named, check fails on a deferred task that is ALTERED', () => {
    const repo = makeRepo({ t: DEFER });
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    write(repo, 'out/a.txt', 'by hand\n');
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /ALTERED\s+t\b/);
  });

  test('with no runner named, run with no task named skips a missing and a stale deferred task, and names it', () => {
    for (const repo of [makeRepo({ t: DEFER, u: PASS }), stale({ ...DEFER })]) {
      const r = stamp(repo, ['run', '--no-trace']);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /DEFERRED\s+t\b/);
      assert.equal(ran(repo), '', 'the task did not run');
    }
  });

  test('with no runner named, run with a deferred task named runs it and writes its stamp', () => {
    const repo = makeRepo({ t: DEFER });
    const r = stamp(repo, ['run', '--no-trace', 't']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /STAMPED\s+t\b/);
    assert.equal(ran(repo), 'ran\n');
    assert.equal(stampOf(repo, 't').runner, 'local');
    assert.match(stamp(repo, ['check']).out, /fresh\s+t\b/);
  });

  test('with no runner named, a task that reads the outputs of a deferred task run skipped is not BLOCKED', () => {
    const u = { run: 'mkdir -p gen && cp out/a.txt gen/a.txt', inputs: ['out/**'], outputs: ['gen/**'] };
    const repo = makeRepo({ t: DEFER, u });
    assert.equal(stamp(repo, ['run', '--no-trace']).status, 1, 'u fails, since t has not written out/a.txt yet');
    assert.equal(stamp(repo, ['run', '--no-trace', 't', 'u']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamps');
    rmSync(join(repo, 'log.txt'));
    rmSync(join(repo, 'gen'), { recursive: true });
    // t would now write Y, and the committed out/a.txt holds A.
    write(repo, 'src/a.txt', 'y\n');
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /DEFERRED\s+t\b/);
    assert.doesNotMatch(r.out, /BLOCKED/);
    assert.match(r.out, /STAMPED\s+u\b/);
    assert.equal(ran(repo), '', 't did not run');
    assert.equal(readFileSync(join(repo, 'gen/a.txt'), 'utf-8'), 'A\n');
    // A named runner then rebuilds t's outputs, and u reads stale there and runs again.
    write(repo, 'src/a.txt', 'z\n');
    const c = stamp(repo, ['run', '--no-trace'], named);
    assert.equal(c.status, 0, c.out);
    assert.equal(readFileSync(join(repo, 'gen/a.txt'), 'utf-8'), 'Z\n');
  });

  test('with no runner named, a deferred task whose outputs are not the stamped or committed ones is not deferred', () => {
    // Stale, with an output edited by hand: check fails, and run runs the task.
    const edited = stale();
    write(edited, 'out/a.txt', 'by hand\n');
    const c = stamp(edited, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /STALE\s+t\b/);
    assert.match(c.out, /out\/a\.txt/);
    assert.doesNotMatch(c.out, /DEFERRED/);
    assert.doesNotMatch(stamp(edited, ['list']).out, /deferred/);
    // Missing, with an output git sees and has not committed, as a failed run leaves one.
    const half = makeRepo({ t: DEFER });
    write(half, 'out/a.txt', 'half\n');
    const h = stamp(half, ['check']);
    assert.equal(h.status, 1, h.out);
    assert.match(h.out, /MISSING\s+t\b/);
    assert.match(h.out, /out\/a\.txt/);
    // A task that reads them is BLOCKED where the deferred task fails.
    const failing = makeRepo({
      t: { ...DEFER, run: 'mkdir -p out && echo half > out/a.txt && false' },
      u: { run: 'mkdir -p gen && cp out/a.txt gen/a.txt', inputs: ['out/**'], outputs: ['gen/**'] },
    });
    assert.equal(stamp(failing, ['run', '--no-trace', 't']).status, 1);
    const r = stamp(failing, ['run', '--no-trace']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /FAILED\s+t\b/);
    assert.match(r.out, /BLOCKED\s+u\b/);
    assert.ok(!existsSync(join(failing, 'gen')));
    // A missing stamp whose committed outputs are as committed stays deferred.
    const committed = makeRepo({ t: DEFER }, { 'out/a.txt': 'old\n' });
    assert.equal(stamp(committed, ['check']).status, 0);
  });

  test('with no runner named, a rename of an output out of its globs is not deferred', () => {
    const repo = makeRepo({ t: DEFER }, { 'out/a.txt': 'old\n' });
    git(repo, 'mv', 'out/a.txt', 'other.txt');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /MISSING\s+t\b/);
    assert.match(c.out, /out\/a\.txt/);
  });

  test("with no runner named, narrowing a deferred task's outputs leaves it deferred", () => {
    const repo = makeRepo({ t: { ...DEFER, run: `${DEFER.run} && mkdir -p out/tmp && echo x > out/tmp/x.txt` } });
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamp');
    config(repo, { t: { ...DEFER, outputs: ['out/**', '!out/tmp/**'] } });
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /DEFERRED\s+t\b/);
  });

  test('a deferred task that was fresh and goes stale in the run is deferred, not UNSTABLE', () => {
    const tasks = { t: { ...DEFER, inputs: ['mid/**'] }, w: { run: 'mkdir -p mid && cp src/b.txt mid/b.txt', inputs: ['src/**'], outputs: ['mid/**'] } };
    const repo = makeRepo(tasks);
    assert.equal(stamp(repo, ['run', '--no-trace', 'w', 't']).status, 0);
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamps');
    write(repo, 'src/b.txt', 'changed\n');
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /DEFERRED\s+t\b/);
    assert.doesNotMatch(r.out, /UNSTABLE/);
  });

  test('with no runner named, run with no task named does not rerun a fresh deferred task for --force', () => {
    const repo = makeRepo({ t: DEFER });
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    rmSync(join(repo, 'log.txt'));
    const r = stamp(repo, ['run', '--no-trace', '--force']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /DEFERRED\s+t\b/);
    assert.equal(ran(repo), '');
    assert.equal(stamp(repo, ['run', '--no-trace', '--force', 't']).status, 0);
    assert.equal(ran(repo), 'ran\n');
  });

  test('with no runner named, a run that can trace does not rerun a fresh untraced deferred task with no task named', { skip: !straceAvailable() && 'strace is absent or cannot trace here' }, () => {
    const repo = makeRepo({ t: DEFER });
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    rmSync(join(repo, 'log.txt'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /DEFERRED\s+t\b/);
    assert.equal(ran(repo), '');
    assert.equal(stampOf(repo, 't').traced, false);
  });

  test('a deferred task run skipped is not run again when a later task writes its inputs', () => {
    const repo = makeRepo({ t: { ...DEFER, inputs: ['src/**', 'mid/**'] }, w: { run: 'mkdir -p mid && cp src/b.txt mid/b.txt', inputs: ['src/**'], outputs: ['mid/**'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.out.match(/DEFERRED\s+t\b/g).length, 1, r.out);
    assert.doesNotMatch(r.out, /ran before a task/);
  });

  test('with a runner named, check fails on a missing and a stale deferred task, and run runs it', () => {
    for (const repo of [makeRepo({ t: DEFER }), stale()]) {
      const c = stamp(repo, ['check'], named);
      assert.equal(c.status, 1, c.out);
      assert.match(c.out, /(MISSING|STALE)\s+t\b/);
      assert.doesNotMatch(c.out, /DEFERRED/);
      const r = stamp(repo, ['run', '--no-trace'], named);
      assert.equal(r.status, 0, r.out);
      assert.equal(ran(repo), 'ran\n');
      assert.equal(stampOf(repo, 't').runner, 'ci');
    }
  });

  test('list prints deferred for a missing and a stale deferred task where no runner is named', () => {
    for (const repo of [makeRepo({ t: DEFER }), stale()]) {
      assert.match(stamp(repo, ['list']).out, /^deferred\s+t\b/m);
      assert.doesNotMatch(stamp(repo, ['list'], named).out, /deferred/);
    }
  });

  for (const value of ['require', undefined]) {
    test(`a task ${value ? 'whose "local" is require' : 'with no "local" key'} fails check and runs, with no runner named`, () => {
      const task = value ? { ...DEFER, local: value } : (({ local, ...rest }) => rest)(DEFER);
      const repo = makeRepo({ t: task });
      const c = stamp(repo, ['check']);
      assert.equal(c.status, 1, c.out);
      assert.match(c.out, /MISSING\s+t\b/);
      assert.match(stamp(repo, ['list']).out, /^missing\s+t\b/m);
      const r = stamp(repo, ['run', '--no-trace']);
      assert.equal(r.status, 0, r.out);
      assert.equal(ran(repo), 'ran\n');
    });
  }

  test("changing a task's local value leaves its stamp fresh", () => {
    const repo = makeRepo({ t: DEFER });
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    for (const value of ['require', undefined, 'defer']) {
      config(repo, { t: { ...DEFER, local: value } });
      const r = stamp(repo, ['check']);
      assert.equal(r.status, 0, `${value}: ${r.out}`);
      assert.match(r.out, /fresh\s+t\b/);
    }
  });

  for (const value of ['skip', 'Defer', true, 1, null]) {
    test(`a local value of ${JSON.stringify(value)} exits 2 and names the task and the key`, () => {
      const repo = makeRepo({ t: { ...PASS, local: value } });
      for (const args of [['run', '--no-trace'], ['check'], ['list']]) {
        const r = stamp(repo, args);
        assert.equal(r.status, 2, r.out);
        assert.match(r.out, /task "t"/);
        assert.match(r.out, /"local"/);
      }
    });
  }
});

// A task that runs strace or a debugger itself cannot run under the trace `run` puts on it,
// since Linux gives a process one tracer. Its config says so with "untraceable": true.
describe('stamp.mjs: a task its config says cannot run under a trace', () => {
  // The task fails when something traces it, as a task that runs strace itself does.
  const NOT_TRACED = { run: "cat src/a.txt && grep -Eq '^TracerPid:[[:space:]]+0$' /proc/self/status", inputs: ['src/**'], untraceable: true };
  const noProc = existsSync('/proc/self/status') ? false : 'no /proc here';

  for (const args of [['run'], ['run', '--strict']]) {
    test(`${args.join(' ')} stamps it with no trace, and the stamp says why`, { skip: noProc }, () => {
      const repo = makeRepo({ t: NOT_TRACED });
      const r = stamp(repo, args);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /STAMPED\s+t .*untraced, as its config says it cannot be traced/);
      const s = stampOf(repo, 't');
      assert.equal(s.traced, false);
      assert.equal(s.untraceable, true);
    });
  }

  test('check --require-traced passes its stamp, and check marks it', () => {
    const repo = makeRepo({ t: { ...PASS, untraceable: true } });
    stamp(repo, ['run']);
    for (const args of [['check'], ['check', '--require-traced']]) {
      const r = stamp(repo, args);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /fresh\s+t .*UNTRACEABLE: no trace checked its inputs/);
    }
    assert.match(stamp(repo, ['list']).out, /fresh\s+t .*untraceable/);
  });

  test('taking the key out of the config makes the stamp stale', () => {
    const repo = makeRepo({ t: { ...PASS, untraceable: true } });
    stamp(repo, ['run']);
    config(repo, { t: PASS });
    const r = stamp(repo, ['check', '--require-traced']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /STALE\s+t/);
  });

  test('a task without the key, stamped with --no-trace, is still refused, and is not marked', () => {
    const repo = makeRepo({ t: PASS, u: { ...PASS, untraceable: true } });
    stamp(repo, ['run', '--no-trace']);
    const r = stamp(repo, ['check', '--require-traced']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNTRACED\s+t/);
    assert.match(r.out, /fresh\s+u .*UNTRACEABLE/);
    assert.doesNotMatch(stamp(repo, ['check']).out, /fresh\s+t .*UNTRACEABLE/);
  });

  test('a stamp that does not say why it is untraced is refused, though the config has the key', () => {
    const repo = makeRepo({ t: { ...PASS, untraceable: true } });
    stamp(repo, ['run']);
    const s = stampOf(repo, 't');
    delete s.untraceable;
    write(repo, '.stamps/t.json', JSON.stringify(s));
    const r = stamp(repo, ['check', '--require-traced']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNTRACED\s+t/);
  });

  test('"untraceable": false leaves the hash as it is without the key', async () => {
    const { snapshot } = await lib();
    const repo = makeRepo({ t: PASS });
    assert.equal(snapshot(repo, { ...PASS, untraceable: false }, {}).inputHash, snapshot(repo, PASS, {}).inputHash);
  });

  test('a named runner reruns its stamp, still with no trace', { skip: noProc }, () => {
    const repo = makeRepo({ t: NOT_TRACED });
    stamp(repo, ['run']);
    const r = stamp(repo, ['run', '--strict'], { STAMP_RUNNER: 'ci' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /RUN\s+t/);
    assert.equal(stampOf(repo, 't').runner, 'ci');
    assert.equal(stampOf(repo, 't').traced, false);
  });
});

/**
 * A tree as scanTree gives one, built from names: a string is a file, a name ending in "/" is a
 * folder, and [name, text] is a link. The folders above each name are added.
 */
const tree = (...names) => {
  const t = new Map();
  const add = (rel, entry) => {
    for (let d = dirname(rel); d !== '.'; d = dirname(d)) if (!t.has(d)) t.set(d, { kind: 'd' });
    t.set(rel, entry);
  };
  for (const n of names) {
    if (Array.isArray(n)) add(n[0], { kind: 'l', link: n[1] });
    else if (n.endsWith('/')) add(n.slice(0, -1), { kind: 'd' });
    else add(n, { kind: 'f' });
  }
  return t;
};

describe('stamp.mjs: the trace parser', () => {
  const ROOT = '/repo';
  const parse = async (before, ...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, before);
  const open = (pid, path, flags = 'O_RDONLY|O_CLOEXEC', result = `3<${ROOT}/${path}>`) =>
    `${pid} openat(AT_FDCWD<${ROOT}>, "${path}", ${flags}) = ${result}`;
  const ENOENT = '-1 ENOENT (No such file or directory)';

  test('a read-only open of a file from before the run is a read', async () => {
    const t = await parse(tree('src/a.txt'), open(100, 'src/a.txt'));
    assert.deepEqual([...t.reads], ['src/a.txt']);
    assert.equal(t.refused, null);
  });

  test('a file the task makes is its own, and a read of it is no read', async () => {
    const t = await parse(tree('src/a.txt'), open(100, 'out.txt', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open(100, 'out.txt'));
    assert.deepEqual([...t.writes], ['out.txt']);
    assert.deepEqual([...t.reads], []);
    assert.equal(t.refused, null);
  });

  test('the file read is the one strace prints for the descriptor, whatever name the call gave', async () => {
    const before = tree('shared/x', ['build/out', '../shared']);
    const t = await parse(before, open(100, 'build/out/x', 'O_RDONLY', `3<${ROOT}/shared/x>`));
    assert.deepEqual([...t.reads].sort(), ['build/out', 'shared/x']);
    assert.equal(t.refused, null);
  });

  test('an ENOENT from an open or a stat call is a probe', async () => {
    const t = await parse(
      tree('src/a.txt'),
      open(100, 'missing.cfg', 'O_RDONLY', ENOENT),
      `100 newfstatat(AT_FDCWD<${ROOT}>, "probe.json", 0x7ffc1, 0) = ${ENOENT}`,
      `100 access("${ROOT}/other.rc", R_OK) = ${ENOENT}`,
    );
    assert.deepEqual([...t.probes].sort(), ['missing.cfg', 'other.rc', 'probe.json']);
    assert.deepEqual([...t.reads], []);
  });

  test('a path probed while absent and then made by the task is no probe', async () => {
    const t = await parse(
      tree('build/'),
      `100 newfstatat(AT_FDCWD<${ROOT}>, "build/src", 0x7ffc1, 0) = ${ENOENT}`,
      `101 symlinkat("../shared", AT_FDCWD<${ROOT}>, "build/src") = 0`,
      `100 newfstatat(AT_FDCWD<${ROOT}>, "tmp/d2", 0x7ffc1, 0) = ${ENOENT}`,
      `100 mkdirat(AT_FDCWD<${ROOT}>, "tmp/d2", 0777) = 0`,
    );
    assert.deepEqual([...t.probes], []);
    assert.deepEqual([...t.writes].sort(), ['build/src', 'tmp/d2']);
  });

  test('an unfinished call and its resumed line join into one call', async () => {
    const t = await parse(
      tree('src/a.txt', 'src/b.txt'),
      `101 openat(AT_FDCWD<${ROOT}>, "src/b.txt", O_RDONLY <unfinished ...>`,
      open(100, 'src/a.txt'),
      `101 <... openat resumed>) = 4<${ROOT}/src/b.txt>`,
    );
    assert.deepEqual([...t.reads].sort(), ['src/a.txt', 'src/b.txt']);
  });

  test('where strace prints no path for the descriptor, the path is walked from the directory it prints for AT_FDCWD', async () => {
    const t = await parse(tree('src/a.txt', 'sub/'), `100 openat(AT_FDCWD<${ROOT}/sub>, "../src/a.txt", O_RDONLY) = 3`);
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('with no directory printed, it resolves against a preceding chdir, which a forked child inherits', async () => {
    const t = await parse(
      tree('sub/c.txt', 'sub/d.txt'),
      `100 chdir("${ROOT}/sub") = 0`,
      '100 open("c.txt", O_RDONLY) = 3',
      '100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD) = 200',
      '200 open("d.txt", O_RDONLY) = 3',
    );
    assert.deepEqual([...t.reads].sort(), ['sub/c.txt', 'sub/d.txt']);
  });

  test('the directory strace prints for AT_FDCWD is where the process is, whatever chdir was read before', async () => {
    const t = await parse(
      tree('sub/c.txt', 'other/c.txt'),
      `100 chdir("${ROOT}/sub") = 0`,
      `100 newfstatat(AT_FDCWD<${ROOT}/other>, "c.txt", {st_mode=S_IFREG|0644, st_size=2, ...}, 0) = 0`,
      '100 open("c.txt", O_RDONLY) = 3',
    );
    assert.deepEqual([...t.reads], ['other/c.txt']);
  });

  test('a successful execve of a repo file is a read', async () => {
    const t = await parse(tree('bin/tool'), `100 execve("${ROOT}/bin/tool", ["tool"], 0x7ffd /* 5 vars */) = 0`);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('paths outside the repo and under .git/ or .stamps/ are ignored, and an open of a directory is no read', async () => {
    const t = await parse(
      tree('src/a.txt'),
      `100 openat(AT_FDCWD<${ROOT}>, "/etc/passwd", O_RDONLY) = 3</etc/passwd>`,
      open(100, '.git/HEAD'),
      open(100, '.stamps/t.json'),
      open(100, 'src', 'O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY'),
      open(100, 'src', 'O_RDONLY'),
    );
    assert.deepEqual([...t.reads], []);
    assert.equal(t.external, 1);
    assert.equal(t.refused, null);
  });

  test('a read-write open of a file from before the run is a read, and one that makes a file is not', async () => {
    const t = await parse(
      tree('secret.cfg', 'old.db'),
      open(100, 'secret.cfg', 'O_RDWR|O_CLOEXEC'),
      open(100, 'old.db', 'O_RDWR|O_CREAT|O_CLOEXEC, 0644'),
      open(100, 'new.db', 'O_RDWR|O_CREAT|O_CLOEXEC, 0644'),
      open(100, 'excl.txt', 'O_RDWR|O_CREAT|O_EXCL, 0600'),
      open(100, 'log.txt', 'O_WRONLY|O_CREAT|O_APPEND, 0644'),
    );
    assert.deepEqual([...t.reads].sort(), ['old.db', 'secret.cfg']);
    assert.deepEqual([...t.writes].sort(), ['excl.txt', 'log.txt', 'new.db']);
    assert.equal(t.refused, null);
  });

  test('a name strace prints with escapes is decoded, in the path, the directory and the descriptor', async () => {
    const before = tree('src/café.txt', 'déjà/vu.txt', 'a"b\\c\tx', 'a>b/i.txt');
    const t = await parse(
      before,
      `100 openat(AT_FDCWD<${ROOT}>, "src/caf\\303\\251.txt", O_RDONLY) = 3`,
      `100 openat(AT_FDCWD<${ROOT}/d\\303\\251j\\303\\240>, "vu.txt", O_RDONLY) = 3<${ROOT}/d\\303\\251j\\303\\240/vu.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "a\\\"b\\\\c\\tx", O_RDONLY) = 3`,
      `100 openat(AT_FDCWD<${ROOT}>, "a>b/i.txt", O_RDONLY) = 3<${ROOT}/a\\76b/i.txt>`,
    );
    assert.deepEqual([...t.reads].sort(), ['a"b\\c\tx', 'a>b/i.txt', 'déjà/vu.txt', 'src/café.txt']);
    assert.equal(t.refused, null);
  });

  test('a file the task wrote and renamed is its own output under the new name', async () => {
    const t = await parse(
      tree('src/a.txt'),
      open(100, 'out/r.tmp', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
      `100 renameat2(AT_FDCWD<${ROOT}>, "out/r.tmp", AT_FDCWD<${ROOT}>, "out/r.json", RENAME_NOREPLACE) = 0`,
      open(100, 'out/r.json'),
      open(100, 'out/s.tmp', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
      `100 rename("out/s.tmp", "out/s.json") = 0`,
      open(100, 'out/s.json'),
    );
    assert.deepEqual([...t.reads], []);
    assert.ok(t.writes.has('out/r.json') && t.writes.has('out/s.json'));
    assert.equal(t.refused, null);
  });

  test('an O_TMPFILE open of a folder reads nothing', async () => {
    const t = await parse(
      tree('tmp/'),
      open(100, 'tmp', 'O_RDWR|O_EXCL|O_NOFOLLOW|O_CLOEXEC|O_TMPFILE, 0600', `7<${ROOT}/tmp/#719 (deleted)>`),
      open(100, 'gone', 'O_RDWR|O_CLOEXEC|O_TMPFILE, 0600', ENOENT),
    );
    assert.deepEqual([...t.reads], []);
    assert.deepEqual([...t.probes], []);
    assert.equal(t.refused, null);
  });

  test("a bracket or a comma in a descriptor's folder name does not split the arguments", async () => {
    const t = await parse(
      tree('odd(dir/f.txt', 'x]y/g.txt', 'a,b{/h.txt', 'a>b/i.txt'),
      `100 openat(3<${ROOT}/odd(dir>, "f.txt", O_RDONLY|O_CLOEXEC) = 4<${ROOT}/odd(dir/f.txt>`,
      `100 openat(3<${ROOT}/x]y>, "g.txt", O_RDONLY) = 4`,
      `100 openat(3<${ROOT}/a,b{>, "h.txt", O_RDONLY) = 4`,
      `100 openat(3<${ROOT}/a\\76b>, "i.txt", O_RDONLY) = 4`,
    );
    assert.deepEqual([...t.reads].sort(), ['a,b{/h.txt', 'a>b/i.txt', 'odd(dir/f.txt', 'x]y/g.txt']);
  });

  test('a path whose name holds a flag is read by its flags argument alone', async () => {
    const t = await parse(
      tree('docs/O_TMPFILE.md', 'docs/O_WRONLY.md', 'docs/O_TRUNC.md'),
      '100 openat(AT_FDCWD</repo>, "docs/O_TMPFILE.md", O_RDONLY) = 3',
      '100 open("/repo/docs/O_WRONLY.md", O_RDONLY) = 3',
      '100 openat2(AT_FDCWD</repo>, "docs/O_TRUNC.md", {flags=O_RDONLY|O_CLOEXEC, mode=0, resolve=0}, 24) = 3',
    );
    assert.deepEqual([...t.reads].sort(), ['docs/O_TMPFILE.md', 'docs/O_TRUNC.md', 'docs/O_WRONLY.md']);
    assert.deepEqual([...t.writes], []);
    assert.equal(t.refused, null);
  });

  test('a file reached through a path outside the repo is a read, and is not refused', async () => {
    const t = await parse(
      tree('src/a.txt'),
      `100 openat(AT_FDCWD<${ROOT}>, "/proc/self/fd/3", O_RDONLY) = 4<${ROOT}/src/a.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "/elsewhere/link/a.txt", O_RDONLY) = 4<${ROOT}/src/a.txt>`,
    );
    assert.deepEqual([...t.reads], ['src/a.txt']);
    assert.equal(t.refused, null);
  });
});

describe('stamp.mjs: the trace parser walks links over the tree from before the run', () => {
  const ROOT = '/repo';
  const BEFORE = tree('shared/fonts/a.txt', 'shared/app.js', 'shared/a.txt', 'web/a.txt', ['web/fonts', '../shared/fonts'], ['web/app.js', '../shared/app.js'], ['web/etc', '/etc']);
  const parse = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE);
  const ENOENT = '-1 ENOENT (No such file or directory)';

  test('a read through a linked folder or file is a read of the link and of the file it reaches', async () => {
    const t = await parse(
      `100 openat(AT_FDCWD<${ROOT}>, "web/fonts/a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`,
      `100 openat(AT_FDCWD<${ROOT}/web>, "app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
      `100 openat(AT_FDCWD<${ROOT}>, "web/etc/hostname", O_RDONLY) = 3</etc/hostname>`,
      `100 openat(AT_FDCWD<${ROOT}>, "web/fonts/b.txt", O_RDONLY) = ${ENOENT}`,
    );
    assert.deepEqual([...t.reads].sort(), ['shared/app.js', 'shared/fonts/a.txt', 'web/app.js', 'web/etc', 'web/fonts']);
    assert.deepEqual([...t.probes], ['shared/fonts/b.txt']);
    assert.equal(t.external, 1, 'a link out of the repo reaches a file outside it, which is not a read');
    assert.equal(t.refused, null);
  });

  test('a chdir, an open of a folder and a readlink that cross a linked folder each read the link', async () => {
    const crossings = {
      chdir: [`100 chdir("${ROOT}/web/fonts") = 0`, `100 open("a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`],
      folder: [`100 openat(AT_FDCWD<${ROOT}>, "web/fonts", O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY) = 3<${ROOT}/shared/fonts>`],
      readlink: [`100 readlink("${ROOT}/web/fonts", "../shared/fonts", 4096) = 15`],
      readlinkat: [`100 readlinkat(AT_FDCWD<${ROOT}/web>, "fonts", "../shared/fonts", 4096) = 15`],
    };
    for (const [name, lines] of Object.entries(crossings)) {
      const t = await parse(...lines);
      assert.ok(t.reads.has('web/fonts'), `${name}: ${[...t.reads]}`);
      assert.equal(t.refused, null, name);
    }
    const afterChdir = await parse(...crossings.chdir);
    assert.deepEqual([...afterChdir.reads].sort(), ['shared/fonts/a.txt', 'web/fonts']);
  });

  test('a `..` after a linked folder leads out of the folder the link reaches', async () => {
    const t = await parse(`100 openat(AT_FDCWD<${ROOT}>, "web/fonts/../a.txt", O_RDONLY) = 3<${ROOT}/shared/a.txt>`);
    assert.deepEqual([...t.reads].sort(), ['shared/a.txt', 'web/fonts']);
    assert.equal(t.refused, null);
  });

  test('a link crossed to write a new file is no read, and the file is the task\'s own under its real path', async () => {
    const t = await parse(
      `100 openat(AT_FDCWD<${ROOT}>, "web/fonts/t.tmp", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/shared/fonts/t.tmp>`,
      `100 renameat2(AT_FDCWD<${ROOT}>, "web/fonts/t.tmp", AT_FDCWD<${ROOT}>, "web/fonts/gen.txt", RENAME_NOREPLACE) = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "shared/fonts/gen.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/gen.txt>`,
    );
    assert.deepEqual([...t.reads], []);
    assert.ok(t.writes.has('shared/fonts/gen.txt'));
    assert.equal(t.refused, null);
  });

  test('a stat through a link that leaves the repo is no read of the link, and an open through it is', async () => {
    const stat = await parse(`100 newfstatat(AT_FDCWD<${ROOT}>, "web/etc/.", {st_mode=S_IFDIR|0755, st_size=4096, ...}, 0) = 0`);
    assert.deepEqual([...stat.reads], []);
    const read = await parse(`100 openat(AT_FDCWD<${ROOT}>, "web/etc/hostname", O_RDONLY) = 3</etc/hostname>`);
    assert.deepEqual([...read.reads], ['web/etc']);
  });

  test('a link the task makes is followed, and is no read itself', async () => {
    const t = await parse(
      `100 mkdir("build", 0777) = 0`,
      `100 symlinkat("../shared", AT_FDCWD<${ROOT}>, "build/src") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "build/src/a.txt", O_RDONLY) = 3<${ROOT}/shared/a.txt>`,
      `100 symlink("../web/fonts", "build/f") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "build/f/a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "build/../shared/app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
    );
    assert.deepEqual([...t.reads].sort(), ['shared/a.txt', 'shared/app.js', 'shared/fonts/a.txt', 'web/fonts']);
    assert.equal(t.refused, null);
  });

  test('a link the task makes is followed under the name it has after a rename, of it or of a folder above it', async () => {
    const t = await parse(
      `100 mkdir("stage", 0777) = 0`,
      `100 symlinkat("../web/fonts", AT_FDCWD<${ROOT}>, "stage/f") = 0`,
      `100 rename("stage/f", "stage/g") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "stage/g/a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`,
      `100 rename("stage", "dist") = 0`,
      `100 linkat(AT_FDCWD<${ROOT}>, "dist/g", AT_FDCWD<${ROOT}>, "dist/h", 0) = 0`,
      `100 unlinkat(AT_FDCWD<${ROOT}>, "dist/g", 0) = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "dist/h/../app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
    );
    assert.deepEqual([...t.reads].sort(), ['shared/app.js', 'shared/fonts/a.txt', 'web/fonts']);
    assert.equal(t.refused, null);
  });

  test('a read that reached a file by a way the walk does not show gets no stamp', async () => {
    const t = await parse(
      `100 rename("/elsewhere/thing", "${ROOT}/in") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "in/a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "shared/app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
    );
    assert.equal(t.refused?.why, 'unfollowed');
    assert.equal(t.refused.path, 'shared/fonts/a.txt');
    assert.ok(!t.reads.has('shared/app.js'), 'nothing is read after the call that ends the reading');
  });

  test('a `..` after a name that came from outside the repo gets no stamp, since the name may be a link', async () => {
    const t = await parse(
      `100 rename("/elsewhere/thing", "${ROOT}/in") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "in/../shared/app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
    );
    assert.equal(t.refused?.why, 'unfollowed');
  });
});

describe('stamp.mjs: the trace parser ends at the first call that changes what was there before the run', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', 'src/b.txt', 'empty/', 'shared/x', ['lnk', 'shared/x'], 'tmp/t1', 'tmp/sub/t2');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const open = (path, flags = 'O_RDONLY', at = path) => `100 openat(AT_FDCWD<${ROOT}>, "${path}", ${flags}) = 3<${ROOT}/${at}>`;
  const mv = (from, to, flags = '0') => `100 renameat2(AT_FDCWD<${ROOT}>, "${from}", AT_FDCWD<${ROOT}>, "${to}", ${flags}) = 0`;

  const breaks = {
    'removes a file': [`100 unlinkat(AT_FDCWD<${ROOT}>, "src/a.txt", 0) = 0`, { why: 'removed', path: 'src/a.txt', call: 'unlinkat' }],
    'removes a link': [`100 unlink("lnk") = 0`, { why: 'removed', path: 'lnk', call: 'unlink' }],
    'removes a folder': [`100 rmdir("${ROOT}/empty") = 0`, { why: 'removed', path: 'empty', call: 'rmdir' }],
    'renames a file': [mv('src/a.txt', 'n1'), { why: 'renamed', path: 'src/a.txt', call: 'renameat2' }],
    'renames a folder': [`100 rename("src", "lib") = 0`, { why: 'renamed', path: 'src', call: 'rename' }],
    'renames a file out of the repo': [`100 rename("src/a.txt", "/elsewhere/a") = 0`, { why: 'renamed', path: 'src/a.txt', call: 'rename' }],
    'renames a file of its own onto one': [mv('n1', 'src/a.txt'), { why: 'replaced', path: 'src/a.txt', call: 'renameat2' }],
    'swaps one with a file of its own': [mv('n1', 'src/a.txt', 'RENAME_EXCHANGE'), { why: 'renamed', path: 'src/a.txt', call: 'renameat2' }],
    'makes a hard link to one': [`100 linkat(AT_FDCWD<${ROOT}>, "src/a.txt", AT_FDCWD<${ROOT}>, "n1", 0) = 0`, { why: 'hard linked', path: 'src/a.txt', call: 'linkat' }],
    'opens one to write': [open('src/a.txt', 'O_WRONLY|O_APPEND'), { why: 'wrote', path: 'src/a.txt', call: 'openat' }],
    'truncates one': [open('src/a.txt', 'O_RDWR|O_TRUNC'), { why: 'wrote', path: 'src/a.txt', call: 'openat' }],
    'writes one through a link': [open('lnk', 'O_WRONLY|O_CREAT|O_TRUNC, 0666', 'shared/x'), { why: 'wrote', path: 'shared/x', call: 'openat' }],
  };
  for (const [name, [line, want]] of Object.entries(breaks)) {
    test(`a task that ${name} from before the run is refused, and the call and the path are named`, async () => {
      const t = await parse([open('src/b.txt'), line, open('tmp/t1')]);
      assert.deepEqual({ why: t.refused?.why, path: t.refused?.path, call: t.refused?.call }, want);
      assert.deepEqual([...t.reads], ['src/b.txt'], 'the calls before it are read, and none after');
    });
  }

  test('a call that fails changes nothing, and neither does a rename of a name onto itself', async () => {
    const t = await parse([
      `100 unlinkat(AT_FDCWD<${ROOT}>, "src", 0) = -1 EISDIR (Is a directory)`,
      `100 rename("src/a.txt", "nowhere/a") = -1 ENOENT (No such file or directory)`,
      `100 openat(AT_FDCWD<${ROOT}>, "src", O_WRONLY|O_CREAT|O_TRUNC, 0666) = -1 EISDIR (Is a directory)`,
      mv('src/a.txt', 'src/a.txt'),
      mv('src/a.txt', 'src/a.txt', 'RENAME_EXCHANGE'),
    ]);
    assert.equal(t.refused, null);
  });

  test('a task may make, rename and remove names of its own anywhere, and write under .git and .stamps', async () => {
    const t = await parse([
      `100 mkdir("src/gen", 0777) = 0`,
      open('src/gen/x.tmp', 'O_WRONLY|O_CREAT|O_EXCL, 0666'),
      mv('src/gen/x.tmp', 'src/gen/x'),
      `100 linkat(AT_FDCWD<${ROOT}>, "src/gen/x", AT_FDCWD<${ROOT}>, "src/gen/y", 0) = 0`,
      open('src/gen/x', 'O_WRONLY|O_TRUNC'),
      `100 unlink("src/gen/y") = 0`,
      mv('src/gen', 'src/gen2'),
      open('.git/index.lock', 'O_RDWR|O_CREAT|O_EXCL, 0666'),
      mv('.git/index.lock', '.git/index'),
      open('.stamps/t.json', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
    ]);
    assert.equal(t.refused, null);
  });

  test('inside what a scratch glob matches a task may remove, rename and write what was there before', async () => {
    const t = await parse(
      [
        open('tmp/t1', 'O_WRONLY|O_TRUNC'),
        mv('tmp/t1', 'tmp/t3'),
        `100 unlinkat(AT_FDCWD<${ROOT}/tmp/sub>, "t2", 0) = 0`,
        `100 unlinkat(AT_FDCWD<${ROOT}>, "tmp/sub", AT_REMOVEDIR) = 0`,
        `100 unlinkat(AT_FDCWD<${ROOT}/tmp>, "t3", 0) = 0`,
        `100 rmdir("tmp") = 0`,
        `100 mkdir("tmp", 0777) = 0`,
      ],
      { scratch: ['tmp/**'] },
    );
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], []);
  });

  test('a rename or a hard link from inside scratch to outside it is refused', async () => {
    const out = {
      'a rename out of scratch': mv('tmp/t1', 'n1'),
      'a swap with a name outside scratch': mv('n1', 'tmp/t1', 'RENAME_EXCHANGE'),
      'a hard link out of scratch': `100 link("tmp/t1", "n1") = 0`,
    };
    for (const [name, line] of Object.entries(out)) {
      const t = await parse([line], { scratch: ['tmp/**'] });
      assert.equal(t.refused?.why, 'moved out', name);
      assert.equal(t.refused.path, 'tmp/t1', name);
    }
    const within = await parse([mv('tmp/t1', 'tmp/t2')], { scratch: ['tmp/**'] });
    assert.equal(within.refused, null, 'a rename that stays in scratch is no way out');
  });

  test('a read under a scratch glob that held files before the run is a read of every file the glob held', async () => {
    const options = { scratch: ['tmp/**', 'cache/**', '!tmp/sub/keep'] };
    const before = tree('src/a.txt', 'tmp/t1', 'tmp/sub/t2', 'tmp/sub/keep', ['tmp/l', '../src']);
    const parseWith = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, before, options);

    const made = await parseWith(open('tmp/new', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open('tmp/new'));
    assert.deepEqual([...made.reads].sort(), ['tmp/l', 'tmp/sub/t2', 'tmp/t1'], 'even a read of a file the task made there');

    const empty = await parseWith(open('cache/new', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open('cache/new'));
    assert.deepEqual([...empty.reads], [], 'a glob that held nothing before the run reads nothing');

    const written = await parseWith(open('tmp/t1', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'));
    assert.deepEqual([...written.reads], [], 'a write alone reads nothing');

    const through = await parseWith(`100 openat(AT_FDCWD<${ROOT}>, "tmp/l/a.txt", O_RDONLY) = 3<${ROOT}/src/a.txt>`);
    assert.deepEqual([...through.reads].sort(), ['src/a.txt', 'tmp/l', 'tmp/sub/t2', 'tmp/t1'], 'a read that passes through scratch reads the glob and the file it reaches');
    assert.equal(through.refused, null);
  });

  test('a path probed under scratch is no probe', async () => {
    const t = await parse([`100 newfstatat(AT_FDCWD<${ROOT}>, "tmp/cfg", 0x7ffc1, 0) = -1 ENOENT (No such file or directory)`], { scratch: ['tmp/**'] });
    assert.deepEqual([...t.probes], []);
  });
});

describe('stamp.mjs: the trace parser knows the folder each process is in', () => {
  const ROOT = '/repo';
  const BEFORE = tree('bin/tool', 'src/a.txt', 'sub/d/f.txt', 'input.txt');
  const parse = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE);
  const exec = (pid, path) => `${pid} execve("${path}", ["${path}"], 0x7ffd1 /* 9 vars */) = 0`;

  // vfork holds the parent until the child execs, so strace prints the child's calls first.
  test('a child that changes folder and execs before its fork returns keeps its folder', async () => {
    const t = await parse(
      '100 vfork( <unfinished ...>',
      '101 chdir("bin") = 0',
      '101 execve("./tool", ["./tool"], 0x7ffd1 /* 9 vars */ <unfinished ...>',
      '100 <... vfork resumed>) = 101',
      '101 <... execve resumed>) = 0',
    );
    assert.deepEqual([...t.reads], ['bin/tool']);
    assert.equal(t.refused, null);
  });

  test('a child seen before its fork returns starts in the folder its parent was in', async () => {
    const t = await parse(
      '100 chdir("src") = 0',
      '100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD <unfinished ...>',
      '101 chdir("../bin") = 0',
      exec(101, './tool'),
      '100 <... clone resumed>, child_tidptr=0x7f1) = 101',
    );
    assert.deepEqual([...t.reads], ['bin/tool']);
    assert.equal(t.refused, null);
  });

  test('threads share one folder, so a chdir in one moves the others', async () => {
    const thread = '100 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD, child_tid=0x7f1, exit_signal=0, stack=0x7f2, stack_size=0x7fff00}, 88) = 101';
    const moved = await parse(thread, '101 chdir("sub") = 0', '100 rename("d", "d2") = 0');
    assert.deepEqual({ why: moved.refused?.why, path: moved.refused?.path }, { why: 'renamed', path: 'sub/d' });

    const own = await parse(
      '100 mkdir("work", 0777) = 0',
      thread,
      '100 chdir("work") = 0',
      `100 openat(AT_FDCWD<${ROOT}/work>, "input.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/work/input.txt>`,
      '101 unlink("input.txt") = 0',
    );
    assert.equal(own.refused, null, 'the file removed is the one in the folder the thread is in');
  });

  test('a process that forks without CLONE_FS keeps its folder when the child changes its own', async () => {
    const t = await parse('100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, child_tidptr=0x7f1) = 101', '101 chdir("sub") = 0', '100 unlink("d") = -1 ENOENT (No such file or directory)', exec(100, 'bin/tool'));
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('fchdir moves a process to the folder strace prints for the descriptor', async () => {
    const t = await parse(`100 fchdir(3<${ROOT}/sub>) = 0`, '100 rename("d", "d2") = 0');
    assert.deepEqual({ why: t.refused?.why, path: t.refused?.path }, { why: 'renamed', path: 'sub/d' });
  });

  test('an exec of, or a chdir to, a repo path that was not there before and that the task did not make is refused', async () => {
    const ran = await parse(exec(100, './tool'));
    assert.deepEqual({ why: ran.refused?.why, path: ran.refused?.path, call: ran.refused?.call }, { why: 'unfollowed', path: 'tool', call: 'execve' });
    const went = await parse('100 chdir("nowhere") = 0');
    assert.deepEqual({ why: went.refused?.why, path: went.refused?.path }, { why: 'unfollowed', path: 'nowhere' });

    const made = await parse(
      '100 mkdir("out", 0777) = 0',
      `100 openat(AT_FDCWD<${ROOT}>, "out/gen", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3<${ROOT}/out/gen>`,
      '100 rename("out", "out2") = 0',
      '100 chdir("out2") = 0',
      exec(100, './gen'),
      `100 mknodat(AT_FDCWD<${ROOT}/out2>, "pipe", S_IFIFO|0644) = 0`,
      exec(100, '/usr/bin/true'),
    );
    assert.equal(made.refused, null, 'a file the task made, under a folder it made and renamed, is its own');
  });
});

describe('stamp.mjs: the trace parser follows links under scratch', () => {
  const ROOT = '/repo';
  const BEFORE = tree('bin/tool', 'src/a.txt', 'sub/d/f.txt', ['lnk', 'src'], 'dist/old', ['dist/to-src', '../src']);
  const options = { scratch: ['dist/**'] };
  const parse = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const exec = (path) => `100 execve("${path}", ["${path}"], 0x7ffd1 /* 9 vars */) = 0`;
  const open = (path, at) => `100 openat(AT_FDCWD<${ROOT}>, "${path}", O_RDONLY) = 3<${ROOT}/${at}>`;

  test('a path that goes into scratch and back out by ".." reads what it reaches', async () => {
    const ran = await parse(exec('./dist/../bin/tool'));
    assert.deepEqual([...ran.reads], ['bin/tool']);
    const read = await parse(open('dist/../lnk/a.txt', 'src/a.txt'));
    assert.deepEqual([...read.reads].sort(), ['lnk', 'src/a.txt']);
    assert.equal(read.refused, null);
  });

  test('a rename given by a path through scratch is a rename of what the path reaches', async () => {
    const t = await parse('100 rename("dist/../sub/d", "dist/../sub/d2") = 0');
    assert.deepEqual({ why: t.refused?.why, path: t.refused?.path }, { why: 'renamed', path: 'sub/d' });
  });

  test('a link the task makes under scratch is followed', async () => {
    const t = await parse(`100 symlinkat("../bin/tool", AT_FDCWD<${ROOT}>, "dist/tool") = 0`, exec('./dist/tool'));
    assert.deepEqual([...t.reads].sort(), ['bin/tool', 'dist/old', 'dist/to-src']);
    assert.equal(t.refused, null);
  });

  test('a link under scratch from before the run is followed, and still after the task renames it', async () => {
    const first = await parse(open('dist/to-src/a.txt', 'src/a.txt'));
    assert.deepEqual([...first.reads].sort(), ['dist/old', 'dist/to-src', 'src/a.txt'], 'crossing a link under scratch reads the glob, since the link may be from before the run');
    assert.equal(first.refused, null);

    const moved = await parse('100 rename("dist/to-src", "dist/s2") = 0', open('dist/s2/a.txt', 'src/a.txt'), open('dist/to-src/a.txt', 'src/a.txt'));
    assert.deepEqual([...moved.reads].sort(), ['dist/old', 'dist/to-src', 'src/a.txt']);
    assert.equal(moved.refused?.why, 'unfollowed', 'the old name leads nowhere now, so a read by it is not one the trace shows');
  });

  test('a link the task removes under scratch is not followed after', async () => {
    const t = await parse('100 unlink("dist/to-src") = 0', '100 mkdir("dist/to-src", 0777) = 0', `100 openat(AT_FDCWD<${ROOT}>, "dist/to-src/n", O_WRONLY|O_CREAT, 0666) = 3<${ROOT}/dist/to-src/n>`);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], []);
  });
});

describe('stamp.mjs: the trace parser, on calls and names it once read wrongly', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', ['lnk', 'src/a.txt'], 'tmp/t1');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);

  test('an open of a link itself, with O_NOFOLLOW, is a read of the link', async () => {
    const t = await parse([`100 openat(AT_FDCWD<${ROOT}>, "lnk", O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_PATH) = 3<${ROOT}/lnk>`]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['lnk']);
  });

  test('a link made under a folder the task made outside the repo and moved in is followed', async () => {
    const t = await parse([
      '100 mkdir("/elsewhere/pkg", 0777) = 0',
      `100 rename("/elsewhere/pkg", "${ROOT}/n_pkg") = 0`,
      `100 symlinkat("../src/a.txt", AT_FDCWD<${ROOT}>, "n_pkg/l") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "n_pkg/l", O_RDONLY) = 3<${ROOT}/src/a.txt>`,
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('a folder or a file the task made outside the repo is no link once it moves in', async () => {
    const moved = `100 rename("/elsewhere/pkg", "${ROOT}/n_pkg") = 0`;
    const dots = `100 openat(AT_FDCWD<${ROOT}>, "n_pkg/sub/../x.h", O_RDONLY) = 3<${ROOT}/n_pkg/x.h>`;
    const own = await parse(['100 mkdir("/elsewhere/pkg", 0777) = 0', moved, dots, '100 chdir("n_pkg") = 0']);
    assert.equal(own.refused, null);
    const file = await parse([
      '100 openat(AT_FDCWD</elsewhere>, "tool.tmp", O_WRONLY|O_CREAT|O_EXCL, 0700) = 3</elsewhere/tool.tmp>',
      `100 rename("/elsewhere/tool.tmp", "${ROOT}/tool") = 0`,
      `100 execve("${ROOT}/tool", ["./tool"], 0x7ffd1 /* 9 vars */) = 0`,
    ]);
    assert.equal(file.refused, null);

    // One the trace did not show being made may be a link, and no call says where it leads.
    const unknown = await parse([moved, dots]);
    assert.equal(unknown.refused?.why, 'unfollowed');
    const blind = await parse([moved, '100 execve("n_pkg/tool", ["tool"], 0x7ffd1 /* 9 vars */) = 0']);
    assert.equal(blind.refused?.why, 'unfollowed');
  });

  test('a rename or a hard link out of .git or .stamps is allowed, since nothing read there counts', async () => {
    const t = await parse([
      `100 link(".git/objects/aa/bb", "/elsewhere/clone/.git/objects/aa/bb") = 0`,
      `100 rename(".git/x", "n1") = 0`,
      `100 rename(".stamps/t.json", "n2") = 0`,
    ]);
    assert.equal(t.refused, null);
  });

  test('a scratch glob takes a folder only when it takes everything under it', async () => {
    const { scratchOf } = await lib();
    assert.equal(scratchOf(['tmp/**']).has('tmp'), true);
    assert.equal(scratchOf(['tmp/*']).has('tmp'), false);
    assert.equal(scratchOf(['tmp/*']).has('tmp/t1'), true);
    assert.equal(scratchOf(['**/__pycache__/**']).has('pkg/__pycache__'), true);
    assert.equal(scratchOf(['dist/**/*.js']).has('dist'), false);
  });

  test('a folder that held something the scratch globs leave out is not scratch', async () => {
    const { scratchOf, parseTrace } = await lib();
    const kept = tree('dist/keep/f.txt', 'dist/o.js');
    const not = scratchOf(['dist/**', '!dist/keep/**'], kept);
    assert.deepEqual(['dist', 'dist/keep', 'dist/keep/f.txt', 'dist/o.js', 'dist/new'].map((f) => not.has(f)), [false, false, false, true, true]);
    const shallow = scratchOf(['build/*/*', 'tmp/**'], tree('build/top.txt', 'build/a/b'));
    assert.deepEqual(['build', 'build/a', 'build/a/b'].map((f) => shallow.has(f)), [false, false, true]);

    const t = parseTrace(`100 rename("dist/keep", "dist/k2") = 0`, ROOT, kept, { scratch: ['dist/**', '!dist/keep/**'] });
    assert.deepEqual(t.refused, { why: 'renamed', path: 'dist/keep', call: 'rename' });
  });

  test('a read of a repo name that was not there before the run, and that no call made, is not followed', async () => {
    const open = (p, flags = 'O_RDONLY') => `100 openat(AT_FDCWD<${ROOT}>, "${p}", ${flags}) = 3<${ROOT}/${p}>`;
    // A rename by a path the walk cannot place in the repo is not seen.
    const unseen = '100 rename("/elsewhere/alias/src", "/elsewhere/alias/s2") = 0';
    const file = await parse([unseen, open('s2/a.txt')]);
    assert.deepEqual(file.refused, { why: 'unfollowed', path: 's2/a.txt', call: 'openat' });
    const folder = await parse([unseen, open('s2', 'O_RDONLY|O_DIRECTORY')]);
    assert.equal(folder.refused?.why, 'unfollowed');
    const link = await parse([unseen, `100 readlink("s2/l", "x", 4096) = 1`]);
    assert.equal(link.refused?.why, 'unfollowed');

    // What the task made is its own, under a folder it made too, and with an open that may make it.
    const own = await parse(['100 mkdir("n", 0777) = 0', open('n/x', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open('n/x'), open('n', 'O_RDONLY|O_DIRECTORY'), open('db', 'O_RDWR|O_CREAT, 0644')]);
    assert.equal(own.refused, null);
    assert.deepEqual([...own.reads], []);
  });

  test('a descriptor strace marks as deleted is read as the path it prints', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, "n.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/n.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "n.txt", O_RDONLY) = 4<${ROOT}/n.txt>(deleted)`,
      `100 openat(5<${ROOT}/src>(deleted), "a.txt", O_RDONLY) = 6<${ROOT}/src/a.txt>(deleted)`,
      `100 fchdir(5<${ROOT}/src>(deleted)) = 0`,
      '100 execve("./a.txt", ["a"], 0x7ffd1 /* 9 vars */) = 0',
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test("a path through a process's folder under /proc starts from the folder the process is in", async () => {
    const moved = await parse([`100 rename("/proc/self/cwd/src", "/proc/self/cwd/s2") = 0`]);
    assert.deepEqual(moved.refused, { why: 'renamed', path: 'src', call: 'rename' });
    const ran = await parse([
      '100 chdir("src") = 0',
      '100 execve("/proc/self/cwd/a.txt", ["a"], 0x7ffd1 /* 9 vars */) = 0',
      '200 execve("/proc/100/cwd/../lnk", ["a"], 0x7ffd1 /* 9 vars */) = 0',
      '200 execve("/proc/thread-self/root/repo/tmp/t1", ["a"], 0x7ffd1 /* 9 vars */) = 0',
    ], { scratch: ['tmp/**'] });
    assert.equal(ran.refused, null);
    assert.deepEqual([...ran.reads].sort(), ['lnk', 'src/a.txt', 'tmp/t1']);
  });

  test('a link under .git from before the run is followed, and is no read itself', async () => {
    const before = tree('src/a.txt', 'src/deep/d.txt', ['.git/lnk', '../src']);
    const { parseTrace } = await lib();
    const ran = parseTrace('100 execve(".git/lnk/a.txt", ["a"], 0x7ffd1 /* 9 vars */) = 0', ROOT, before);
    assert.equal(ran.refused, null);
    assert.deepEqual([...ran.reads], ['src/a.txt']);
    const moved = parseTrace('100 rename(".git/lnk/deep", "x") = 0', ROOT, before);
    assert.deepEqual(moved.refused, { why: 'renamed', path: 'src/deep', call: 'rename' });
  });

  test('a folder from outside the repo is not known for what the task made in it', async () => {
    const tool = `100 execve("${ROOT}/work/tool", ["tool"], 0x7ffd1 /* 9 vars */) = 0`;
    const wrote = await parse([
      '100 openat(AT_FDCWD</elsewhere>, "work/out.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3</elsewhere/work/out.txt>',
      `100 rename("/elsewhere/work", "${ROOT}/work") = 0`,
      tool,
    ]);
    assert.equal(wrote.refused?.why, 'unfollowed');
    // A name from outside, moved into a folder the task made, is as unknown there.
    const filled = await parse([
      '100 mkdir("/elsewhere/work", 0777) = 0',
      '100 rename("/elsewhere/old/tool", "/elsewhere/work/tool") = 0',
      `100 rename("/elsewhere/work", "${ROOT}/work") = 0`,
      tool,
    ]);
    assert.equal(filled.refused?.why, 'unfollowed');
  });
});

describe('stamp.mjs: the trace parser, on what a third review found', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', 'bin/tool', ['lnk', 'src/a.txt'], 'tmp/t1', '.cache/model.bin', 'out/old');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const exec = (p, pid = 100) => `${pid} execve("${p}", ["x"], 0x7ffd1 /* 9 vars */) = 0`;
  // What the file system holds after the run, for the names the trace cannot place.
  const look = (now) => (abs) => (abs in now ? now[abs] : null);

  test('a file hard linked into the repo from outside it is a file, and can be run', async () => {
    const t = await parse(['100 mkdir("nm", 0777) = 0', `100 link("/store/true", "${ROOT}/nm/tool") = 0`, exec(`${ROOT}/nm/tool`)]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], []);
    assert.deepEqual(t.aliases, ['nm/tool']);
  });

  test('a file the task made outside the repo by a path with a link in it is known once it moves in', async () => {
    const made = await parse([
      '100 openat(AT_FDCWD</x>, "/tmplink/t1", O_RDWR|O_CREAT|O_EXCL, 0600) = 3</tmpreal/t1>',
      `100 rename("/tmplink/t1", "${ROOT}/tool") = 0`,
      exec(`${ROOT}/tool`),
    ]);
    assert.equal(made.refused, null);
    const inFolder = await parse([
      '100 mkdir("/tmplink/w", 0700) = 0',
      '100 openat(AT_FDCWD</x>, "/tmplink/w/a.out", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3</tmpreal/w/a.out>',
      `100 rename("/tmplink/w/a.out", "${ROOT}/tool") = 0`,
      exec(`${ROOT}/tool`),
    ]);
    assert.equal(inFolder.refused, null);
    const back = await parse(['100 mkdir("d", 0777) = 0', '100 mkdir("d/s", 0777) = 0', '100 rename("d", "/stage/g") = 0', `100 rename("/stage/g/s", "${ROOT}/s2") = 0`, `100 chdir("${ROOT}/s2") = 0`]);
    assert.equal(back.refused, null);
  });

  test('a repo folder with a link in it, moved out of the repo and back, is still known', async () => {
    const t = await parse([
      '100 mkdir("n", 0777) = 0',
      `100 symlink("../bin/tool", "${ROOT}/n/l") = 0`,
      '100 rename("n", "/elsewhere/n") = 0',
      `100 rename("/elsewhere/n", "${ROOT}/m") = 0`,
      exec(`${ROOT}/m/l`),
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a name is made from the time its call starts, whatever finishes first in the trace', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, "n1", O_WRONLY|O_CREAT|O_EXCL, 0644 <unfinished ...>`,
      `200 openat(AT_FDCWD<${ROOT}>, "n1", O_RDONLY) = 3<${ROOT}/n1>`,
      `100 <... openat resumed>) = 3<${ROOT}/n1>`,
      '100 mkdir("d1", 0777 <unfinished ...>',
      `200 chdir("${ROOT}/d1") = 0`,
      '100 <... mkdir resumed>) = 0',
      `100 symlink("../bin/tool", "${ROOT}/l1" <unfinished ...>`,
      `200 openat(AT_FDCWD<${ROOT}>, "l1", O_RDONLY) = 3<${ROOT}/bin/tool>`,
      '100 <... symlink resumed>) = 0',
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a read of a file moved from one scratch glob to another is a read of what both held', async () => {
    const scratch = ['out/**', '.cache/**'];
    const open = `100 openat(AT_FDCWD<${ROOT}>, "out/model.bin", O_RDONLY) = 3<${ROOT}/out/model.bin>`;
    const moved = await parse(['100 rename(".cache/model.bin", "out/model.bin") = 0', open], { scratch });
    assert.deepEqual([...moved.reads].sort(), ['.cache/model.bin', 'out/old']);
    const linked = await parse(['100 link(".cache/model.bin", "out/model.bin") = 0', open], { scratch });
    assert.deepEqual([...linked.reads].sort(), ['.cache/model.bin', 'out/old']);
    const result = await parse(['100 rename(".cache/model.bin", "out.json") = 0', `100 openat(AT_FDCWD<${ROOT}>, "out.json", O_RDONLY) = 3<${ROOT}/out.json>`], { scratch: ['.cache/**'], result: 'out.json' });
    assert.deepEqual([...result.reads], ['.cache/model.bin']);
  });

  test('nothing leaves scratch for .git, where it could come out again unseen', async () => {
    const t = await parse(['100 rename("tmp/t1", ".git/x") = 0', '100 rename(".git/x", "y") = 0'], { scratch: ['tmp/**'] });
    assert.deepEqual(t.refused, { why: 'moved out', path: 'tmp/t1', call: 'rename' });
  });

  test('a scratch glob takes only what it matches, whatever a folder is called', async () => {
    const { scratchOf } = await lib();
    const before = tree('b.txt', 'vendor/x/f', 'third_party/x/f', 'third_party/y', 'tmp/a/b');
    assert.equal(scratchOf(['**/x/**'], before).has('b.txt'), false);
    assert.equal(scratchOf(['**/x/**'], before).has('vendor/x'), true);
    assert.equal(scratchOf(['third_party/x/**'], before).has('third_party'), false);
    assert.equal(scratchOf(['*/*/**'], before).has('b.txt'), false);
    assert.equal(scratchOf(['tmp/*/*'], tree('tmp/a/b')).has('tmp'), false);
    assert.equal(scratchOf(['./out/**']).has('out/a'), true);
    // The result file is scratch whatever a "!" pattern says.
    assert.equal(scratchOf(['reports/**', '!reports/*.json'], before, ['reports/result.json']).has('reports/result.json'), true);
  });

  test('under scratch a name the trace does not account for is no refusal', async () => {
    const t = await parse([exec(`${ROOT}/out/d/t`), `100 chdir("${ROOT}/out/d") = 0`], { scratch: ['out/**'] });
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['out/old']);
  });

  test('a program looked for and not found is a probe', async () => {
    const t = await parse([`100 execve("${ROOT}/bin/true", ["true"], 0x7ffd1 /* 9 vars */) = -1 ENOENT (No such file or directory)`]);
    assert.deepEqual([...t.probes], ['bin/true']);
  });

  test('a link outside the repo is read as the file system shows it after the run', async () => {
    const now = look({ '/elsewhere': { kind: 'd' }, '/elsewhere/l': { kind: 'l', link: `${ROOT}/bin` }, '/elsewhere/alias': { kind: 'l', link: ROOT } });
    const ran = await parse(['100 chdir("/elsewhere/l") = 0', exec('./tool')], { look: now });
    assert.equal(ran.refused, null);
    assert.deepEqual([...ran.reads], ['bin/tool']);
    const direct = await parse([exec('/elsewhere/l/tool')], { look: now });
    assert.deepEqual([...direct.reads], ['bin/tool']);
    const moved = await parse(['100 rename("/elsewhere/alias/src", "/elsewhere/alias/s2") = 0'], { look: now });
    assert.deepEqual(moved.refused, { why: 'renamed', path: 'src', call: 'rename' });

    // A name the task removes after using it cannot be looked at: what it was is not known.
    const gone = await parse([exec('/elsewhere/l/tool'), '100 unlink("/elsewhere/l") = 0'], { look: now });
    assert.deepEqual(gone.refused, { why: 'unfollowed', path: '/elsewhere/l', call: 'unlink' });
    // One the task made itself is known from the trace, and may go.
    const own = await parse(['100 symlink("/repo/bin", "/elsewhere/mine") = 0', exec('/elsewhere/mine/tool'), '100 unlink("/elsewhere/mine") = 0'], { look: now });
    assert.equal(own.refused, null);
    assert.deepEqual([...own.reads], ['bin/tool']);
  });

  test('a name renamed into the repo from outside is looked at where it stands after the run', async () => {
    const moved = `100 rename("/elsewhere/pkg", "${ROOT}/pkg") = 0`;
    const folder = look({ [`${ROOT}/pkg`]: { kind: 'd' }, [`${ROOT}/pkg/l`]: { kind: 'l', link: '../bin/tool' }, [`${ROOT}/pkg/t`]: { kind: 'f' } });
    const ran = await parse([moved, exec(`${ROOT}/pkg/l`), exec(`${ROOT}/pkg/t`)], { look: folder });
    assert.equal(ran.refused, null);
    assert.deepEqual([...ran.reads], ['bin/tool']);
    const link = look({ [`${ROOT}/pkg`]: { kind: 'l', link: 'bin' } });
    const through = await parse([moved, exec(`${ROOT}/pkg/tool`)], { look: link });
    assert.deepEqual([...through.reads], ['bin/tool']);
    // Moved again after use, it is no longer where the look found it.
    const again = await parse([moved, exec(`${ROOT}/pkg/t`), `100 rename("${ROOT}/pkg", "${ROOT}/pkg2") = 0`], { look: folder });
    assert.equal(again.refused?.why, 'unfollowed');
  });

  test('a process in a folder the task renames is in the folder under its new name', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', '100 mkdir("d/x", 0777) = 0', `100 chdir("${ROOT}/d/x") = 0`, '100 rename("../../d/x", "../../x") = 0', exec('../bin/tool')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
    const child = await parse(['100 mkdir("d", 0777) = 0', `100 chdir("${ROOT}/d") = 0`, '100 clone(child_stack=NULL, flags=SIGCHLD) = 200', `200 rename("${ROOT}/d", "${ROOT}/src/e") = 0`, exec('../a.txt')]);
    assert.deepEqual([...child.reads], ['src/a.txt']);
  });

  test('an exec from a thread that is not the first is read', async () => {
    const t = await parse([
      '100 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_THREAD, exit_signal=0, stack=0x7f, stack_size=0x7f}, 88) = 101',
      '101 execve("./bin/tool", ["tool"], 0x24804c50 /* 201 vars */ <pid changed to 100 ...>',
      '100 +++ superseded by execve in pid 101 +++',
      '100 <... execve resumed>)             = 0',
    ]);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test("a rename of the repo's own folder gets no stamp", async () => {
    const t = await parse(['100 rename("../repo", "../repo2") = 0']);
    assert.deepEqual(t.refused, { why: 'renamed', path: '.', call: 'rename' });
  });

  test('a program named on the first line of a script the task runs is run too', async () => {
    // What the kernel runs each file with: the program its "#!" line names, or its loader.
    const runs = (abs) => ({ [`${ROOT}/x.sh`]: `${ROOT}/lnk`, [`${ROOT}/y.sh`]: 'bin/tool', [`${ROOT}/z.sh`]: './y.sh' })[abs] ?? null;
    const made = `100 openat(AT_FDCWD<${ROOT}>, "x.sh", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3<${ROOT}/x.sh>`;
    const t = await parse([made, exec('./x.sh')], { runs });
    assert.deepEqual([...t.reads].sort(), ['lnk', 'src/a.txt']);
    const rel = await parse([made.replaceAll('x.sh', 'y.sh'), exec('./y.sh')], { runs });
    assert.deepEqual([...rel.reads], ['bin/tool']);
    const twice = await parse([made.replaceAll('x.sh', 'y.sh'), made.replaceAll('x.sh', 'z.sh'), exec('./z.sh')], { runs });
    assert.deepEqual([...twice.reads], ['bin/tool']);
  });
});

describe('stamp.mjs: the trace parser, on what a fourth review found', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', 'bin/tool', ['lnk', 'src/a.txt'], ['dir', 'bin'], 'tmp/t1', 'tmp/sub/t2');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const exec = (p, pid = 100) => `${pid} execve("${p}", ["x"], 0x7ffd1 /* 9 vars */) = 0`;
  const open = (p, at = p, pid = 100) => `${pid} openat(AT_FDCWD<${ROOT}>, "${p}", O_RDONLY) = 3<${at.startsWith('/') ? at : `${ROOT}/${at}`}>`;
  const fork = (child, pid = 100) => `${pid} clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD, child_tidptr=0x7f) = ${child}`;
  const ENOENT = '-1 ENOENT (No such file or directory)';
  // What the file system holds after the run, for the names the trace cannot place.
  const look = (now) => (abs) => (abs in now ? now[abs] : null);
  const unfollowed = (t, call) => {
    assert.equal(t.refused?.why, 'unfollowed', JSON.stringify(t.refused));
    if (call) assert.equal(t.refused.call, call);
  };

  test('an exec from a thread that is not the first is read where another line comes before its end', async () => {
    const t = await parse([
      '100 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_THREAD, exit_signal=0, stack=0x7f, stack_size=0x7f}, 88) = 101',
      fork(200),
      '101 execve("./bin/tool", ["tool"], 0x24804c50 /* 201 vars */ <unfinished ...>',
      `200 newfstatat(AT_FDCWD<${ROOT}>, "x", 0x7ffd, 0) = ${ENOENT}`,
      '100 +++ superseded by execve in pid 101 +++',
      '100 <... execve resumed>)             = 0',
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a thread that is in a folder of its own runs a program from there', async () => {
    const t = await parse([
      '100 clone3({flags=CLONE_VM|CLONE_FILES|CLONE_THREAD, exit_signal=0, stack=0x7f, stack_size=0x7f}, 88) = 101',
      `101 chdir("${ROOT}/bin") = 0`,
      '101 execve("./tool", ["tool"], 0x24804c50 /* 201 vars */ <pid changed to 100 ...>',
      '100 +++ superseded by execve in pid 101 +++',
      '100 <... execve resumed>)             = 0',
      '100 execve("./tool", ["tool"], 0x24804c50 /* 201 vars */) = 0',
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a call that overlaps a rename of a link on its path gets no stamp, whichever the trace prints first', async () => {
    const made = [`100 symlink("bin", "${ROOT}/cur") = 0`, fork(200)];
    const execFirst = await parse([...made, '200 execve("cur/tool", ["x"], 0x7ffd1 /* 9 vars */ <unfinished ...>', '100 rename("cur", "old") = 0', '200 <... execve resumed>) = 0']);
    unfollowed(execFirst, 'execve');
    const renameFirst = await parse([...made, '100 rename("cur", "old" <unfinished ...>', exec('cur/tool', 200), '100 <... rename resumed>) = 0']);
    unfollowed(renameFirst, 'execve');
    const removal = await parse([...made, '100 unlink("cur" <unfinished ...>', exec('cur/tool', 200), '100 <... unlink resumed>) = 0']);
    unfollowed(removal, 'execve');
    // With nothing between the two lines, the call is read as one.
    const alone = await parse([...made, '200 execve("cur/tool", ["x"], 0x7ffd1 /* 9 vars */ <unfinished ...>', '200 <... execve resumed>) = 0', '100 rename("cur", "old") = 0']);
    assert.equal(alone.refused, null);
    assert.deepEqual([...alone.reads], ['bin/tool']);
  });

  test('a rename of a plain file that another process opens meanwhile is no refusal', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, "o.tmp", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/o.tmp>`,
      fork(200),
      '100 rename("o.tmp", "o" <unfinished ...>',
      open('o', 'o', 200),
      `200 newfstatat(AT_FDCWD<${ROOT}>, "o.tmp", 0x7ffd, 0) = ${ENOENT}`,
      '100 <... rename resumed>) = 0',
      '100 unlink("/t/lock" <unfinished ...>',
      '200 openat(AT_FDCWD</t>, "/t/lock", O_WRONLY|O_CREAT|O_EXCL, 0600) = 3</t/lock>',
      '100 <... unlink resumed>) = 0',
      '200 unlink("/t/lock") = 0',
    ], { look: look({ '/t': { kind: 'd' } }) });
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], []);
  });

  test('a process that enters a folder while the folder is renamed gets no stamp', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', fork(200), '100 rename("d", "e" <unfinished ...>', `200 chdir("${ROOT}/d") = 0`, '100 <... rename resumed>) = 0']);
    unfollowed(t, 'rename');
  });

  test('a child made in a pid namespace is in the folder its parent was in', async () => {
    const t = await parse([
      `100 chdir("${ROOT}/bin") = 0`,
      "100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, child_tidptr=0x7f5c439f2a10) = 2 /* 300 in strace's PID NS */",
      exec('./tool', 300),
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a process no fork announced is in no known folder until a call says where it is', async () => {
    unfollowed(await parse([`100 chdir("${ROOT}/bin") = 0`, exec('./tool', 300)]), 'execve');
    unfollowed(await parse([`100 chdir("${ROOT}/bin") = 0`, '300 unlink("tool") = 0']), 'unlink');
    const placed = await parse([`100 chdir("${ROOT}/bin") = 0`, `300 newfstatat(AT_FDCWD<${ROOT}/bin>, "tool", {st_mode=S_IFREG|0755}, 0) = 0`, exec('./tool', 300)]);
    assert.equal(placed.refused, null);
    assert.deepEqual([...placed.reads], ['bin/tool']);
    const byPath = await parse([`300 chdir("${ROOT}/bin") = 0`, exec('./tool', 300)]);
    assert.deepEqual([...byPath.reads], ['bin/tool']);
  });

  test('a task that mounts, or changes its root and then uses a path, gets no stamp', async () => {
    const mounted = await parse([`100 mount("none", "${ROOT}/src", "tmpfs", 0, NULL) = 0`, open('src/a.txt')]);
    assert.deepEqual(mounted.refused, { why: 'remounted', path: '.', call: 'mount' });
    assert.equal((await parse(['100 mount("none", "/mnt", "tmpfs", 0, NULL) = -1 EPERM (Operation not permitted)', open('src/a.txt')])).refused, null);
    assert.deepEqual((await parse(['100 setns(3</proc/9/ns/mnt>, CLONE_NEWNS) = 0'])).refused, { why: 'remounted', path: '.', call: 'setns' });
    assert.equal((await parse(['100 setns(3</proc/9/ns/net>, CLONE_NEWNET) = 0'])).refused, null);
    // A process shut in an empty root finds nothing. Only a call of its that passes cannot be read.
    const jail = ['100 clone(child_stack=0x7f, flags=CLONE_VM|CLONE_FS|SIGCHLD) = 200', '200 chroot("/proc/self/fdinfo") = 0', '200 chdir("/") = 0'];
    const shut = await parse([...jail, `100 openat(AT_FDCWD</>, "/etc/passwd", O_RDONLY) = ${ENOENT}`]);
    assert.equal(shut.refused, null);
    assert.deepEqual([...shut.probes], []);
    assert.deepEqual((await parse([...jail, exec('/bin/true')])).refused, { why: 'remounted', path: '.', call: 'chroot' });
    // A stat that passes there reads nothing. A readlink that passes read a link.
    assert.equal((await parse([...jail, '200 newfstatat(AT_FDCWD</>, "/", 0x7ffd, 0) = 0', '200 access("/", F_OK) = 0'])).refused, null);
    assert.deepEqual((await parse([...jail, '200 readlink("/l", 0x7ffd, 4096) = 3'])).refused, { why: 'remounted', path: '.', call: 'chroot' });
    // An open from a folder the process held open before is placed by the descriptor it returns.
    const held = await parse([...jail, '100 openat(11</proc>, "self/fd/", O_RDONLY|O_CLOEXEC|O_DIRECTORY) = 12</proc/100/fd>', `100 openat(9<${ROOT}>, "src/a.txt", O_RDONLY) = 12<${ROOT}/src/a.txt>`]);
    assert.equal(held.refused, null);
    assert.deepEqual([...held.reads], ['src/a.txt']);
    assert.deepEqual((await parse([...jail, '100 openat(AT_FDCWD</>, "x", O_RDONLY) = 3</x>'])).refused, { why: 'remounted', path: '.', call: 'chroot' });
    assert.deepEqual((await parse([...jail, `100 openat(9<${ROOT}>, "/x", O_RDONLY) = 3</x>`])).refused, { why: 'remounted', path: '.', call: 'chroot' });
  });

  test('a process that leaves a folder the task removed, by "..", is in the folder above', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', `100 chdir("${ROOT}/d") = 0`, `100 rmdir("${ROOT}/d") = 0`, '100 chdir("..") = 0', exec('bin/tool')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a link outside the repo that an open names last is looked at', async () => {
    const through = await parse([open('/o/ext', 'src/a.txt')], { look: look({ '/o': { kind: 'd' }, '/o/ext': { kind: 'l', link: `${ROOT}/lnk` } }) });
    assert.equal(through.refused, null);
    assert.deepEqual([...through.reads].sort(), ['lnk', 'src/a.txt']);
    // Gone after the run, the way from it into the repo is not known.
    unfollowed(await parse([open('/o/ext', 'src/a.txt')], { look: look({ '/o': { kind: 'd' } }) }), 'openat');
    // A link the task renamed in, opened by its own name. The reading rests on the link, so it has to stay.
    const moved = ['100 rename("/o/lf", "/repo/newl") = 0', open('newl', '/o/f')];
    const now = look({ [`${ROOT}/newl`]: { kind: 'l', link: '/o/f' } });
    assert.equal((await parse(moved, { look: now })).refused, null);
    unfollowed(await parse([...moved, '100 unlink("newl") = 0'], { look: now }), 'unlink');
    // A file that a link took the place of after the open.
    const later = await parse([open('/t/x', '/t/x')], { look: look({ '/t': { kind: 'd' }, '/t/x': { kind: 'l', link: `${ROOT}/src/a.txt` } }) });
    assert.equal(later.refused, null);
    assert.deepEqual([...later.reads], []);
  });

  test("a path through a process's open files is followed only where a descriptor says where it led", async () => {
    unfollowed(await parse([exec('/proc/self/fd/3/tool')]), 'execve');
    unfollowed(await parse([exec('/dev/fd/3')]), 'execve');
    unfollowed(await parse(['100 rename("/proc/self/fd/3/a.txt", "/proc/self/fd/3/b.txt") = 0']), 'rename');
    unfollowed(await parse([exec('/proc/77/cwd/tool')]), 'execve');
    // An open returns a descriptor, and the path strace prints for it says which file it is.
    const reopened = await parse([open('/proc/self/fd/3', 'src/a.txt'), open('/dev/stdin', 'src/a.txt'), open('/proc/self/fd/4/tool', 'bin/tool')]);
    assert.equal(reopened.refused, null);
    assert.deepEqual([...reopened.reads].sort(), ['bin/tool', 'src/a.txt']);
    // The program a process is running was read when it was run.
    const again = await parse([exec('/proc/self/exe'), '100 readlink("/proc/self/exe", "/usr/bin/x", 4096) = 10']);
    assert.equal(again.refused, null);
    assert.deepEqual([...again.reads], []);
  });

  test('a program run from a descriptor, with no path, is the file the descriptor names', async () => {
    const t = await parse([`100 execveat(3<${ROOT}/bin/tool>, "", ["x"], 0x14968b80 /* 201 vars */, AT_EMPTY_PATH) = 0`]);
    assert.deepEqual([...t.reads], ['bin/tool']);
    const runs = (abs) => (abs === `${ROOT}/x.sh` ? 'bin/tool' : null);
    const script = await parse([`100 openat(AT_FDCWD<${ROOT}>, "x.sh", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3<${ROOT}/x.sh>`, `100 execveat(3<${ROOT}/x.sh>, "", ["x"], 0x1 /* 2 vars */, AT_EMPTY_PATH) = 0`], { runs });
    assert.deepEqual([...script.reads], ['bin/tool']);
  });

  test('a file given a name from its descriptor is a name the task made', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, ".", O_RDWR|O_CLOEXEC|O_TMPFILE, 0600) = 4<${ROOT}/#714>(deleted)`,
      `100 linkat(4<${ROOT}/#714>(deleted), "", AT_FDCWD<${ROOT}>, "made.txt", AT_EMPTY_PATH) = 0`,
      open('made.txt'),
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.writes], ['made.txt']);
    const held = await parse([`100 linkat(4<${ROOT}/src/a.txt>, "", AT_FDCWD<${ROOT}>, "copy", AT_EMPTY_PATH) = 0`]);
    assert.deepEqual(held.refused, { why: 'hard linked', path: 'src/a.txt', call: 'linkat' });
  });

  test('all of a folder the task made outside the repo is known, however its names came to be', async () => {
    const t = await parse([
      '100 mkdir("/w", 0700) = 0',
      '100 mkdir("/w/bin", 0700) = 0',
      '100 openat(AT_FDCWD</x>, "/w/bin/prog", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3</w/bin/prog>',
      '100 openat(AT_FDCWD</x>, "/w/bin/f.tmp", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3</w/bin/f.tmp>',
      '100 rename("/w/bin/f.tmp", "/w/bin/f") = 0',
      exec('/w/bin/prog'),
      '100 unlink("/w/bin/prog") = 0',
      '100 rename("/w/bin", "/w/bin2") = 0',
    ], { look: look({}) });
    assert.equal(t.refused, null);
  });

  test('a name the task makes is known from then on, whatever looked for it before', async () => {
    const t = await parse([
      `100 newfstatat(AT_FDCWD<${ROOT}>, "/o/w/build/x.o", 0x7ffd, 0) = ${ENOENT}`,
      '100 mkdir("/o/w", 0777) = 0',
      '100 mkdir("/o/w/build", 0777) = 0',
      '100 rename("/o/w/build", "/o/w/final") = 0',
      '100 rename("/o/w", "/o/w2") = 0',
    ], { look: look({ '/o': { kind: 'd' } }) });
    assert.equal(t.refused, null);
  });

  test('a folder outside the repo that the task removes may be made again', async () => {
    const t = await parse([
      '100 chdir("/o/D") = 0',
      `100 chdir("${ROOT}") = 0`,
      '100 rmdir("/o/D") = 0',
      '100 mkdir("/o/T", 0777) = 0',
      '100 rename("/o/T", "/o/D") = 0',
    ], { look: look({ '/o': { kind: 'd' }, '/o/D': { kind: 'd' } }) });
    assert.equal(t.refused, null);
    // A removal that shows the name was no folder is not known for what it was.
    unfollowed(await parse(['100 chdir("/o/D") = 0', '100 unlink("/o/D") = 0'], { look: look({ '/o': { kind: 'd' } }) }), 'unlink');
    // A look that found a link where rmdir then removed a folder looked at something else.
    unfollowed(await parse([exec('/o/D/tool'), '100 rmdir("/o/D") = 0'], { look: look({ '/o': { kind: 'd' }, '/o/D': { kind: 'l', link: `${ROOT}/bin` } }) }), 'rmdir');
  });

  test('a name outside the repo that the task renames after use is looked at where it ends up', async () => {
    const used = ['100 chdir("/o/sp/pkg/sub") = 0', `100 chdir("${ROOT}") = 0`, '100 rename("/o/sp/pkg", "/o/sp/~kg") = 0'];
    const base = { '/o': { kind: 'd' }, '/o/sp': { kind: 'd' } };
    // Removed as folders, they were folders.
    const removed = await parse([...used, '100 rmdir("/o/sp/~kg/sub") = 0', '100 rmdir("/o/sp/~kg") = 0'], { look: look(base) });
    assert.equal(removed.refused, null);
    // Still there, as folders.
    const kept = await parse(used, { look: look({ ...base, '/o/sp/~kg': { kind: 'd' }, '/o/sp/~kg/sub': { kind: 'd' } }) });
    assert.equal(kept.refused, null);
    // Still there, and a link: the path led somewhere the reading did not follow.
    const link = await parse(used, { look: look({ ...base, '/o/sp/~kg': { kind: 'd' }, '/o/sp/~kg/sub': { kind: 'l', link: `${ROOT}/bin` } }) });
    assert.deepEqual(link.refused, { why: 'unfollowed', path: '/o/sp/pkg', call: 'rename' });
    // Removed as a file or a link, it is not known which it was.
    unfollowed(await parse([...used, '100 unlink("/o/sp/~kg/sub") = 0'], { look: look(base) }), 'unlink');
    // Swapped with another name, each is looked at under the name it ends with.
    const swapped = await parse(['100 chdir("/o/a") = 0', '100 renameat2(AT_FDCWD</o/a>, "/o/a", AT_FDCWD</o/a>, "/o/b", RENAME_EXCHANGE) = 0'], { look: look({ '/o': { kind: 'd' }, '/o/a': { kind: 'd' }, '/o/b': { kind: 'l', link: ROOT } }) });
    assert.deepEqual(swapped.refused, { why: 'unfollowed', path: '/o/a', call: 'renameat2' });
  });

  test('a rename onto a name is held against it only where a call that passed needed the name', async () => {
    const now = look({ '/o': { kind: 'd' }, '/o/n': { kind: 'd' } });
    const probed = await parse([`100 newfstatat(AT_FDCWD<${ROOT}>, "/o/n/x", 0x7ffd, 0) = ${ENOENT}`, '100 mkdir("/o/m", 0777) = 0', '100 rename("/o/m", "/o/n") = 0'], { look: now });
    assert.equal(probed.refused, null);
    unfollowed(await parse(['100 chdir("/o/n") = 0', '100 mkdir("/o/m", 0777) = 0', '100 rename("/o/m", "/o/n") = 0'], { look: now }), 'rename');
  });

  test('a name under /proc or /sys is not looked at, and one under /dev is', async () => {
    const asked = [];
    const t = await parse([exec('/proc/9/x'), '100 unlink("/proc/9/x") = 0', `100 openat(AT_FDCWD<${ROOT}>, "/sys/x/y", O_RDONLY) = ${ENOENT}`, exec('/dev/shm/tool')], { look: (abs) => (asked.push(abs), abs === '/dev/shm/tool' ? { kind: 'f' } : { kind: 'd' }) });
    assert.equal(t.refused, null);
    assert.deepEqual(asked, ['/dev', '/dev/shm', '/dev/shm/tool']);
  });

  test('the two names RENAME_EXCHANGE swaps each carry what was at the other', async () => {
    const swap = `100 renameat2(AT_FDCWD<${ROOT}>, "a", AT_FDCWD<${ROOT}>, "b", RENAME_EXCHANGE) = 0`;
    const links = await parse([`100 symlink("bin", "${ROOT}/a") = 0`, `100 symlink("src", "${ROOT}/b") = 0`, swap, exec('a/a.txt'), exec('b/tool')]);
    assert.equal(links.refused, null);
    assert.deepEqual([...links.reads].sort(), ['bin/tool', 'src/a.txt']);
    assert.deepEqual([...links.writes].sort(), ['a', 'b']);
    // A process in one of two swapped folders is in it under its new name.
    const made = ['100 mkdir("a", 0777) = 0', '100 mkdir("b", 0777) = 0', `100 symlink("../bin", "${ROOT}/b/l") = 0`, `100 symlink("../src", "${ROOT}/b/m") = 0`];
    const inB = `100 renameat2(AT_FDCWD<${ROOT}/b>, "${ROOT}/a", AT_FDCWD<${ROOT}/b>, "${ROOT}/b", RENAME_EXCHANGE) = 0`;
    const folders = await parse([...made, `100 chdir("${ROOT}/b") = 0`, inB, exec('../a/l/tool'), exec('m/a.txt')]);
    assert.equal(folders.refused, null);
    assert.deepEqual([...folders.reads].sort(), ['bin/tool', 'src/a.txt']);
  });

  test('a process in a folder under one the task renames is under its new name', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', '100 mkdir("d/x", 0777) = 0', `100 symlink("../bin", "${ROOT}/d/l") = 0`, `100 chdir("${ROOT}/d/x") = 0`, fork(200), `200 rename("${ROOT}/d", "${ROOT}/e") = 0`, exec('../l/tool')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a scratch folder the task removes or renames and makes again as a file is read as a file', async () => {
    const scratch = ['tmp/**'];
    const file = [`100 openat(AT_FDCWD<${ROOT}>, "tmp/sub", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/tmp/sub>`, open('tmp/sub')];
    const renamed = await parse(['100 rename("tmp/sub", "tmp/s2") = 0', ...file], { scratch });
    assert.deepEqual([...renamed.reads].sort(), ['tmp/sub/t2', 'tmp/t1']);
    const removed = await parse(['100 unlink("tmp/sub/t2") = 0', '100 rmdir("tmp/sub") = 0', ...file], { scratch });
    assert.deepEqual([...removed.reads].sort(), ['tmp/sub/t2', 'tmp/t1']);
  });

  test('a folder whose name is gone is still the folder a process is in', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', `100 chdir("${ROOT}/d") = 0`, `100 newfstatat(AT_FDCWD<${ROOT}/d (deleted)>, "x", 0x7ffd, 0) = ${ENOENT}`, `100 access("y", F_OK) = ${ENOENT}`]);
    assert.deepEqual([...t.probes].sort(), ['d/x', 'd/y']);
  });

  test('a file whose name is gone when strace looks is the file the path named', async () => {
    const t = await parse([`100 openat(AT_FDCWD<${ROOT}>, "n", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/n>`, `100 openat(AT_FDCWD<${ROOT}>, "n", O_RDONLY) = 4<${ROOT}/n (deleted)>`]);
    assert.equal(t.refused, null);
  });

  test('a folder looked for and not found is a probe', async () => {
    const t = await parse([`100 chdir("nope") = ${ENOENT}`, '100 chdir("src/a.txt") = -1 ENOTDIR (Not a directory)']);
    assert.deepEqual([...t.probes], ['nope']);
  });

  test('a hard link made through a link is a link to the file only where the call follows it', async () => {
    const link = (flags) => `100 linkat(AT_FDCWD<${ROOT}>, "lnk", AT_FDCWD<${ROOT}>, "copy", ${flags}) = 0`;
    assert.deepEqual((await parse([link('AT_SYMLINK_FOLLOW')])).refused, { why: 'hard linked', path: 'src/a.txt', call: 'linkat' });
    assert.deepEqual((await parse([link('0')])).refused, { why: 'hard linked', path: 'lnk', call: 'linkat' });
  });

  test('a name made with mknod is a name the task made', async () => {
    const t = await parse(['100 mknod("fifo", S_IFIFO|0666) = 0', open('fifo'), `100 mknodat(AT_FDCWD<${ROOT}>, "f2", S_IFIFO|0666) = 0`, open('f2')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.writes].sort(), ['f2', 'fifo']);
  });

  test('a trace is read line by line, from anything that gives its lines', async () => {
    const { parseTrace } = await lib();
    const lines = function* () {
      yield exec('bin/tool');
      yield open('src/a.txt');
    };
    assert.deepEqual([...parseTrace(lines(), ROOT, BEFORE).reads].sort(), ['bin/tool', 'src/a.txt']);
  });

  test('the lines of a trace file are read whole, across the pieces the file is read in', async () => {
    const { linesOf } = await lib();
    const dir = tempDir('stamped-lines-');
    const long = 'é'.repeat(700_000);
    const text = ['first', long, '', 'ünï', 'last'].join('\n');
    writeFileSync(join(dir, 'trace.log'), `${text}\n`);
    assert.deepEqual([...linesOf(join(dir, 'trace.log'))], text.split('\n'));
    writeFileSync(join(dir, 'open.log'), 'no newline at the end');
    assert.deepEqual([...linesOf(join(dir, 'open.log'))], ['no newline at the end']);
  });

  test('the time to read a trace keeps step with its length where many processes rename', async () => {
    const { parseTrace } = await lib();
    const trace = (n) => {
      const out = ['100 mkdir("/w", 0777) = 0'];
      for (let i = 0; i < n; i++) {
        const pid = 1000 + i;
        out.push(fork(pid), `${pid} mkdir("/w/d${i}", 0777) = 0`, `${pid} chdir("/w/d${i}") = 0`, `${pid} rename("/w/d${i}", "/w/e${i}") = 0`, `${1000 + (i >> 1)} access("nothing-here", F_OK) = ${ENOENT}`);
      }
      return out.join('\n');
    };
    const time = (text) => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const t0 = process.hrtime.bigint();
        assert.equal(parseTrace(text, ROOT, BEFORE).refused, null);
        best = Math.min(best, Number(process.hrtime.bigint() - t0));
      }
      return best;
    };
    const [small, large] = [trace(12000), trace(24000)];
    time(small);
    const ratio = time(large) / time(small);
    assert.ok(ratio < 3, `twice the trace took ${ratio.toFixed(1)} times as long`);
  });

  test('the program a file is run with is its "#!" program, or the loader it asks for', async () => {
    const { runsWith } = await lib();
    const dir = tempDir('stamped-runs-');
    const file = (name, bytes) => {
      writeFileSync(join(dir, name), bytes);
      return join(dir, name);
    };
    assert.equal(runsWith(file('s.sh', '#! /bin/sh -e\necho\n')), '/bin/sh');
    assert.equal(runsWith(file('plain.txt', 'no program here\n')), null);
    assert.equal(runsWith(join(dir, 'absent')), null);
    // A 64-bit little-endian ELF header, with one program header that names a loader.
    const elf = Buffer.alloc(64 + 56 * 2 + 32);
    elf.write('\x7fELF\x02\x01\x01', 0, 'latin1');
    elf.writeBigUInt64LE(64n, 32);
    elf.writeUInt16LE(56, 54);
    elf.writeUInt16LE(2, 56);
    elf.writeUInt32LE(1, 64);
    elf.writeUInt32LE(3, 64 + 56);
    elf.writeBigUInt64LE(176n, 64 + 56 + 8);
    elf.writeBigUInt64LE(12n, 64 + 56 + 32);
    elf.write('/lib/ld.so\0', 176, 'latin1');
    assert.equal(runsWith(file('prog', elf)), '/lib/ld.so');
    elf.writeUInt32LE(1, 64 + 56);
    assert.equal(runsWith(file('static', elf)), null);
  });

  test('a file that only gained a name is settled by the names the task read, where each is still there', async () => {
    const { scanTree, changedSince, settleLinked } = await lib();
    const dir = realpathSync(tempDir('stamped-settle-'));
    writeFileSync(join(dir, 'f'), 'f\n');
    const before = scanTree(dir);
    linkSync(join(dir, 'f'), join(dir, 'a2'));
    const differs = changedSince(dir, before);
    assert.deepEqual(differs, [{ path: 'f', what: 'linked' }]);
    const read = { reads: new Set(), aliases: ['a2'], aliasLost: false };
    assert.deepEqual(settleLinked(dir, before, differs, read), []);
    assert.deepEqual([...read.reads], ['f']);
    const gone = { reads: new Set(), aliases: ['a2', 'gone'], aliasLost: false };
    assert.deepEqual(settleLinked(dir, before, differs, gone), differs);
    assert.deepEqual([...gone.reads], []);
    assert.deepEqual(settleLinked(dir, before, differs, { reads: new Set(), aliases: ['a2'], aliasLost: true }), differs);
  });
});

describe('stamp.mjs: the trace parser, on what a fifth review found', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', 'bin/tool', ['lnk', 'src/a.txt'], ['dir', 'bin'], ['src/l', 'a.txt'], 'tmp/t1', ['tmp/tl', 't1'], 'tmp/sub/t2', 'out/o1');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const exec = (p, pid = 100) => `${pid} execve("${p}", ["x"], 0x7ffd1 /* 9 vars */) = 0`;
  const open = (p, at = p, pid = 100) => `${pid} openat(AT_FDCWD<${ROOT}>, "${p}", O_RDONLY) = 3<${at.startsWith('/') ? at : `${ROOT}/${at}`}>`;
  const fork = (child, pid = 100) => `${pid} clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD, child_tidptr=0x7f) = ${child}`;
  const thread = (child, pid = 100) => `${pid} clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_THREAD, exit_signal=0, stack=0x7f, stack_size=0x7f}, 88) = ${child}`;
  const ENOENT = '-1 ENOENT (No such file or directory)';
  const look = (now) => (abs) => (abs in now ? now[abs] : null);
  const unfollowed = (t, call) => {
    assert.equal(t.refused?.why, 'unfollowed', JSON.stringify(t.refused));
    if (call) assert.equal(t.refused.call, call);
  };

  test('a call from the folder a process is in, while a thread of it changes folder, cannot be placed', async () => {
    const moving = [thread(101), '101 chdir("/elsewhere" <unfinished ...>'];
    const done = '101 <... chdir resumed>)              = 0';
    unfollowed(await parse([...moving, '100 readlink("lnk", "src/a.txt", 256) = 9', done]), 'readlink');
    // A call that says which folder it starts from is placed by that.
    const said = await parse([...moving, open('src/a.txt'), done]);
    assert.equal(said.refused, null);
    assert.deepEqual([...said.reads], ['src/a.txt']);
    // Once the move is over, the folder is known again.
    const after = await parse([...moving, done, `100 chdir("${ROOT}") = 0`, exec('bin/tool')]);
    assert.deepEqual([...after.reads], ['bin/tool']);
    const fd = [thread(101), `101 fchdir(5</elsewhere> <unfinished ...>`, '100 readlink("lnk", "src/a.txt", 256) = 9', '101 <... fchdir resumed>)             = 0'];
    unfollowed(await parse(fd), 'readlink');
  });

  test('a child forked while a thread of its parent changes folder is in no known folder', async () => {
    const begun = '100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD <unfinished ...>';
    const born = '100 <... clone resumed>, child_tidptr=0x7f) = 200';
    const during = [thread(101), '101 chdir("/elsewhere" <unfinished ...>', begun, '101 <... chdir resumed>)              = 0', born];
    unfollowed(await parse([...during, exec('bin/tool', 200)]), 'execve');
    const around = [thread(101), begun, '101 chdir("/elsewhere") = 0', born];
    unfollowed(await parse([...around, exec('bin/tool', 200)]), 'execve');
    // A call of the child's that says its folder places it.
    const placed = await parse([...around, open('src/a.txt', 'src/a.txt', 200), exec('bin/tool', 200)]);
    assert.equal(placed.refused, null);
    assert.deepEqual([...placed.reads].sort(), ['bin/tool', 'src/a.txt']);
    // A child that changed folder itself is where it went.
    const moved = await parse([thread(101), begun, `200 chdir("${ROOT}/bin") = 0`, '101 chdir("/elsewhere") = 0', born, exec('./tool', 200)]);
    assert.deepEqual([...moved.reads], ['bin/tool']);
  });

  test('a name a call rests on cannot be removed or replaced while the call is still open in the trace', async () => {
    const begun = [fork(200), '200 execve("/o/prog", ["x"], 0x7ffd1 /* 9 vars */ <unfinished ...>'];
    const done = '200 <... execve resumed>)             = 0';
    unfollowed(await parse([...begun, '100 unlink("/o/prog") = 0', done], { look: look({ '/o': { kind: 'd' } }) }), 'unlink');
    unfollowed(await parse([...begun, '100 rename("/o/plain", "/o/prog") = 0', done], { look: look({ '/o': { kind: 'd' }, '/o/prog': { kind: 'f' } }) }), 'rename');
    const failing = [fork(200), `200 access("/o/d/x", F_OK <unfinished ...>`, '100 unlink("/o/d") = 0', `200 <... access resumed>)              = ${ENOENT}`];
    unfollowed(await parse(failing, { look: look({ '/o': { kind: 'd' } }) }), 'unlink');
    // An open says for itself which file it reached.
    const opened = [fork(200), `200 openat(AT_FDCWD<${ROOT}>, "/o/f", O_RDONLY <unfinished ...>`, '100 unlink("/o/f") = 0', '200 <... openat resumed>)              = 3</o/f>'];
    assert.equal((await parse(opened, { look: look({ '/o': { kind: 'd' } }) })).refused, null);
  });

  test('a thread that takes a folder of its own leaves the others where they were', async () => {
    const t = await parse([thread(101), '101 unshare(CLONE_FS) = 0', '101 chdir("/elsewhere") = 0', exec('bin/tool')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
    const ns = await parse([thread(101), '101 unshare(CLONE_NEWNS|CLONE_NEWUSER) = 0', '101 chdir("/elsewhere") = 0', exec('bin/tool')]);
    assert.deepEqual([...ns.reads], ['bin/tool']);
    const other = await parse([thread(101), '101 unshare(CLONE_FILES) = 0', `101 chdir("${ROOT}/bin") = 0`, exec('./tool')]);
    assert.deepEqual([...other.reads], ['bin/tool']);
    assert.ok((await lib()).STRACE.join(' ').includes(',unshare,'));
  });

  test('a name under /dev or /sys is a name like any outside the repo', async () => {
    const made = await parse([`100 symlink("${ROOT}/bin", "/dev/shm/l") = 0`, exec('/dev/shm/l/tool')]);
    assert.deepEqual([...made.reads], ['bin/tool']);
    const there = { look: look({ '/dev': { kind: 'd' }, '/dev/shm': { kind: 'd' }, '/dev/shm/x': { kind: 'l', link: `${ROOT}/dir` } }) };
    assert.deepEqual([...(await parse([exec('/dev/shm/x/tool')], there)).reads].sort(), ['bin/tool', 'dir']);
    const { parseTrace } = await lib();
    const inShm = parseTrace(['100 execve("./run", ["x"], 0x7ffd1 /* 9 vars */) = 0'].join('\n'), '/dev/shm/r', tree('bin/tool', ['run', 'bin/tool']));
    assert.equal(inShm.refused, null);
    assert.deepEqual([...inShm.reads].sort(), ['bin/tool', 'run']);
  });

  test('a call that passes and whose path strace could not read gets no stamp', async () => {
    const cases = {
      'an open': '100 openat(AT_FDCWD, 0x7fa28c112c90, O_RDONLY|O_CLOEXEC) = 3',
      'an open from a folder with no path': '100 openat(3, "s.txt", O_RDONLY|O_CLOEXEC) = 4',
      'an exec': '100 execve(0x7fa28c112c90, 0x7ffd1, 0x7ffd2) = 0',
      'an exec of an open file with no path': '100 execveat(3, "", ["x"], 0x7ffd1 /* 9 vars */, AT_EMPTY_PATH) = 0',
      'a removal': '100 unlink(0x7fa28c112c90) = 0',
      'a rename': '100 rename(0x7fa28c112c90, 0x7fa28c112d00) = 0',
      'a new folder': '100 mkdir(0x7fa28c112c90, 0777) = 0',
      'a change of folder': '100 chdir(0x7fa28c112c90) = 0',
    };
    for (const [name, line] of Object.entries(cases)) assert.equal((await parse([line])).refused?.why, 'unfollowed', name);
    // After a change to a folder strace gives no path for, the process is in no known folder.
    unfollowed(await parse(['100 fchdir(3) = 0', exec('bin/tool')]), 'execve');
    const fine = ['100 openat(AT_FDCWD, 0x7fa28c112c90, O_RDONLY) = -1 EACCES (Permission denied)', '100 newfstatat(AT_FDCWD, 0x7fa28c112c90, 0x7ffd, 0) = 0', '100 openat(3, "/etc/hosts", O_RDONLY) = 4</etc/hosts>'];
    assert.equal((await parse(fine)).refused, null);
  });

  test('a child the task makes with no trace on it gets no stamp', async () => {
    const t = await parse(['100 clone(child_stack=NULL, flags=CLONE_UNTRACED|SIGCHLD) = 200']);
    assert.deepEqual(t.refused, { why: 'unfollowed', path: '.', call: 'clone' });
    assert.equal((await parse(['100 clone(child_stack=NULL, flags=CLONE_UNTRACED|SIGCHLD) = -1 EPERM (Operation not permitted)'])).refused, null);
  });

  test('a folder the task made with " (deleted)" at the end of its name is that folder', async () => {
    const t = await parse([
      '100 mkdir("X (deleted)", 0777) = 0',
      '100 mkdir("X", 0777) = 0',
      '100 mkdir("X/l", 0777) = 0',
      `100 symlink("../bin", "${ROOT}/X (deleted)/l") = 0`,
      `100 chdir("${ROOT}/X (deleted)") = 0`,
      `100 openat(AT_FDCWD<${ROOT}/X (deleted)>, ".", O_RDONLY|O_DIRECTORY) = 3<${ROOT}/X (deleted)>`,
      exec('l/tool'),
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a file opened by its handle is a read, and a tree taken out of its place gets no stamp', async () => {
    const handle = await parse([`100 open_by_handle_at(3</>, {handle_bytes=12, handle_type=1, f_handle=0x1234}, O_RDONLY) = 4<${ROOT}/src/a.txt>`]);
    assert.deepEqual([...handle.reads], ['src/a.txt']);
    const cloned = await parse([`100 open_tree(AT_FDCWD<${ROOT}>, "src", OPEN_TREE_CLONE|OPEN_TREE_CLOEXEC) = 3</>`]);
    assert.deepEqual(cloned.refused, { why: 'remounted', path: '.', call: 'open_tree' });
    const plain = await parse([`100 open_tree(AT_FDCWD<${ROOT}>, "src", OPEN_TREE_CLOEXEC) = 3<${ROOT}/src>`, `100 openat(3<${ROOT}/src>, "a.txt", O_RDONLY) = 4<${ROOT}/src/a.txt>`]);
    assert.equal(plain.refused, null);
    assert.deepEqual([...plain.reads], ['src/a.txt']);
    for (const line of ['100 fsmount(3, FSMOUNT_CLOEXEC, 0) = 4', `100 move_mount(4, "", AT_FDCWD<${ROOT}>, "src", MOVE_MOUNT_F_EMPTY_PATH) = 0`, '100 pivot_root(".", ".") = 0', '100 umount2("/mnt", MNT_DETACH) = 0', '100 mount_setattr(-1, "/mnt", AT_RECURSIVE, {attr_set=MOUNT_ATTR_RDONLY}, 32) = 0']) {
      assert.equal((await parse([line])).refused?.why, 'remounted', line);
    }
    const traced = (await lib()).STRACE.join(' ');
    for (const call of ['setns', 'open_by_handle_at', 'fsmount', 'mount_setattr']) assert.ok(traced.includes(`,${call}`), call);
  });

  test('the root of a process that changed its root is not the root', async () => {
    const t = await parse([fork(200), `200 chroot("${ROOT}/bin") = 0`, exec('/proc/200/root/tool')]);
    unfollowed(t, 'execve');
    const same = await parse([fork(200), exec('/proc/200/root/repo/bin/tool')]);
    assert.deepEqual([...same.reads], ['bin/tool']);
  });

  test('a name that leaves scratch for outside the repo is still read as scratch, and cannot come back in outside it', async () => {
    const scratch = ['tmp/**'];
    const away = '100 rename("tmp/t1", "/o/t1") = 0';
    const glob = ['tmp/sub/t2', 'tmp/t1', 'tmp/tl'];
    assert.equal((await parse([away], { scratch })).refused, null);
    assert.deepEqual([...(await parse([away, open('/o/t1')], { scratch })).reads].sort(), glob);
    assert.deepEqual([...(await parse([away, exec('/o/t1')], { scratch })).reads].sort(), glob);
    assert.equal((await parse([away, '100 rename("/o/t1", "tmp/back") = 0'], { scratch })).refused, null);
    assert.deepEqual((await parse([away, '100 rename("/o/t1", "src/new") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/t1', call: 'rename' });
    assert.deepEqual((await parse([away, '100 link("/o/t1", "src/new") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/t1', call: 'link' });
    assert.deepEqual((await parse([away, '100 rename("/o/t1", "/o/t2") = 0', '100 rename("/o/t2", "src/new") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/t1', call: 'rename' });
    // A folder that leaves takes what it holds with it.
    const folder = '100 rename("tmp/sub", "/o/sub") = 0';
    assert.deepEqual([...(await parse([folder, open('/o/sub/t2')], { scratch })).reads].sort(), glob);
    assert.deepEqual((await parse([folder, '100 rename("/o/sub/t2", "src/x") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/sub', call: 'rename' });
    assert.deepEqual((await parse([folder, '100 rename("/o/sub", "/o/s2") = 0', '100 link("/o/s2/t2", "n") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/sub', call: 'link' });
    // A hard link out of scratch is held to the same.
    const linked = '100 link("tmp/t1", "/o/h") = 0';
    assert.deepEqual([...(await parse([linked, open('/o/h')], { scratch })).reads].sort(), glob);
    assert.deepEqual((await parse([linked, '100 rename("/o/h", "n") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/t1', call: 'rename' });
    // A link under scratch that leaves is still followed.
    const tl = await parse(['100 rename("tmp/tl", "/o/tl") = 0', '100 readlink("/o/tl", "t1", 256) = 2'], { scratch });
    assert.deepEqual([...tl.reads].sort(), glob);
  });

  test('a process that ends in the middle of a call does not hold up the reading', async () => {
    const { parseTrace } = await lib();
    // strace says a process ended, or the process goes on to another call: either way the
    // call it was in will not return.
    for (const ended of ['101 +++ exited with 0 +++', `101 openat(AT_FDCWD<${ROOT}>, "/etc/f2", O_RDONLY) = 4</etc/f2>`, `101 newfstatat(AT_FDCWD<${ROOT}>, "f3", 0x7ffd, 0) = ${ENOENT}`]) {
      let pulled = 0;
      const lines = function* () {
        const all = [thread(101), `101 openat(AT_FDCWD<${ROOT}>, "fifo", O_RDONLY <unfinished ...>`, ended, '100 unlink("src/a.txt") = 0', open('bin/tool'), open('bin/tool'), open('bin/tool')];
        for (const line of all) {
          pulled++;
          yield line;
        }
      };
      const t = parseTrace(lines(), ROOT, BEFORE);
      assert.deepEqual(t.refused, { why: 'removed', path: 'src/a.txt', call: 'unlink' });
      assert.equal(pulled, 4, ended);
    }
    assert.ok(!(await lib()).STRACE.includes('-qq'));
  });

  test('two calls that change names and overlap in the trace cannot be ordered', async () => {
    const begun = [fork(200), '100 rename("/o/a", "/o/b" <unfinished ...>'];
    const done = '100 <... rename resumed>)              = 0';
    unfollowed(await parse([...begun, '200 unlink("/o/b") = 0', done]), 'unlink');
    unfollowed(await parse([...begun, '200 mkdir("/o/b/x", 0777) = 0', done]), 'mkdir');
    unfollowed(await parse([...begun, exec('/o/b', 200), done]), 'execve');
    unfollowed(await parse([...begun, `200 chdir("/o/b") = 0`, done]), 'chdir');
    // An open says where it led, and once the rename is over the name is as any other.
    assert.equal((await parse([...begun, `200 openat(AT_FDCWD<${ROOT}>, "/o/b", O_RDONLY) = 3</o/b>`, done])).refused, null);
    assert.equal((await parse([...begun, done, exec('/o/b', 200), '200 unlink("/o/b") = 0'], { look: look({ '/o': { kind: 'd' } }) })).refused?.call, 'unlink');
    assert.equal((await parse([...begun, done, '200 mkdir("/o/b/x", 0777) = 0'])).refused, null);
  });

  test('a call still open when the folder it starts from is renamed is read from where the folder went', async () => {
    const t = await parse([
      '100 mkdir("d", 0777) = 0',
      `100 symlink("../bin", "${ROOT}/d/l") = 0`,
      `100 chdir("${ROOT}/d") = 0`,
      fork(200),
      `100 openat(AT_FDCWD<${ROOT}/d>, "l/tool", O_RDONLY <unfinished ...>`,
      `200 rename("${ROOT}/d", "${ROOT}/e") = 0`,
      `100 <... openat resumed>)              = 3<${ROOT}/bin/tool>`,
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a readlink is a read of the link, of the links on the way, and of scratch', async () => {
    const through = await parse(['100 readlink("dir/../src/l", "a.txt", 256) = 5']);
    assert.deepEqual([...through.reads].sort(), ['dir', 'src/l']);
    const scratch = await parse(['100 readlink("tmp/tl", "t1", 256) = 2'], { scratch: ['tmp/**'] });
    assert.deepEqual([...scratch.reads].sort(), ['tmp/sub/t2', 'tmp/t1', 'tmp/tl']);
    // It rests on the outside names it passed.
    const rests = await parse(['100 readlink("/o/d/l", "x", 256) = 1', '100 unlink("/o/d") = 0'], { look: look({ '/o': { kind: 'd' } }) });
    unfollowed(rests, 'unlink');
  });

  test('an open of a folder through a link is a read of the link, and a file made through one is not', async () => {
    const folder = await parse([`100 openat(AT_FDCWD<${ROOT}>, "dir", O_RDONLY|O_DIRECTORY) = 3<${ROOT}/bin>`]);
    assert.deepEqual([...folder.reads], ['dir']);
    const made = await parse([`100 openat(AT_FDCWD<${ROOT}>, "dir/new", O_RDWR|O_CREAT|O_EXCL, 0644) = 3<${ROOT}/bin/new>`]);
    assert.deepEqual([...made.reads], []);
    assert.deepEqual([...made.writes], ['bin/new']);
  });

  test('each half of a swap carries what a call rested on, what was written and what scratch it joins', async () => {
    const swap = (a, b) => `100 renameat2(AT_FDCWD<${ROOT}>, "${a}", AT_FDCWD<${ROOT}>, "${b}", RENAME_EXCHANGE) = 0`;
    const rested = await parse([exec('/o/b'), swap('/o/a', '/o/b')], { look: look({ '/o': { kind: 'd' }, '/o/a': { kind: 'l', link: 'x' }, '/o/b': { kind: 'f' } }) });
    assert.deepEqual(rested.refused, { why: 'unfollowed', path: '/o/b', call: 'renameat2' });
    const scratch = ['tmp/**', 'out/**'];
    const swapped = await parse([swap('tmp/t1', 'out/o1'), open('tmp/t1')], { scratch });
    assert.equal(swapped.refused, null);
    assert.deepEqual([...swapped.writes].sort(), ['out/o1', 'tmp/t1']);
    assert.deepEqual([...swapped.reads].sort(), ['out/o1', 'tmp/sub/t2', 'tmp/t1', 'tmp/tl']);
  });

  test('which outside names a call rests on', async () => {
    const there = { look: look({ '/o': { kind: 'd' }, '/o/l': { kind: 'l', link: 'd' }, '/o/d': { kind: 'd' }, '/o/interp': { kind: 'f' } }) };
    // A path through one of a process's open files that was not there cannot be placed.
    unfollowed(await parse([`100 access("/proc/self/fd/3/x", F_OK) = ${ENOENT}`]), 'access');
    // A call that found nothing rests on the names it passed, and not on the last.
    unfollowed(await parse([`100 access("/o/gone/x", F_OK) = ${ENOENT}`, '100 unlink("/o/gone") = 0'], there), 'unlink');
    const last = [`100 access("/o/f", F_OK) = ${ENOENT}`, `100 openat(AT_FDCWD<${ROOT}>, "/o/f", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3</o/f>`, '100 unlink("/o/f") = 0'];
    assert.equal((await parse(last, there)).refused, null);
    // An open rests on the links it crossed, and not on the file it reached.
    assert.equal((await parse([open('/o/l/f', '/o/d/f'), '100 unlink("/o/d/f") = 0'], there)).refused, null);
    unfollowed(await parse([open('/o/l/f', '/o/d/f'), '100 unlink("/o/l") = 0'], there), 'unlink');
    assert.equal((await parse([open('/o/d/f'), '100 unlink("/o/d/f") = 0'], there)).refused, null);
    // A name a call makes is known from then on, whatever was looked for there before.
    const remade = [`100 access("/o/n/x", F_OK) = ${ENOENT}`, '100 symlink("t", "/o/n") = 0', '100 unlink("/o/n") = 0'];
    assert.equal((await parse(remade, there)).refused, null);
    // An exec rests on the program the kernel ran the file with.
    const runs = (abs) => (abs === '/o/script' ? '/o/interp' : null);
    unfollowed(await parse([exec('/o/script'), '100 unlink("/o/interp") = 0'], { ...there, runs }), 'unlink');
    // A process no fork made, looking for a name from the folder it is in, cannot be placed.
    unfollowed(await parse([open('src/a.txt'), `300 access("x", F_OK) = ${ENOENT}`]), 'access');
  });

  test('a file the task made outside the repo with a plain open is known once it moves in', async () => {
    const t = await parse([`100 openat(AT_FDCWD<${ROOT}>, "/o/new", O_WRONLY|O_CREAT|O_TRUNC, 0755) = 3</o/new>`, `100 rename("/o/new", "${ROOT}/in") = 0`, exec('in')]);
    assert.equal(t.refused, null);
  });

  test('nothing under .git is a read or a write, and a path that ends there is not held to the descriptor', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, ".git/index.lock", O_WRONLY|O_CREAT|O_EXCL, 0666) = 3<${ROOT}/.git/index.lock>`,
      `100 openat(AT_FDCWD<${ROOT}>, ".git/HEAD", O_RDONLY) = 3<${ROOT}/.git/refs/x>`,
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.writes], []);
    assert.deepEqual([...t.reads], []);
  });

  test('a rename onto the repo or a folder above it gets no stamp', async () => {
    assert.deepEqual((await parse([`100 rename("/o/x", "${ROOT}") = 0`])).refused, { why: 'renamed', path: '.', call: 'rename' });
  });

  test('a file named as a property every object has is undeclared like any other', async () => {
    const { checkCoverage } = await lib();
    const trace = { reads: new Set(['constructor', 'valueOf', 'src/a.txt']), probes: new Set(['toString']) };
    const c = checkCoverage({ inputs: ['src/a.txt'] }, { 'src/a.txt': 'h' }, trace);
    assert.deepEqual(c.undeclared, ['constructor', 'valueOf']);
    assert.deepEqual(c.probes, ['toString']);
  });
});

describe('stamp.mjs: the trace parser, on what a review of a copy found', () => {
  const ROOT = '/repo';
  const BEFORE = tree('a.txt', 'f(x) = -1.txt', 'g(y) = -2/in.txt', 'tmp/t1', 'tmp/sub/t2');
  const parse = async (lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, { scratch: ['tmp/**'] });

  test('a path that holds ") = -1" is read as any other', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, "f(x) = -1.txt", O_RDONLY) = 3<${ROOT}/f(x) = -1.txt>`,
      `100 chdir("g(y) = -2") = 0`,
      `100 openat(AT_FDCWD<${ROOT}/g(y) = -2>, "in.txt", O_RDONLY) = 3<${ROOT}/g(y) = -2/in.txt>`,
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads].sort(), ['f(x) = -1.txt', 'g(y) = -2/in.txt']);
    // Printed in two parts, the call is read the same way.
    const split = await parse([`100 openat(AT_FDCWD<${ROOT}>, "f(x) = -1.txt", O_RDONLY <unfinished ...>`, `100 <... openat resumed>) = 3<${ROOT}/f(x) = -1.txt>`]);
    assert.deepEqual([...split.reads], ['f(x) = -1.txt']);
  });

  test('a scratch folder the task removed and made again, opened with no O_DIRECTORY, is no read', async () => {
    const remade = [`100 unlinkat(AT_FDCWD<${ROOT}>, "tmp/t1", 0) = 0`, `100 unlinkat(AT_FDCWD<${ROOT}>, "tmp/sub/t2", 0) = 0`, `100 rmdir("tmp/sub") = 0`, `100 rmdir("tmp") = 0`, `100 mkdir("tmp", 0777) = 0`];
    const opened = `100 openat(AT_FDCWD<${ROOT}>, "tmp", O_RDONLY|O_CLOEXEC) = 3<${ROOT}/tmp>`;
    assert.deepEqual([...(await parse([...remade, opened])).reads], []);
    // Moved within scratch, it is still a folder.
    const moved = await parse([`100 rename("tmp/sub", "tmp/moved") = 0`, `100 openat(AT_FDCWD<${ROOT}>, "tmp/moved", O_RDONLY) = 3<${ROOT}/tmp/moved>`]);
    assert.deepEqual([...moved.reads], []);
    // A file made where the folder was is read as scratch.
    const file = await parse([...remade, `100 rmdir("tmp") = 0`, `100 openat(AT_FDCWD<${ROOT}>, "tmp", O_WRONLY|O_CREAT, 0666) = 3<${ROOT}/tmp>`, opened]);
    assert.deepEqual([...file.reads].sort(), ['tmp/sub/t2', 'tmp/t1']);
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

  test('a second name outside the repo is matched only to the file from before the run that it is', async () => {
    const { scanTree, sameFiles } = await lib();
    const root = repoWith();
    const store = realpathSync(tempDir('store-'));
    linkSync(join(root, 'src/a.txt'), join(store, 'a'));
    linkSync(join(root, 'tmp/t1'), join(store, 't'));
    const fresh = () => scanTree(root);
    const paths = [join(store, 'a'), join(store, 't'), join(store, 'gone')];
    assert.deepEqual([...sameFiles(root, fresh(), paths)].sort(), ['src/a.txt', 'tmp/t1']);
    // A file scratch holds is left out.
    assert.deepEqual([...sameFiles(root, fresh(), paths, (rel) => rel.startsWith('tmp'))], ['src/a.txt']);
    // An inode number freed in the run and given to a new file: born at another time, or, where
    // the file system keeps no birth time, with no name in the repo left holding it.
    const reborn = fresh();
    reborn.get('src/a.txt').btime = 1n;
    assert.deepEqual([...sameFiles(root, reborn, [join(store, 'a')])], []);
    const timeless = fresh();
    timeless.get('src/a.txt').btime = 0n;
    assert.deepEqual([...sameFiles(root, timeless, [join(store, 'a')])], ['src/a.txt']);
    rmSync(join(root, 'src/a.txt'));
    assert.deepEqual([...sameFiles(root, timeless, [join(store, 'a')])], []);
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

  test('a file whose name is not UTF-8 is in the tree, under the name strace would print for it', async () => {
    const { scanTree, changedSince, unescapeStrace } = await lib();
    const root = repoWith();
    const raw = Buffer.concat([Buffer.from(`${root}/src/lat`), Buffer.from([0xe9]), Buffer.from('n.txt')]);
    writeFileSync(raw, 'l');
    const before = scanTree(root);
    const name = unescapeStrace('src/lat\\351n.txt');
    assert.equal(before.get(name)?.kind, 'f', [...before.keys()].join(' '));
    assert.deepEqual(changedSince(root, before), []);
    tick();
    writeFileSync(raw, 'more', { flag: 'a' });
    assert.deepEqual(changedSince(root, before).map((c) => c.path), [name]);
  });

  // Root lists any folder, so this case needs another user.
  test('a folder that cannot be listed is named, so that a run can refuse to trace', { skip: process.getuid?.() === 0 ? 'root lists every folder' : false }, async () => {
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

describe('stamp.mjs: the coverage check', () => {
  const task = { run: 'x', inputs: ['src/**', 'package-lock.json'], covered: ['node_modules/**'] };
  const files = { 'src/a.txt': 'h', 'src/b.txt': 'h', 'package-lock.json': 'h' };
  const trace = (reads, probes = []) => ({ reads: new Set(reads), writes: new Set(), probes: new Set(probes), external: 0 });

  test('a read outside inputs and covered blocks the stamp', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(task, files, trace(['src/a.txt', 'node_modules/dep/index.js', 'lib/helper.js']));
    assert.deepEqual(cov.undeclared, ['lib/helper.js']);
    assert.equal(blocksStamp(cov, { strict: false }), true);
  });

  test('a read of a covered file does not', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(task, files, trace(['src/a.txt', 'node_modules/dep/index.js']));
    assert.deepEqual(cov.undeclared, []);
    assert.equal(blocksStamp(cov, { strict: false }), false);
  });

  test('a probe outside both is reported, and blocks the stamp only under --strict', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(task, files, trace(['src/a.txt'], ['.toolrc', 'src/maybe.txt', 'node_modules/x/package.json']));
    assert.deepEqual(cov.probes, ['.toolrc'], 'a probe a glob would match is no hole: creating that file changes the hash');
    assert.equal(blocksStamp(cov, { strict: false }), false);
    assert.equal(blocksStamp(cov, { strict: true }), true);
  });

  test('an input that was never read is reported and does not block', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(task, files, trace(['src/a.txt']));
    assert.deepEqual(cov.unused.sort(), ['package-lock.json', 'src/b.txt']);
    assert.equal(blocksStamp(cov, { strict: true }), false);
  });

  const built = { ...task, outputs: ['out/**', '!out/keep.txt'], scratch: ['tmp/**'], result: './report/result.json' };

  test('a new file git sees, outside outputs, scratch and the result, blocks the stamp', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(built, files, trace(['src/a.txt']), { made: ['out/a.js', 'gen/x.js', 'out/keep.txt'] });
    assert.deepEqual(cov.unlisted, ['gen/x.js', 'out/keep.txt']);
    assert.equal(blocksStamp(cov, { strict: false }), true);
    assert.deepEqual(checkCoverage(task, files, trace(['src/a.txt']), { made: ['gen/x.js'] }).unlisted, ['gen/x.js'], 'with nothing declared too');
  });

  test('a new output, a new file under scratch and the result file do not', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(built, files, trace(['src/a.txt']), { made: ['out/a.js', 'out/sub/b.js', 'tmp/x', 'report/result.json'] });
    assert.deepEqual(cov.unlisted, []);
    assert.equal(blocksStamp(cov, { strict: true }), false);
  });
});

describe('stamp.mjs: a traced run, end to end', async () => {
  const { straceAvailable } = await lib().catch(() => ({ straceAvailable: () => false }));
  const skip = existsSync(SCRIPT) && !straceAvailable() ? 'strace is absent or cannot trace here' : false;
  // A program to copy into a repo: run by its copy's name, only the exec shows a read of it.
  // It has to run under another name, which a multi-call binary such as busybox does not.
  const TRUE = ['/bin/true', '/usr/bin/true'].find((f) => {
    if (!existsSync(f)) return false;
    const tool = join(tempDir('tool-'), 'tool');
    copyFileSync(f, tool);
    return spawnSync(tool).status === 0;
  });
  const noTool = skip || (TRUE ? false : 'no `true` here runs under another name');
  // The paths a run lists as read but not declared.
  const undeclared = (out) => (out.match(/READ BUT NOT DECLARED[^\n]*\n((?:\s{6}\S.*\n)*)/)?.[1] ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

  test('an undeclared read blocks the stamp, and declaring it gets a traced stamp', { skip }, () => {
    const reader = { run: 'cat src/a.txt lib/helper.txt', inputs: ['src/**'] };
    const repo = makeRepo({ t: reader }, { 'lib/helper.txt': 'h\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+lib\/helper\.txt/);
    assert.match(blocked.out, /declared but never read[^\n]*\n\s+src\/b\.txt/);
    assert.ok(!hasStamp(repo, 't'));

    config(repo, { t: { ...reader, inputs: ['src/**', 'lib/**'] } });
    const ok = stamp(repo, ['run', '--strict']);
    assert.equal(ok.status, 0, ok.out);
    assert.equal(stampOf(repo, 't').traced, true);
    assert.equal(stamp(repo, ['check', '--require-traced']).status, 0);
  });

  test('a tracked file opened read-write and read is a read, and blocks the stamp', { skip }, () => {
    const rdwr = { run: 'cat 0<>secret.cfg; cat src/a.txt', inputs: ['src/a.txt'] };
    const repo = makeRepo({ t: rdwr }, { 'secret.cfg': 's\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+secret\.cfg/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a non-ASCII file name is decoded and matched by its glob', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/café.txt', inputs: ['src/**'] } }, { 'src/café.txt': 'c\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a file the task wrote, renamed and read is its own output', { skip }, () => {
    const run = 'mkdir -p out && cat src/a.txt > out/r.tmp && mv out/r.tmp out/r.json && cat out/r.json';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { '.gitignore': 'out/\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a new file git sees blocks the stamp and is named, and declaring it as an output gets a traced stamp', { skip }, () => {
    const gen = { run: 'mkdir -p gen && cat src/a.txt > gen/a.txt', inputs: ['src/a.txt'] };
    const repo = makeRepo({ t: gen });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /MADE BUT NOT DECLARED[^\n]*\n\s+gen\/a\.txt\n/);
    assert.match(blocked.out, /^UNCOVERED t/m);
    assert.ok(!hasStamp(repo, 't'));

    rmSync(join(repo, 'gen'), { recursive: true });
    config(repo, { t: { ...gen, outputs: ['gen/**'] } });
    const ok = stamp(repo, ['run', '--strict']);
    assert.equal(ok.status, 0, ok.out);
    assert.equal(stampOf(repo, 't').traced, true);
    assert.deepEqual(Object.keys(stampOf(repo, 't').outputs), ['gen/a.txt']);
  });

  test('a new file under scratch, the result file, and a file git ignores need no declaring', { skip }, () => {
    const run = 'cat src/a.txt > cache.tmp && mkdir -p build && cp src/a.txt build/x && echo 1 > score.json';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], scratch: ['build/**'], result: 'score.json' } }, { '.gitignore': 'cache.tmp\n' });
    const r = stamp(repo, ['run', '--strict']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('an untraced run is not held to the check on new files', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt > gen.txt', inputs: ['src/a.txt'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
  });

  for (const [what, run] of [
    ['removes', 'rm out/a.txt && tr a-z A-Z < src/a.txt > out/b.txt'],
    ['renames', 'mv out/a.txt out/b.txt && tr a-z A-Z < src/a.txt > out/a.txt'],
    ['replaces', 'rm -rf out && mkdir out && tr a-z A-Z < src/a.txt > out/a.txt'],
    ['writes', 'tr a-z A-Z < src/a.txt > out/a.txt'],
  ]) {
    test(`a task that ${what} an output from before the run gets a stamp`, { skip }, () => {
      const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], outputs: ['out/**'] } }, { 'out/a.txt': 'old\n' });
      const r = stamp(repo, ['run', '--strict']);
      assert.equal(r.status, 0, r.out);
      assert.equal(stampOf(repo, 't').traced, true);
    });
  }

  test('an output from before the run that the task does not write is named, and does not block', { skip }, () => {
    const run = 'cat src/a.txt > out/a.tmp && mv out/a.tmp out/a.txt';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], outputs: ['out/**', '!out/*.tmp'] } }, { 'out/a.txt': 'a\n', 'out/old.txt': 'left over\n', '.gitignore': '*.tmp\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /matched by "outputs" and not written by this run[^\n]*\n\s+out\/old\.txt\n(?!\s+out\/a\.txt)/);
    assert.deepEqual(Object.keys(stampOf(repo, 't').outputs), ['out/a.txt', 'out/old.txt']);
  });

  test('a build that reads the output it left last time reads a file that is no input, and gets no stamp', { skip }, () => {
    const run = 'cat src/a.txt out/a.txt > out/a.tmp && mv out/a.tmp out/a.txt';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], outputs: ['out/**', '!out/*.tmp'] } }, { 'out/a.txt': 'last time\n', '.gitignore': '*.tmp\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+out\/a\.txt/);
    assert.ok(!hasStamp(repo, 't'));
  });

  const noPython = skip || (spawnSync('python3', ['-c', '']).status === 0 ? false : 'python3 is absent');
  // The swap needs ctypes and a libc with renameat2 as well, so try one in a scratch folder.
  const swap = `import ctypes; l=ctypes.CDLL(None, use_errno=True); assert l.renameat2(-100, b'a.txt', -100, b'b.txt', 2) == 0`;
  const noSwap =
    noPython ||
    (() => {
      let dir;
      try {
        dir = mkdtempSync(join(tmpdir(), 'stamp-swap-'));
        writeFileSync(join(dir, 'a.txt'), 'a');
        writeFileSync(join(dir, 'b.txt'), 'b');
        const r = spawnSync('python3', ['-c', swap], { cwd: dir, stdio: 'ignore', timeout: 10000 });
        if (r.status === 0 && readFileSync(join(dir, 'a.txt'), 'utf8') === 'b') return false;
      } catch {
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
      return 'python3 cannot swap two names here';
    })();

  // What a run says the task did to something from before the run, such as "renamed config.json".
  const changed = (out) => out.match(/^CHANGED\s+t: the task (.+), which was there before the run \(\w+\)\. No stamp written\.$/m)?.[1] ?? null;
  const refusedFor = (repo, args = ['run']) => {
    const r = stamp(repo, args);
    assert.equal(r.status, 1, r.out);
    assert.ok(!hasStamp(repo, 't'), r.out);
    assert.doesNotMatch(r.out, /READ BUT NOT DECLARED|PROBED/, 'the reading ends at the call that broke the rule');
    return changed(r.out) ?? assert.fail(`no CHANGED line:\n${r.out}`);
  };

  test('a run from a path that reaches the repo through a link gives the task the real folder', { skip: noTool }, () => {
    const repo = realpathSync(makeRepo({ t: { run: 'cat src/a.txt; cd bin && ./tool; "$PWD/tool"', inputs: ['src/a.txt'] } }));
    mkdirSync(join(repo, 'bin'));
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    const via = join(realpathSync(tempDir('via-')), 'l');
    symlinkSync(repo, via);
    const r = stamp(via, ['run'], { PWD: via });
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['bin/tool']);
  });

  test('a program run through a link under .git is a read of the program', { skip: noTool }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; .git/l/tool', inputs: ['src/a.txt'] } });
    mkdirSync(join(repo, 'bin'));
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    symlinkSync('../bin', join(repo, '.git/l'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['bin/tool']);
  });

  test("a folder renamed by a path through the process's folder under /proc gets no stamp", { skip }, () => {
    const run = 'cat src/a.txt; mv /proc/self/cwd/lib /proc/self/cwd/l2 && cat l2/helper.txt && mv /proc/self/cwd/l2 /proc/self/cwd/lib';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'lib/helper.txt': 'h\n' });
    assert.equal(refusedFor(repo), 'renamed lib');
  });

  test('a folder a "!" pattern keeps out of scratch may not be renamed', { skip }, () => {
    const run = 'cat src/a.txt; mv dist/keep dist/k2 && cat dist/k2/f.txt && mv dist/k2 dist/keep';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], scratch: ['dist/**', '!dist/keep/**'] } }, { 'dist/keep/f.txt': 'k\n', 'dist/o.js': 'o\n' });
    assert.equal(refusedFor(repo), 'renamed dist/keep');
  });

  test('a task that breaks the rule and writes an input is told of the call, not only of the input', { skip }, () => {
    const repo = makeRepo({ t: { run: 'rm lib/helper.txt; echo more >> src/a.txt', inputs: ['src/a.txt'] } }, { 'lib/helper.txt': 'h\n' });
    assert.equal(refusedFor(repo), 'removed lib/helper.txt');
  });

  test('a task that reads its result file back needs it in "covered" once a run has left one', { skip }, () => {
    const task = { run: 'cat src/a.txt > out/r.txt && cat out/r.txt', inputs: ['src/a.txt'], result: 'out/r.txt' };
    const repo = makeRepo({ t: task }, { 'out/r.txt': 'old\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['out/r.txt']);
    config(repo, { t: { ...task, covered: ['out/r.txt'] } });
    const ok = stamp(repo, ['run']);
    assert.equal(ok.status, 0, ok.out);
  });

  test('a program hard linked into the repo from a store outside it can be run', { skip: noTool }, () => {
    const store = realpathSync(tempDir('store-'));
    copyFileSync(TRUE, join(store, 'true'));
    chmodSync(join(store, 'true'), 0o755);
    const repo = makeRepo({ t: { run: `cat src/a.txt; mkdir -p nm/bin && ln ${store}/true nm/bin/tool && nm/bin/tool`, inputs: ['src/a.txt'] } }, { '.gitignore': 'nm/\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a second name for a file from before the run, brought in from a store, is a read of the file', { skip }, () => {
    // lib/helper.txt has a second name in a store outside the repo, as a package manager leaves.
    const store = realpathSync(tempDir('store-'));
    const task = { run: `cat src/a.txt; mkdir -p fx && ln ${store}/h fx/h && cat fx/h`, inputs: ['src/a.txt'] };
    const repo = makeRepo({ t: task }, { 'lib/helper.txt': 'h\n', '.gitignore': 'fx/\n' });
    spawnSync('ln', [join(repo, 'lib/helper.txt'), join(store, 'h')]);
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['lib/helper.txt']);
    rmSync(join(repo, 'fx'), { recursive: true });
    config(repo, { t: { ...task, covered: ['lib/**'] } });
    const ok = stamp(repo, ['run']);
    assert.equal(ok.status, 0, ok.out);

    // Made and removed again, the name cannot be looked at after the run.
    config(repo, { t: { ...task, run: `cat src/a.txt; ln ${store}/h h2 && cat h2 && rm h2` } });
    const gone = stamp(repo, ['run']);
    assert.equal(gone.status, 1, gone.out);
    assert.match(gone.out, /CHANGED\s+t: what was there before the run differs after it\.[^\n]*\n[^\n]*\n\s+changed\s+lib\/helper\.txt\n/);
    assert.match(gone.out, /another name for the file/);
    // Removed while a name outside the repo goes too, the file's count of names differs.
    config(repo, { t: { ...task, run: `cat src/a.txt; ln ${store}/h h2 && cat h2 && rm h2 ${store}/h` } });
    const lost = stamp(repo, ['run']);
    assert.equal(lost.status, 1, lost.out);
    assert.match(lost.out, /\n\s+linked\s+lib\/helper\.txt\n/);
  });

  test('a name for a file from before the run that goes away outside the repo is no change', { skip }, () => {
    const store = realpathSync(tempDir('store-'));
    const repo = makeRepo({ t: { run: `cat src/a.txt; rm ${store}/h`, inputs: ['src/a.txt'] } }, { 'lib/helper.txt': 'h\n' });
    spawnSync('ln', [join(repo, 'lib/helper.txt'), join(store, 'h')]);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test("the run's own output, sent to a file in the repo, is no change", { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['src/a.txt'] } }, { '.gitignore': 'run.log\n' });
    const r = spawnSync('sh', ['-c', `"${process.execPath}" "${SCRIPT}" run > run.log 2>&1`], { cwd: repo, env: { PATH: process.env.PATH ?? '', HOME: repo } });
    assert.equal(r.status, 0, readFileSync(join(repo, 'run.log'), 'utf-8'));
  });

  test('a program run by a relative path after a cd through a link outside the repo is a read', { skip: noTool }, () => {
    const out = realpathSync(tempDir('elsewhere-'));
    const repo = realpathSync(makeRepo({ t: { run: `cat src/a.txt; cd ${out}/l && ./tool`, inputs: ['src/a.txt'] } }, { 'bin/.keep': '' }));
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    symlinkSync(join(repo, 'bin'), join(out, 'l'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['bin/tool']);
  });

  test('a folder renamed through a link outside the repo gets no stamp', { skip }, () => {
    const out = realpathSync(tempDir('elsewhere-'));
    const run = `cat src/a.txt; mv ${out}/l/lib ${out}/l/l2 && cat ${out}/l/l2/helper.txt && mv ${out}/l/l2 ${out}/l/lib`;
    const repo = realpathSync(makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'lib/helper.txt': 'h\n' }));
    symlinkSync(repo, join(out, 'l'));
    assert.equal(refusedFor(repo), 'renamed lib');
  });

  test('a program run from a folder the task made and renamed under the process is a read', { skip: noTool }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; mkdir -p d/x && cd d/x && mv ../../d/x ../../x && ../bin/tool', inputs: ['src/a.txt'] } }, { 'bin/.keep': '' });
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['bin/tool']);
  });

  test('a program run by a thread that is not the first is a read', { skip: noPython || noTool }, () => {
    const py = "import os, threading, time; threading.Thread(target=lambda: os.execv('./bin/tool', ['tool'])).start(); time.sleep(5)";
    const repo = makeRepo({ t: { run: `cat src/a.txt; python3 -c "${py}"`, inputs: ['src/a.txt'] } }, { 'bin/.keep': '' });
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['bin/tool']);
  });

  test("a task that renames the repo's own folder gets no stamp", { skip }, () => {
    const repo = realpathSync(makeRepo({ t: { run: `cat src/a.txt; mv "$PWD" "$PWD.away" && cat "$PWD.away/lib/helper.txt"; mv "$PWD.away" "$PWD"`, inputs: ['src/a.txt'] } }, { 'lib/helper.txt': 'h\n' }));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /CHANGED\s+t: the task renamed \., which was there before the run/);
  });

  test('a program named on the first line of a script the task makes and runs is a read', { skip: noTool }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; printf "#!%s/bin/tool\\n" "$PWD" > x.sh && chmod +x x.sh && ./x.sh', inputs: ['src/a.txt'] } }, { 'bin/.keep': '' });
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['bin/tool']);
  });

  test('a task cannot set up io_uring under the trace, whose opens strace does not show', { skip: noPython }, () => {
    const py = "import ctypes, sys; r = ctypes.CDLL(None, use_errno=True).syscall(425, 4, ctypes.create_string_buffer(120)); sys.exit(0 if r < 0 and ctypes.get_errno() == 38 else 1)";
    const repo = makeRepo({ t: { run: `cat src/a.txt; python3 -c "${py}"`, inputs: ['src/a.txt'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test("a run whose trace is gone ends with a line, not a crash", { skip }, () => {
    const tmp = realpathSync(tempDir('tmp-'));
    const repo = makeRepo({ t: { run: `cat src/a.txt; find ${tmp} -name trace.log -delete`, inputs: ['src/a.txt'] } });
    const r = stamp(repo, ['run'], { TMPDIR: tmp });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNTRACED t: the trace of the run could not be read \(ENOENT\)\. No stamp written\./);
    assert.doesNotMatch(r.out, /at execute/);
  });

  test('a program looked for on a path and not found there is a probe under --strict', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; PATH="$PWD/bin:$PATH" env true', inputs: ['src/a.txt'] } }, { 'bin/.keep': '' });
    const r = stamp(repo, ['run', '--strict']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /PROBED[^\n]*\n(?:\s{6}\S.*\n)*\s+bin\/true\n/);
  });

  test('a file moved away and back gets no stamp, and the output names the rename', { skip }, () => {
    const run = 'cat src/a.txt; mv config.json config.json.bak; mv config.json.bak config.json; cat config.json';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'config.json': '{}\n' });
    assert.equal(refusedFor(repo), 'renamed config.json');
  });

  test('a rename that swaps two files gets no stamp', { skip: noSwap }, () => {
    const run = `python3 -c "${swap}" && cat a.txt keep.txt`;
    const repo = makeRepo({ t: { run, inputs: ['keep.txt'] } }, { 'keep.txt': 'k\n', 'a.txt': 'a\n', 'b.txt': 'b\n' });
    assert.equal(refusedFor(repo), 'renamed a.txt');
  });

  const verbs = {
    'removes a file': ['rm src/b.txt', 'removed src/b.txt'],
    'removes a folder': ['rm -r lib', 'removed lib/helper.txt'],
    'writes over a file': ['echo x > src/b.txt', 'wrote src/b.txt'],
    'appends to a file': ['echo x >> src/b.txt', 'wrote src/b.txt'],
    'renames a file of its own onto one': ['echo x > n1 && mv n1 src/b.txt', 'replaced src/b.txt'],
    'renames a folder': ['mv lib lib2', 'renamed lib'],
    'makes a hard link to a file': ['ln src/b.txt n1', 'made a hard link to src/b.txt'],
  };
  for (const [name, [run, want]] of Object.entries(verbs)) {
    test(`a task that ${name} from before the run gets no stamp, and the output names the call and the path`, { skip }, () => {
      const repo = makeRepo({ t: { run: `cat src/a.txt; ${run}`, inputs: ['src/a.txt'] } }, { 'lib/helper.txt': 'h\n' });
      assert.equal(refusedFor(repo), want);
    });
  }

  test('a change the trace does not show, such as a new mode, gets no stamp, and the output names the file', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; chmod +x src/b.txt', inputs: ['src/a.txt'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /CHANGED\s+t: what was there before the run differs after it\. No stamp written\.\n[^\n]*\n\s+changed\s+src\/b\.txt\n/);
    assert.match(r.out, /The trace shows no call by the task that did this\./);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a task that makes, renames and removes files of its own beside tracked ones is stamped', { skip }, () => {
    const run = 'cat src/a.txt; echo x > src/gen.tmp; mv src/gen.tmp src/gen.txt; mkdir src/out; ln src/gen.txt src/out/g; rm src/gen.txt; cat src/out/g';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { '.gitignore': 'src/out/\n' });
    const r = stamp(repo, ['run', '--strict']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('an untraced run is not held to the rule', () => {
    const repo = makeRepo({ t: { run: 'rm src/b.txt', inputs: ['src/a.txt'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
  });

  test('a result file from before the run may be written again', { skip }, () => {
    const task = { run: `cat src/a.txt; echo '{"score": 0.9}' > result.json`, inputs: ['src/a.txt'], result: 'result.json' };
    const repo = makeRepo({ t: task }, { 'result.json': '{"score": 0.1}\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(stampOf(repo, 't').result, { score: 0.9 });
  });


  test('a result file given as "./out/r.txt" may be written again', { skip }, () => {
    const task = { run: 'cat src/a.txt; mkdir -p out; echo 1 > out/r.txt', inputs: ['src/a.txt'], result: './out/r.txt' };
    const repo = makeRepo({ t: task }, { '.gitignore': 'out/\n' });
    assert.equal(stamp(repo, ['run']).status, 0);
    const again = stamp(repo, ['run', '--force']);
    assert.equal(again.status, 0, again.out);
  });

  test('a program run by a child that changes folder first is a read', { skip: noPython || noTool }, () => {
    const run = `python3 -c "import subprocess; subprocess.run(['./tool'], cwd='bin', check=True)"`;
    // A copy of a binary: the kernel runs it with no open, so only the exec shows the read.
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'bin/.keep': '' });
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /READ BUT NOT DECLARED[^\n]*\n\s+bin\/tool/);
  });

  test('a file read after fchdir is read where the process is', { skip: noPython }, () => {
    const run = `python3 -c "import os; fd = os.open('lib', os.O_RDONLY); os.fchdir(fd); os.rename('d', 'd2'); open('d2/f.txt').read(); os.rename('d2', 'd')"`;
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'lib/d/f.txt': 'f\n' });
    assert.equal(refusedFor(repo), 'renamed lib/d');
  });

  test('a program run through a link the task made under scratch is a read', { skip: noTool }, () => {
    const run = 'cat src/a.txt; rm -rf dist && mkdir -p dist && ln -s ../bin/tool dist/tool && ./dist/tool';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], scratch: ['dist/**'], covered: ['dist/**'] } }, { 'bin/.keep': '', '.gitignore': 'dist/\n' });
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /READ BUT NOT DECLARED[^\n]*\n\s+bin\/tool/);
  });

  test('a file whose name is not UTF-8 is a read, and blocks the stamp', { skip }, () => {
    const repo = makeRepo({ t: { run: `cat src/a.txt "$(printf 'lat\\351n.txt')"`, inputs: ['src/a.txt'] } });
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/lat`), Buffer.from([0xe9]), Buffer.from('n.txt')]), 'l');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /READ BUT NOT DECLARED[^\n]*\n\s+lat.n\.txt/);
  });

  test('a read through a link the task brings in from outside the repo is a read of the file it reaches', { skip }, () => {
    const out = tempDir('stamped-out-');
    const repo = makeRepo({ t: { run: `cat src/a.txt; mv '${out}/l' in && cat in/b.txt`, inputs: ['src/a.txt'] } });
    symlinkSync(join(realpathSync(repo), 'src'), join(out, 'l'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['src/b.txt']);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a read through a link the task brings in from outside the repo and then removes gets no stamp, and the output says why', { skip }, () => {
    const out = tempDir('stamped-out-');
    const repo = makeRepo({ t: { run: `cat src/a.txt; mv '${out}/l' in && cat in/b.txt && rm in`, inputs: ['src/a.txt'] } });
    symlinkSync(join(realpathSync(repo), 'src'), join(out, 'l'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNFOLLOWED t: the trace does not show where a path the task used leads, at src\/b\.txt \(openat\)\. No stamp written\./);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a program run through a link outside the repo that the task then removes gets no stamp', { skip: noTool }, () => {
    const out = realpathSync(tempDir('stamped-out-'));
    const repo = realpathSync(makeRepo({ t: { run: `cat src/a.txt; ${out}/l/tool && rm ${out}/l`, inputs: ['src/a.txt'] } }, { 'bin/.keep': '' }));
    copyFileSync(TRUE, join(repo, 'bin/tool'));
    symlinkSync(join(repo, 'bin'), join(out, 'l'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNFOLLOWED t: [^\n]*\/l \(unlinkat?\)\. No stamp written\./);
    assert.ok(!hasStamp(repo, 't'));
  });

  // Root lists any folder, so this case needs another user.
  test('a run in a repo with a folder that cannot be listed gets no stamp', { skip: skip || (process.getuid?.() === 0 ? 'root lists every folder' : false) }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; echo ran > ../ran', inputs: ['src/a.txt'] } }, { 'closed/x': 'x\n', '.gitignore': 'closed/\n' });
    chmodSync(join(repo, 'closed'), 0o300);
    try {
      const r = stamp(repo, ['run']);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /UNLISTED t: a folder could not be listed[^\n]*The task was not run, and no stamp is written\.\n\s+folders \(1\):\n\s+closed\n/);
      assert.ok(!existsSync(join(repo, '../ran')), 'the task ran');
      assert.ok(!hasStamp(repo, 't'));
    } finally {
      chmodSync(join(repo, 'closed'), 0o700);
    }
  });

  test('a local clone of the repo, which hard links out of .git, is no change', { skip }, () => {
    const run = 'cat src/a.txt; d=$(mktemp -d -p ..) && git clone -q . "$d/c"; s=$?; rm -rf "$d"; exit $s';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  // A repo with an ignored folder, cache/, that holds two files before the run.
  const cacheRepo = (run, more = {}) =>
    makeRepo({ t: { run: `cat src/a.txt; ${run}`, inputs: ['src/a.txt'], ...more } }, { '.gitignore': 'cache/\n', 'cache/c': 'c\n', 'cache/deep/d': 'd\n' });

  test('a file the task rewrites is named under "scratch", and then the task is stamped', { skip }, () => {
    const run = 'echo x > cache/c; rm -r cache/deep; mv cache/c cache/c2';
    assert.equal(refusedFor(cacheRepo(run)), 'wrote cache/c');
    const repo = cacheRepo(run, { scratch: ['cache/**'] });
    const r = stamp(repo, ['run', '--strict']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a scratch folder may be removed whole and made again', { skip }, () => {
    const repo = cacheRepo('rm -rf cache && mkdir cache && echo x > cache/new', { scratch: ['cache/**'] });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a read under a scratch glob that held files before the run is a read of all of them, for "covered" to take', { skip }, () => {
    const run = 'echo x > cache/new; cat cache/new';
    const blocked = stamp(cacheRepo(run, { scratch: ['cache/**'] }), ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+cache\/c\n\s+cache\/deep\/d\n/);
    const repo = cacheRepo(run, { scratch: ['cache/**'], covered: ['cache/**'] });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a read under a scratch glob that was empty before the run is no read', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; mkdir -p out; echo x > out/o; cat out/o', inputs: ['src/a.txt'], scratch: ['out/**'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a rename or a hard link from scratch to outside it gets no stamp', { skip }, () => {
    for (const run of ['mv cache/c n1', 'ln cache/c n1']) {
      const r = stamp(cacheRepo(run, { scratch: ['cache/**'] }), ['run']);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /CHANGED\s+t: the task (?:moved|linked) cache\/c out of its scratch \(\w+\)\. No stamp written\./, run);
    }
  });

  test('an ignored folder named as scratch may be removed, probed and made again under --strict', { skip }, () => {
    const run = 'rm -rf tmp/cfg && (test -e tmp/cfg || mkdir tmp/cfg) && cat keep.txt';
    const files = { 'keep.txt': 'k\n', '.gitignore': 'tmp/\n', 'tmp/cfg/x': 'x\n' };
    assert.equal(refusedFor(makeRepo({ t: { run, inputs: ['keep.txt'] } }, files), ['run', '--strict']), 'removed tmp/cfg/x');
    const repo = makeRepo({ t: { run, inputs: ['keep.txt'], scratch: ['tmp/**'] } }, files);
    const r = stamp(repo, ['run', '--strict']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a task that makes an O_TMPFILE file in a folder is stamped', { skip: noPython }, () => {
    const run = `python3 -c "import tempfile; tempfile.TemporaryFile(dir='tmp')" && cat src/a.txt`;
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'tmp/.keep': '' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a read through a descriptor for a folder with a bracket in its name is a read', { skip: noPython }, () => {
    const run = `python3 -c "import os; d=os.open('odd(dir', os.O_RDONLY); os.read(os.open('f.txt', os.O_RDONLY, dir_fd=d), 9)"; cat src/a.txt`;
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'odd(dir/f.txt': 'f\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[\s\S]*odd\(dir\/f\.txt/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a read through tracked symlinks needs no "covered" entry, and the files they reach count as read', { skip }, () => {
    const repo = makeLinkedRepo(LINKED);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /NOT DECLARED/);
    assert.doesNotMatch(r.out, /shared\/(fonts\/a\.txt|app\.js)/, 'neither is reported as never read');
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a link crossed by cd is a read of the link, and blocks a stamp that leaves it out', { skip }, () => {
    const repo = makeLinkedRepo({ run: 'cd web/fonts && cat a.txt', inputs: ['shared/**'] });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+web\/fonts\n/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a file written by temp file and rename through a linked folder, then read by its real path, is stamped', { skip }, () => {
    const run = 'echo x > web/fonts/t.tmp; mv web/fonts/t.tmp web/fonts/gen.txt; cat shared/fonts/gen.txt';
    const repo = makeLinkedRepo({ run, inputs: ['shared/**', '!shared/fonts/gen.txt'] }, { '.gitignore': 'shared/fonts/gen.txt\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  // A repo holding config.json and shared/a.txt.
  const configRepo = (run, inputs = ['shared/**'], files = {}) =>
    makeRepo({ t: { run, inputs } }, { 'config.json': '{}\n', 'shared/a.txt': 'a\n', ...files });

  test('a read of a file the task later links to from a path it wrote blocks the stamp', { skip }, () => {
    const repo = configRepo('echo x > config.local; rm config.local; ln -s config.json config.local; cat config.json');
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+config\.json\n/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a read through a link the task made, in a folder it made, is a read of the file and not of the link', { skip }, () => {
    const repo = configRepo('mkdir build && ln -s ../shared build/src && cat build/src/a.txt build/../config.json', ['shared/**'], { '.gitignore': 'build/\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\(1\):\n\s+config\.json\n/);
    config(repo, { t: { run: 'rm -rf build; mkdir build && ln -s ../shared build/src && cat build/src/a.txt', inputs: ['shared/**'] } });
    rmSync(join(repo, 'build'), { recursive: true });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a path probed while absent and then made a link by the task does not refuse a strict stamp', { skip }, () => {
    const repo = configRepo('cat config.json; test -e build/src || ln -s ../shared build/src', ['config.json'], {
      'build/.keep': '',
      '.gitignore': 'build/src\n',
    });
    const r = stamp(repo, ['run', '--strict']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /PROBED/);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a read of a file whose name holds O_TMPFILE blocks the stamp', { skip }, () => {
    const repo = configRepo('cat docs/O_TMPFILE.md', ['shared/**'], { 'docs/O_TMPFILE.md': 'd\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+docs\/O_TMPFILE\.md/);
    assert.ok(!hasStamp(repo, 't'));
  });

  // A repo with the files the reviews of the trace parser ran their faults in.
  const faultRepo = (run, inputs = ['keep.txt'], files = {}, more = {}) =>
    makeLinkedRepo(
      { run, inputs, ...more },
      {
        'default.json': '{}\n',
        'gen.txt': 'g\n',
        'shared/x': 'x\n',
        'shared/a': 'a\n',
        'keep.txt': 'k\n',
        'out/x': 'o\n',
        'staging/x': 's\n',
        'packages/pkg/index.js': 'i\n',
        'dist/keep': 'd\n',
        ...files,
      },
    );

  test('a link the task makes, removes and replaces with a file does not hide a read of its old target', { skip }, () => {
    const repo = faultRepo('ln -s default.json config.json; rm config.json; echo x > config.json; cat default.json', ['keep.txt'], {
      '.gitignore': 'config.json\n',
    });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['default.json']);
  });

  test('a read through a scratch link the task removes and remakes is a read of the scratch and of what it reaches', { skip }, () => {
    const run = 'cat build/shared/x; rm build/shared; ln -s ../shared build/shared';
    const build = (more) => {
      const repo = faultRepo(run, ['keep.txt'], { '.gitignore': 'build/\n' }, more);
      mkdirSync(join(repo, 'build'));
      symlinkSync('../shared', join(repo, 'build/shared'));
      return repo;
    };
    assert.equal(refusedFor(build({})), 'removed build/shared');

    const blocked = stamp(build({ scratch: ['build/**'] }), ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['build/shared', 'shared/x']);

    const still = stamp(build({ scratch: ['build/**'], covered: ['build/**'] }), ['run']);
    assert.equal(still.status, 1, still.out);
    assert.deepEqual(undeclared(still.out), ['shared/x']);
  });

  test('a stat through a tracked link that leaves the repo does not refuse a strict stamp', { skip }, () => {
    const outside = tempDir('outside-');
    const repo = faultRepo('test -e web/ext/.');
    symlinkSync(outside, join(repo, 'web/ext'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'ext');
    const r = stamp(repo, ['run', '--strict']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a read through a link made in a scratch folder the task removed and made again blocks the stamp', { skip }, () => {
    const run = 'rm -rf tmp && mkdir tmp && ln -s ../packages/pkg tmp/pkg && cat tmp/pkg/index.js';
    const repo = faultRepo(run, ['keep.txt'], { '.gitignore': 'tmp/\n' }, { scratch: ['tmp/**'] });
    mkdirSync(join(repo, 'tmp'));
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['packages/pkg/index.js']);
  });

  test('a read in a scratch folder the task then removes and makes a link is stamped where "covered" takes the folder', { skip }, () => {
    const run = 'cat build/out/x && rm -rf build/out && ln -s ../shared build/out';
    const repo = faultRepo(run, ['keep.txt'], { '.gitignore': 'build/\n' }, { scratch: ['build/**'], covered: ['build/**'] });
    write(repo, 'build/out/x', 'x\n');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a read of a file after a link takes the name of a folder the task wrote in blocks the stamp', { skip }, () => {
    const run = 'mkdir scratch && echo x > scratch/a && rm -rf scratch && ln -s shared scratch && cat shared/a';
    const repo = faultRepo(run);
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['shared/a']);
  });

  // The twelve faults reviews found in the code that replayed a trace. Each task now either
  // breaks the rule, so it gets no stamp and no read is listed, or is read from the tree as
  // it stood. A tracked link `lnk` reaches shared/x, and `linkdir` reaches the folder shared.
  const reviewRepo = (run, more = {}, files = {}) => {
    const repo = faultRepo(run, ['keep.txt'], { 'a/x': 'ax\n', 'cfg': 'c\n', 'other': 'o\n', 'a.txt': 'a\n', 'b.txt': 'b\n', 'dist/keep.json': '{}\n', ...files }, more);
    symlinkSync('shared/x', join(repo, 'lnk'));
    symlinkSync('shared', join(repo, 'linkdir'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'links for the review cases');
    return repo;
  };
  const elsewhere = () => realpathSync(tempDir('elsewhere-'));
  const reviewed = {
    '1: a file moved out of a folder, and back into the folder made again': () => [
      reviewRepo('mv dist/keep.json keep.tmp && rm -rf dist && mkdir dist && mv keep.tmp dist/keep.json && cat dist/keep.json'),
      'renamed dist/keep.json',
    ],
    '2: a tracked folder moved out of the repo and back': () => {
      const out = elsewhere();
      return [reviewRepo(`mv src ${out}/src.bak && mv ${out}/src.bak src && cat src/a.txt`), 'renamed src'];
    },
    '2: a read made while a tracked folder is outside the repo': () => {
      const out = elsewhere();
      return [reviewRepo(`mv src ${out}/moved && cat ${out}/moved/a.txt && mv ${out}/moved src`), 'renamed src'];
    },
    '3: a file made in a renamed folder': () => [reviewRepo('mv staging out2 && echo done >> out2/log && cat out2/log'), 'renamed staging'],
    '4: a link made at a name the task filled and emptied': () => [reviewRepo('test -e b/x; mv a b && mv b c && ln -s shared b'), 'renamed a', ['run', '--strict']],
    '5: a file git writes from another branch': () => {
      const repo = reviewRepo('git checkout -q other -- gen.txt && cat gen.txt');
      git(repo, 'checkout', '-q', '-b', 'other');
      write(repo, 'gen.txt', 'other bytes\n');
      git(repo, 'commit', '-q', '-am', 'other');
      git(repo, 'checkout', '-q', 'main');
      return [repo, /^(?:removed|wrote|replaced) gen\.txt$/];
    },
    '7: a tracked link the task removes and git puts back': () => [reviewRepo('rm lnk && git checkout -q -- lnk && cat lnk'), 'removed lnk'],
    '8: a file read and then replaced with a link': () => [reviewRepo('cat cfg && rm cfg && ln -s other cfg', { covered: ['cfg'] }), 'removed cfg'],
    '9: a probe made before a link is renamed onto the name': () => [reviewRepo('test -e d2; mv lnk d2', { covered: ['lnk', 'd2'] }), 'renamed lnk', ['run', '--strict']],
    '10: a read through a tracked link the task then removes': () => [reviewRepo('cat lnk; rm lnk', { covered: ['lnk'] }), 'removed lnk'],
    '11: a read through a tracked link the task then renames a file onto': () => [reviewRepo('cat lnk; mv a.txt lnk', { covered: ['lnk'] }), 'renamed a.txt'],
    '12: a read of a file the task then renames a link onto': () => [reviewRepo('cat b.txt; mv linkdir b.txt', { covered: ['b.txt'] }), 'renamed linkdir'],
  };
  for (const [name, build] of Object.entries(reviewed)) {
    test(`review fault ${name}, gets no stamp and lists no read`, { skip }, () => {
      const [repo, want, args] = build();
      const did = refusedFor(repo, args);
      if (want instanceof RegExp) assert.match(did, want);
      else assert.equal(did, want);
    });
  }

  // The cases a fourth review ran. A repo with a program at tools/elf, a tracked link `lnk`
  // to the folder secret, and an ignored folder.
  const fourthRepo = (run, more = {}, files = {}) => {
    const repo = realpathSync(makeRepo({ t: { run, inputs: ['src/a.txt'], ...more } }, { 'secret/s.txt': 's\n', 'tools/.keep': '', '.gitignore': 'ignored/\n', ...files }));
    if (TRUE) copyFileSync(TRUE, join(repo, 'tools/elf'));
    symlinkSync('secret', join(repo, 'lnk'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'a program and a link');
    return repo;
  };
  const outside = () => realpathSync(tempDir('stamped-out-'));
  const can = (...cmd) => spawnSync(cmd[0], cmd.slice(1), { stdio: 'ignore', timeout: 10000 }).status === 0;
  const noPidNs = noTool || (can('unshare', '-pf', 'true') ? false : 'no pid namespace can be made here');
  const noMountNs = skip || (can('unshare', '-m', 'true') ? false : 'no mount namespace can be made here');

  test('a program run by a relative path inside a pid namespace is a read of the program', { skip: noPidNs }, () => {
    const repo = fourthRepo('unshare -pf sh -c "cd tools && ./elf && cd .. && cat src/a.txt"', { inputs: ['src/a.txt', 'elf'] });
    copyFileSync(TRUE, join(repo, 'elf'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'a program at the root');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['tools/elf']);
  });

  test('a task that mounts a file system gets no stamp, and the output says why', { skip: noMountNs }, () => {
    const repo = fourthRepo('unshare -m sh -c "cat src/a.txt"');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNFOLLOWED t: the task changed what its paths lead to \(mount\)\. No stamp written\./);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a read through a link outside the repo, named last, is a read of the tracked link it crosses', { skip }, () => {
    const out = outside();
    const repo = fourthRepo(`cat ${out}/ext; cat src/a.txt`, { inputs: ['src/a.txt', 'secret/**'] });
    symlinkSync(join(repo, 'lnk/s.txt'), join(out, 'ext'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['lnk']);
  });

  test('a link to a file outside the repo that the task renames in and reads is no refusal', { skip }, () => {
    const out = outside();
    writeFileSync(join(out, 'f'), 'f\n');
    symlinkSync(join(out, 'f'), join(out, 'lf'));
    const repo = fourthRepo(`mv ${out}/lf ./newl; cat newl; cat src/a.txt`, {}, { '.gitignore': 'newl\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test("a program run by a path through one of the task's open folders gets no stamp", { skip: noTool }, () => {
    const repo = fourthRepo('exec 3<tools; /proc/self/fd/3/elf; cat src/a.txt');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNFOLLOWED t: [^\n]*\(execve\)\. No stamp written\./);
  });

  test('a script run from a descriptor is run by the program its first line names', { skip: noPython || noTool }, () => {
    const py = 'import os; fd=os.open("src/run.sh",os.O_RDONLY); os.set_inheritable(fd,True); os.execve(fd,["x"],os.environ)';
    const repo = fourthRepo(`python3 -c '${py}'`, { inputs: ['src/**'] }, { 'src/run.sh': '#!tools/elf\n' });
    chmodSync(join(repo, 'src/run.sh'), 0o755);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['tools/elf']);
  });

  test('a file the task names from its descriptor, and reads, is its own', { skip: noPython }, () => {
    const py = [
      'import os, ctypes',
      't = os.open(".", os.O_TMPFILE | os.O_RDWR, 0o600)',
      'os.write(t, b"x")',
      'assert ctypes.CDLL(None, use_errno=True).linkat(t, b"", -100, b"made.txt", 0x1000) == 0',
      'open("made.txt").read()',
    ].join('\n');
    const repo = fourthRepo('python3 mk.py; s=$?; cat src/a.txt; exit $s', { inputs: ['src/a.txt', 'mk.py'] }, { 'mk.py': `${py}\n`, '.gitignore': 'made.txt\n' });
    // Giving a name to an unnamed file needs a right not every user has.
    const able = spawnSync('python3', ['mk.py'], { cwd: repo, stdio: 'ignore' }).status === 0;
    rmSync(join(repo, 'made.txt'), { force: true });
    if (!able) return;
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a folder the task makes outside the repo is its own, however deep it writes and renames in it', { skip: noTool }, () => {
    const built = `d=$(mktemp -d); mkdir $d/bin; cp ${TRUE} $d/bin/prog; echo 1 > $d/bin/f.tmp; mv $d/bin/f.tmp $d/bin/f; $d/bin/prog; rm -rf $d; cat src/a.txt`;
    const a = stamp(fourthRepo(built), ['run']);
    assert.equal(a.status, 0, a.out);
    const cloned = 'd=$(mktemp -d); git clone -q . $d/c && mv $d/c $d/c2 && rm -rf $d; cat src/a.txt';
    const b = stamp(fourthRepo(cloned), ['run']);
    assert.equal(b.status, 0, b.out);
  });

  test('a folder outside the repo that the task looks in before it makes it is its own', { skip }, () => {
    const w = join(outside(), 'w1');
    const repo = fourthRepo(`test -e ${w}/build/x.o; mkdir ${w} && mkdir ${w}/build && echo o > ${w}/build/x.o && mv ${w}/build ${w}/final && cat src/a.txt && rm -rf ${w}`);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a folder outside the repo that the task used, removed and made again by a rename is no refusal', { skip }, () => {
    const out = outside();
    mkdirSync(join(out, 'D/sub'), { recursive: true });
    writeFileSync(join(out, 'D/sub/f'), 'f\n');
    const repo = fourthRepo(`(cd ${out}/D/sub && cat f); rm -rf ${out}/D; mkdir -p ${out}/T/sub; echo n > ${out}/T/sub/f; mv ${out}/T ${out}/D; cat src/a.txt`);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a folder outside the repo that the task uses, renames and removes, as an installer does, is no refusal', { skip }, () => {
    const out = outside();
    mkdirSync(join(out, 'sp/pkg/sub'), { recursive: true });
    writeFileSync(join(out, 'sp/pkg/sub/mod.py'), 'x\n');
    const used = `(cd ${out}/sp/pkg/sub && cat mod.py); test -e ${out}/sp/pkg/sub/nope/x`;
    const repo = fourthRepo(`${used}; mv ${out}/sp/pkg ${out}/sp/~kg && rm -rf ${out}/sp/~kg && cat src/a.txt`);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a program run through a link in a folder outside the repo that the task then renames gets no stamp', { skip: noTool }, () => {
    const out = outside();
    mkdirSync(join(out, 'sp/pkg'), { recursive: true });
    const repo = fourthRepo(`${out}/sp/pkg/sub/elf; mv ${out}/sp/pkg ${out}/sp/~kg; cat src/a.txt`);
    symlinkSync(join(repo, 'tools'), join(out, 'sp/pkg/sub'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /UNFOLLOWED t: [^\n]*\/sp\/pkg \(rename\w*\)\. No stamp written\./);
  });

  test('a task that writes to the file the run itself prints to is no change', { skip }, () => {
    const repo = fourthRepo('cat src/a.txt > /dev/null; echo done > /dev/stderr', {}, { 'run.log': '', '.gitignore': 'run.log\n' });
    const log = openSync(join(repo, 'run.log'), 'w');
    const r = spawnSync(process.execPath, [SCRIPT, 'run'], { cwd: repo, env: { PATH: process.env.PATH ?? '', HOME: repo }, stdio: ['ignore', log, log] });
    closeSync(log);
    const out = readFileSync(join(repo, 'run.log'), 'utf-8');
    assert.equal(r.status, 0, out);
    assert.match(out, /STAMPED\s+t /);
  });

  test('a run whose temp folder is in the repo may read its own trace', { skip }, () => {
    const repo = fourthRepo('cat ignored/tmp/*/trace.log > /dev/null; cat src/a.txt');
    mkdirSync(join(repo, 'ignored/tmp'), { recursive: true });
    const r = stamp(repo, ['run'], { TMPDIR: join(repo, 'ignored/tmp') });
    assert.equal(r.status, 0, r.out);
  });

  test('a run started by a path through a link tells the task the real folder', { skip }, () => {
    const repo = fourthRepo('test "$PWD" = "$(pwd -P)" && cat src/a.txt');
    const via = join(outside(), 'l');
    symlinkSync(repo, via);
    const r = stamp(via, ['run'], { PWD: via });
    assert.equal(r.status, 0, r.out);
  });

  const noCtypes = noTool || (can('python3', '-c', 'import ctypes') ? false : 'no python3 with ctypes here');

  test('a file the run reads from its own standard input is a read', { skip }, () => {
    const repo = fourthRepo('cat');
    const input = openSync(join(repo, 'secret/s.txt'), 'r');
    const r = spawnSync(process.execPath, [SCRIPT, 'run'], { cwd: repo, env: { PATH: process.env.PATH ?? '', HOME: repo }, stdio: [input, 'pipe', 'pipe'], encoding: 'utf-8' });
    closeSync(input);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.deepEqual(undeclared(r.stdout), ['secret/s.txt']);
  });

  test('a file in the repo that only the run\'s errors go to is no change', { skip }, () => {
    const repo = fourthRepo('cat src/a.txt; echo done >&2', {}, { 'err.log': '', '.gitignore': 'err.log\n' });
    const log = openSync(join(repo, 'err.log'), 'w');
    const r = spawnSync(process.execPath, [SCRIPT, 'run'], { cwd: repo, env: { PATH: process.env.PATH ?? '', HOME: repo }, stdio: ['ignore', 'pipe', log], encoding: 'utf-8' });
    closeSync(log);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /STAMPED\s+t /);
  });

  test('a program run after a thread took a folder of its own and left is a read', { skip: noCtypes }, () => {
    const out = outside();
    const py = [
      'import ctypes, os, sys, threading',
      'libc = ctypes.CDLL(None, use_errno=True)',
      'def leave():',
      '    assert libc.unshare(0x200) == 0',
      '    os.chdir(sys.argv[1])',
      't = threading.Thread(target=leave); t.start(); t.join()',
      "os.execv('tools/elf', ['elf'])",
    ].join('\n');
    const repo = fourthRepo(`cat src/a.txt; python3 py/own.py ${out}`, { inputs: ['src/a.txt', 'py/**'] }, { 'py/own.py': `${py}\n` });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(undeclared(r.out), ['tools/elf']);
  });

  test('a program run through a link under /dev/shm is a read', { skip: noTool || (can('sh', '-c', 'test -w /dev/shm') ? false : 'no /dev/shm to write in') }, () => {
    const link = `/dev/shm/stamped-${process.pid}-${Date.now()}`;
    const repo = fourthRepo(`${link}; cat src/a.txt`);
    symlinkSync(join(repo, 'tools/elf'), link);
    try {
      const r = stamp(repo, ['run']);
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(undeclared(r.out), ['tools/elf']);
    } finally {
      rmSync(link, { force: true });
    }
  });

  test('a file an installer moves out of scratch to a temp folder, and removes there, is no change', { skip }, () => {
    const out = outside();
    const repo = fourthRepo(`mkdir ${out}/gone && mv .venv/bin/tool ${out}/gone/tool && rm -rf ${out}/gone && cat src/a.txt`, { scratch: ['.venv/**'], covered: ['.venv/**'] }, { '.gitignore': '.venv/\n' });
    mkdirSync(join(repo, '.venv/bin'), { recursive: true });
    writeFileSync(join(repo, '.venv/bin/tool'), 'tool\n');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    // Moved into the repo outside scratch, what it carries is not known.
    const back = fourthRepo(`mkdir ${out}/kept && mv .venv/bin/tool ${out}/kept/tool && mv ${out}/kept/tool src/new && cat src/a.txt`, { scratch: ['.venv/**'], covered: ['.venv/**'] }, { '.gitignore': '.venv/\n' });
    mkdirSync(join(back, '.venv/bin'), { recursive: true });
    writeFileSync(join(back, '.venv/bin/tool'), 'tool\n');
    const refused = stamp(back, ['run']);
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /CHANGED\s+t: the task moved \.venv\/bin\/tool out of its scratch \(rename\w*\)\. No stamp written\./);
  });

  // Five cases a review of a repo's copy found, each a run the script read wrongly.
  test('a scratch file the run reads from its own standard input is a read', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat > /dev/null', inputs: ['src/a.txt'], scratch: ['tmp/**'] } }, { '.gitignore': 'tmp/\n', 'tmp/t1': 't\n' });
    const input = openSync(join(repo, 'tmp/t1'), 'r');
    const r = spawnSync(process.execPath, [SCRIPT, 'run'], { cwd: repo, env: { PATH: process.env.PATH ?? '', HOME: repo }, stdio: [input, 'pipe', 'pipe'], encoding: 'utf-8' });
    closeSync(input);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /^UNCOVERED t/m);
    assert.deepEqual(undeclared(r.stdout), ['tmp/t1']);
  });

  test('a file whose path holds ") = -1" is a read', { skip }, () => {
    const files = { 'f(x) = -1.txt': 'f\n', 'g(y) = -2/in.txt': 'g\n' };
    for (const run of ["cat 'f(x) = -1.txt' 'g(y) = -2/in.txt' > /dev/null", "cd 'g(y) = -2' && cat in.txt '../f(x) = -1.txt' > /dev/null"]) {
      const r = stamp(makeRepo({ t: { run, inputs: ['src/a.txt'] } }, files), ['run']);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /^UNCOVERED t/m);
      assert.deepEqual(undeclared(r.out).sort(), ['f(x) = -1.txt', 'g(y) = -2/in.txt']);
    }
  });

  test('a new mode on a folder from before the run is a change, and names the folder', { skip }, () => {
    const repo = makeRepo({ t: { run: 'chmod 700 src && cat src/a.txt', inputs: ['src/**'] } });
    chmodSync(join(repo, 'src'), 0o755);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^CHANGED\s+t: what was there before the run differs after it/m);
    assert.match(r.out, /differs \(1\):\n\s+changed\s+src\n/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a scratch folder the task removes, makes again and syncs is no read of what it held', { skip: noPython }, () => {
    const sync = (flags) => `python3 -c 'import os, shutil; shutil.rmtree("tmp"); os.mkdir("tmp"); fd = os.open("tmp", ${flags}); os.fsync(fd)'; cat src/a.txt`;
    for (const flags of ['os.O_RDONLY', 'os.O_RDONLY | os.O_DIRECTORY']) {
      const repo = makeRepo({ t: { run: sync(flags), inputs: ['src/a.txt'], scratch: ['tmp/**'] } }, { '.gitignore': 'tmp/\n', 'tmp/t1': 't\n' });
      const r = stamp(repo, ['run']);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /^STAMPED\s+t /m);
    }
  });

  test('a repo file read by a hard link outside the repo, made before the run, is a read, and a scratch file is not', { skip }, () => {
    const store = realpathSync(tempDir('store-'));
    const repo = makeRepo({ t: { run: `cat ${store}/store-x > /dev/null; cat ${store}/store-t > /dev/null; cat src/a.txt`, inputs: ['src/a.txt'], scratch: ['tmp/**'] } }, { 'b.txt': 'b\n', '.gitignore': 'tmp/\n', 'tmp/t1': 't\n' });
    linkSync(join(repo, 'b.txt'), join(store, 'store-x'));
    linkSync(join(repo, 'tmp/t1'), join(store, 'store-t'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^UNCOVERED t/m);
    // A package manager links its store into a scratch folder. A read of the store is no read of scratch.
    assert.deepEqual(undeclared(r.out), ['b.txt']);
  });

  test('a traced run replaces a fresh untraced stamp', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    stamp(repo, ['run', '--no-trace']);
    stamp(repo, ['run']);
    assert.equal(stampOf(repo, 't').traced, true);
  });
});

// The example workflow runs the script in four jobs. Its steps are bash, so
// these cases run each one the way a GitHub runner does and assert what it
// does. A repo that changes a step in its own copy of the workflow changes
// the example here to match, so the step stays tested.
describe('the example workflow', () => {
  const githubOutput = () => join(tempDir('stamped-out-'), 'output');

  test('no script takes a ${{ }} expression, so each runs here as it runs there', () => {
    for (const name of ['Run stale tasks', 'Commit stamps', "Report the run's status"]) assert.doesNotMatch(step(name), /\$\{\{/);
  });

  // The step runs `run --strict`, which needs strace. Where strace cannot
  // trace, it refuses with 2 before any task runs, so only the refusal is
  // checked there; the stamps are checked only where strace traces.
  test('the run step runs as the ci runner and records the exit status without failing', async () => {
    assert.match(text(), /^env:\n(?:  .*\n)*  STAMP_RUNNER: ci$/m);
    const { straceAvailable } = await lib();
    const repo = makeRepo({ t: PASS, bad: { run: 'false', inputs: ['src/**'] } });
    const out = githubOutput();
    const r = runStep('Run stale tasks', { STAMP: SCRIPT, STAMP_RUNNER: 'ci', GITHUB_OUTPUT: out, HOME: repo }, repo);
    assert.equal(r.status, 0, r.stderr);
    if (straceAvailable()) {
      assert.equal(readFileSync(out, 'utf-8'), 'status=1\n');
      assert.equal(stampOf(repo, 't').runner, 'ci');
    } else {
      assert.equal(readFileSync(out, 'utf-8'), 'status=2\n');
      assert.match(r.stderr, /strace is unavailable.*--strict refuses/);
      assert.ok(!hasStamp(repo, 't'));
    }
    assert.ok(!hasStamp(repo, 'bad'));
  });

  describe('the commit step', () => {
    const cloneWithStamp = () => {
      const origin = makeRepo({ t: PASS });
      const work = join(tempDir('stamped-work-'), 'clone');
      git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
      git(origin, 'checkout', '-q', '--detach');
      stamp(work, ['run', '--no-trace']);
      return { origin, work };
    };
    const commit = (work) => runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);

    test('commits .stamps as stamp-bot, and nothing else, and pushes', () => {
      const { origin, work } = cloneWithStamp();
      write(work, 'src/a.txt', 'an unrelated edit\n');
      const r = commit(work);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(git(origin, 'log', '-1', '--format=%an <%ae>', 'main'), 'stamp-bot <stamp-bot@users.noreply.github.com>');
      assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json');
    });

    test('commits nothing when no stamp changed', () => {
      const { origin, work } = cloneWithStamp();
      commit(work);
      const head = git(origin, 'rev-parse', 'main');
      const again = commit(work);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(git(origin, 'rev-parse', 'main'), head);
    });

    test('commits an output the run wrote or removed with its stamp, and not the outputs of a task that failed', () => {
      const failing = { run: 'echo half > half.txt; false', inputs: ['src/b.txt'], outputs: ['half.txt'] };
      const origin = makeRepo({ t: { ...BUILD, run: `rm -f out/old.txt && ${BUILD.run}`, inputs: ['src/a.txt'] }, failing }, { 'out/old.txt': 'left over\n' });
      const work = join(tempDir('stamped-work-'), 'clone');
      git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
      git(origin, 'checkout', '-q', '--detach');
      stamp(work, ['run', '--no-trace']);
      write(work, 'src/b.txt', 'an unrelated edit\n');
      const r = commit(work);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json\nout/a.txt\nout/old.txt');
      assert.equal(git(origin, 'log', '-1', '--format=%an', 'main'), 'stamp-bot');
    });

    test('commits nothing, and passes, when no stamp changed and another file is staged', () => {
      const { origin, work } = cloneWithStamp();
      commit(work);
      const head = git(origin, 'rev-parse', 'main');
      write(work, 'notes.txt', 'staged by a setup step\n');
      git(work, 'add', 'notes.txt');
      const again = commit(work);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(git(origin, 'rev-parse', 'main'), head);
    });

    test('the default STAMP names the folder the skill is named for', () => {
      assert.match(text(), /^  STAMP: \.claude\/skills\/stamped-tasks\/stamp\.mjs /m);
    });

    test('does nothing in a repo with no stamps yet', () => {
      const repo = makeRepo({ t: PASS });
      assert.equal(commit(repo).status, 0);
    });
  });

  test("the status step exits with the run's status, and fails when there is none", () => {
    assert.equal(runStep("Report the run's status", { STATUS: '1' }).status, 1);
    assert.equal(runStep("Report the run's status", { STATUS: '0' }).status, 0);
    assert.equal(runStep("Report the run's status", {}).status, 1);
  });

  test('gate checks trace and author, audit audits, and each runs the script named in STAMP', () => {
    assert.match(text(), /node "\$STAMP" check --require-traced --require-author=stamp-bot/);
    assert.match(text(), /node "\$STAMP" check --require-traced$/m);
    assert.match(text(), /node "\$STAMP" audit$/m);
    assert.match(text(), /fetch-depth: 0/);
  });

  /** Each job under `jobs:`, by name, as its lines, read without a YAML parser. */
  const jobs = () => {
    const out = {};
    let name = null;
    for (const l of text().split('\n').slice(text().split('\n').indexOf('jobs:') + 1)) {
      const m = l.match(/^  ([\w-]+):$/);
      if (m) out[(name = m[1])] = [];
      else if (name) out[name].push(l);
    }
    return out;
  };

  // A stamp hashes its task's tools and env, so a job set up unlike the stamp
  // job reads the stamp job's stamps as stale.
  test('every job that runs the script sets up what the stamp job sets up', () => {
    const setup = (lines) => lines.filter((l) => /ADJUST: setup/.test(l) || /^\s+- uses: actions\/setup-/.test(l)).join('\n');
    const all = jobs();
    assert.deepEqual(Object.keys(all), ['stamp', 'fork', 'gate', 'audit']);
    const want = setup(all.stamp);
    assert.match(want, /setup-node/);
    for (const [name, lines] of Object.entries(all)) assert.equal(setup(lines), want, `the ${name} job's setup differs from the stamp job's`);
    for (const [name, lines] of Object.entries(all)) assert.doesNotMatch(lines.join('\n'), /^ {4}env:/m, `the ${name} job has an env the other jobs do not see`);
  });

  // A task's `tools` may run `strace -V`. Where strace is missing that hashes
  // an error, so a job without strace reads the stamp job's stamp as stale.
  test('every job installs strace as the stamp job does, before it runs the script', () => {
    /** The "Install strace" step's lines, up to the next step, or null. */
    const install = (lines) => {
      const at = lines.findIndex((l) => l.trim() === '- name: Install strace');
      if (at < 0) return null;
      const indent = lines[at].indexOf('-');
      let end = at + 1;
      while (end < lines.length && lines[end].trim() && !(lines[end].search(/\S/) <= indent)) end++;
      return { at, text: lines.slice(at, end).join('\n') };
    };
    const all = jobs();
    const want = install(all.stamp);
    assert.ok(want, 'the stamp job has no "Install strace" step');
    for (const [name, lines] of Object.entries(all)) {
      const got = install(lines);
      assert.equal(got?.text, want.text, `the ${name} job does not install strace as the stamp job does`);
      const runs = lines.findIndex((l) => l.includes('node "$STAMP"'));
      assert.ok(runs > got.at, `the ${name} job runs the script before it installs strace`);
    }
  });

  test("a fork's pull request is checked read-only, so a stale stamp fails before main", () => {
    const fork = jobs().fork.join('\n');
    assert.match(fork, /head\.repo\.full_name != github\.repository/);
    assert.match(jobs().stamp.join('\n'), /head\.repo\.full_name == github\.repository/);
    assert.match(fork, /contents: read/);
    assert.match(fork, /node "\$STAMP" check --require-traced$/m);
    assert.doesNotMatch(fork, /secrets\.|git push/);
  });
});
