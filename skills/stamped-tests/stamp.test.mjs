import { after, test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// stamp.mjs records a slow check's passing result in git as a stamp, and
// reruns the check only when its input files change. This file sits beside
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

  for (const key of ['inputs', 'covered', 'env', 'tools']) {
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

describe('stamp.mjs: the trace parser', () => {
  const ROOT = '/repo';
  const parse = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT);
  const open = (pid, path, flags = 'O_RDONLY|O_CLOEXEC', result = `3<${ROOT}/${path}>`) =>
    `${pid} openat(AT_FDCWD<${ROOT}>, "${path}", ${flags}) = ${result}`;
  const ENOENT = '-1 ENOENT (No such file or directory)';

  test('a successful read-only open inside the repo is a read', async () => {
    const t = await parse(open(100, 'src/a.txt'));
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('an open with a write flag is a write, and a later read of that file is not a read', async () => {
    const t = await parse(open(100, 'out.txt', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open(100, 'out.txt'));
    assert.deepEqual([...t.writes], ['out.txt']);
    assert.deepEqual([...t.reads], []);
  });

  test('an ENOENT from an open or a stat call is a probe', async () => {
    const t = await parse(
      open(100, 'missing.cfg', 'O_RDONLY', ENOENT),
      `100 newfstatat(AT_FDCWD<${ROOT}>, "probe.json", 0x7ffc1, 0) = ${ENOENT}`,
      `100 access("${ROOT}/other.rc", R_OK) = ${ENOENT}`,
    );
    assert.deepEqual([...t.probes].sort(), ['missing.cfg', 'other.rc', 'probe.json']);
    assert.deepEqual([...t.reads], []);
  });

  test('an unfinished call and its resumed line join into one call', async () => {
    const t = await parse(
      `101 openat(AT_FDCWD<${ROOT}>, "src/b.txt", O_RDONLY <unfinished ...>`,
      open(100, 'src/a.txt'),
      `101 <... openat resumed>) = 4<${ROOT}/src/b.txt>`,
    );
    assert.deepEqual([...t.reads].sort(), ['src/a.txt', 'src/b.txt']);
  });

  test('a relative path resolves against the directory strace prints for AT_FDCWD', async () => {
    const t = await parse(`100 openat(AT_FDCWD<${ROOT}/sub>, "../src/a.txt", O_RDONLY) = 3`);
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('with no directory printed, it resolves against a preceding chdir, which a forked child inherits', async () => {
    const t = await parse(
      `100 chdir("${ROOT}/sub") = 0`,
      '100 open("c.txt", O_RDONLY) = 3',
      '100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD) = 200',
      '200 open("d.txt", O_RDONLY) = 3',
    );
    assert.deepEqual([...t.reads].sort(), ['sub/c.txt', 'sub/d.txt']);
  });

  test('a successful execve of a repo file is a read', async () => {
    const t = await parse(`100 execve("${ROOT}/bin/tool", ["tool"], 0x7ffd /* 5 vars */) = 0`);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('paths outside the repo and under .git/ or .stamps/ are ignored, and an open of a directory is no read', async () => {
    const t = await parse(
      `100 openat(AT_FDCWD<${ROOT}>, "/etc/passwd", O_RDONLY) = 3`,
      open(100, '.git/HEAD'),
      open(100, '.stamps/t.json'),
      open(100, 'src', 'O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY'),
    );
    assert.deepEqual([...t.reads], []);
    assert.equal(t.external, 1);
  });

  test('a read-write open of a file the task did not write is a read and a write', async () => {
    const t = await parse(open(100, 'secret.cfg', 'O_RDWR|O_CLOEXEC'), open(100, 'fixture.db', 'O_RDWR|O_CREAT|O_CLOEXEC, 0644'));
    assert.deepEqual([...t.reads].sort(), ['fixture.db', 'secret.cfg']);
    assert.deepEqual([...t.writes].sort(), ['fixture.db', 'secret.cfg']);
  });

  test('a read-write open is no read when it truncates, or creates a file that was not there before', async () => {
    const { parseTrace } = await lib();
    const existed = (f) => f === 'old.db';
    const t = parseTrace(
      [
        open(100, 'new.db', 'O_RDWR|O_CREAT|O_CLOEXEC, 0644'),
        open(100, 'old.db', 'O_RDWR|O_CREAT|O_CLOEXEC, 0644'),
        open(100, 'trunc.txt', 'O_RDWR|O_TRUNC'),
        open(100, 'excl.txt', 'O_RDWR|O_CREAT|O_EXCL, 0600'),
        open(100, 'log.txt', 'O_WRONLY|O_APPEND'),
      ].join('\n'),
      ROOT,
      { existed },
    );
    assert.deepEqual([...t.reads], ['old.db']);
    assert.equal(t.writes.size, 5);
  });

  test('a name strace prints with escapes is decoded, in the path and in the directory', async () => {
    const t = await parse(
      `100 openat(AT_FDCWD<${ROOT}>, "src/caf\\303\\251.txt", O_RDONLY) = 3`,
      `100 openat(AT_FDCWD<${ROOT}/d\\303\\251j\\303\\240>, "vu.txt", O_RDONLY) = 3`,
      `100 openat(AT_FDCWD<${ROOT}>, "a\\\"b\\\\c\\tx", O_RDONLY) = 3`,
    );
    assert.deepEqual([...t.reads].sort(), ['a"b\\c\tx', 'déjà/vu.txt', 'src/café.txt']);
  });

  test('a file the task wrote and renamed is its own output under the new name', async () => {
    const t = await parse(
      open(100, 'out/r.tmp', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
      `100 renameat2(AT_FDCWD<${ROOT}>, "out/r.tmp", AT_FDCWD<${ROOT}>, "out/r.json", RENAME_NOREPLACE) = 0`,
      open(100, 'out/r.json'),
      open(100, 'out/s.tmp', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
      `100 rename("out/s.tmp", "out/s.json") = 0`,
      open(100, 'out/s.json'),
    );
    assert.deepEqual([...t.reads], []);
    assert.ok(t.writes.has('out/r.json') && t.writes.has('out/s.json'));
  });

  test('a read through a rename, a link or a symlink of a file the task did not write is a read of that file', async () => {
    const t = await parse(
      `100 renameat2(AT_FDCWD<${ROOT}>, "src/a.txt", AT_FDCWD<${ROOT}>, "out/a", 0) = 0`,
      open(100, 'out/a'),
      `100 linkat(AT_FDCWD<${ROOT}>, "src/b.txt", AT_FDCWD<${ROOT}>, "out/b", 0) = 0`,
      open(100, 'out/b'),
      `100 symlinkat("../src/c.txt", AT_FDCWD<${ROOT}>, "out/c") = 0`,
      open(100, 'out/c'),
      `100 symlink("/etc/hosts", "out/d") = 0`,
      open(100, 'out/d'),
      `100 linkat(AT_FDCWD<${ROOT}>, "src/e.txt", AT_FDCWD<${ROOT}>, "out/e", 0) = 0`,
      open(100, 'out/e', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
      open(100, 'out/e'),
    );
    assert.deepEqual([...t.reads].sort(), ['src/a.txt', 'src/b.txt', 'src/c.txt']);
    assert.ok(['out/a', 'out/b', 'out/c', 'out/d', 'out/e'].every((f) => t.writes.has(f)));
  });

  test('a file moved away and back, then read, is a read', async () => {
    const t = await parse(
      `100 rename("config.json", "config.json.bak") = 0`,
      `100 rename("config.json.bak", "config.json") = 0`,
      open(100, 'config.json'),
      `100 renameat2(AT_FDCWD<${ROOT}>, "a.cfg", AT_FDCWD<${ROOT}>, "x", 0) = 0`,
      `100 renameat2(AT_FDCWD<${ROOT}>, "x", AT_FDCWD<${ROOT}>, "y", 0) = 0`,
      `100 renameat2(AT_FDCWD<${ROOT}>, "y", AT_FDCWD<${ROOT}>, "a.cfg", 0) = 0`,
      open(100, 'a.cfg'),
    );
    assert.deepEqual([...t.reads].sort(), ['a.cfg', 'config.json']);
  });

  test("a stand-in written under a moved file's name does not hide the read after the move back", async () => {
    const t = await parse(
      `100 renameat2(AT_FDCWD<${ROOT}>, "config.json", AT_FDCWD<${ROOT}>, "config.json.bak", RENAME_NOREPLACE) = 0`,
      open(100, 'config.json', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
      `100 renameat2(AT_FDCWD<${ROOT}>, "config.json.bak", AT_FDCWD<${ROOT}>, "config.json", 0) = 0`,
      open(100, 'config.json'),
    );
    assert.deepEqual([...t.reads], ['config.json']);
  });

  test('a read of a fixture swapped in is a read of the fixture, and a read after it is restored is a read of the file put back', async () => {
    const mv = (from, to) => `100 renameat2(AT_FDCWD<${ROOT}>, "${from}", AT_FDCWD<${ROOT}>, "${to}", 0) = 0`;
    const swapIn = [mv('config.json', 'config.json.bak'), mv('config.test.json', 'config.json')];
    const swapped = await parse(...swapIn, open(100, 'config.json'));
    assert.deepEqual([...swapped.reads], ['config.test.json']);
    const restored = await parse(...swapIn, mv('config.json', 'config.test.json'), mv('config.json.bak', 'config.json'), open(100, 'config.json'));
    assert.deepEqual([...restored.reads], ['config.json']);
  });

  test('a rename that swaps two files leaves each name holding the other file', async () => {
    const swap = `100 renameat2(AT_FDCWD<${ROOT}>, "a.txt", AT_FDCWD<${ROOT}>, "b.txt", RENAME_EXCHANGE) = 0`;
    const once = await parse(swap, open(100, 'a.txt'));
    assert.deepEqual([...once.reads], ['b.txt']);
    const other = await parse(swap, open(100, 'b.txt'));
    assert.deepEqual([...other.reads], ['a.txt']);
    const back = await parse(swap, swap, open(100, 'a.txt'));
    assert.deepEqual([...back.reads], ['a.txt']);
  });

  test('a folder removed, probed and made again is no probe', async () => {
    const t = await parse(
      `100 unlinkat(AT_FDCWD<${ROOT}>, "tmp/cfg", AT_REMOVEDIR) = 0`,
      `100 newfstatat(AT_FDCWD<${ROOT}>, "tmp/cfg", 0x7ffc1, 0) = ${ENOENT}`,
      `100 mkdir("tmp/cfg", 0777) = 0`,
      `100 newfstatat(AT_FDCWD<${ROOT}>, "tmp/d2", 0x7ffc1, 0) = ${ENOENT}`,
      `100 mkdirat(AT_FDCWD<${ROOT}>, "tmp/d2", 0777) = 0`,
    );
    assert.deepEqual([...t.probes], []);
    assert.deepEqual([...t.writes].sort(), ['tmp/cfg', 'tmp/d2']);
  });

  test('an O_TMPFILE open of a folder reads nothing', async () => {
    const t = await parse(
      open(100, 'tmp', 'O_RDWR|O_EXCL|O_NOFOLLOW|O_CLOEXEC|O_TMPFILE, 0600', `7<${ROOT}/tmp/#719>(deleted)`),
      open(100, 'gone', 'O_RDWR|O_CLOEXEC|O_TMPFILE, 0600', ENOENT),
    );
    assert.deepEqual([...t.reads], []);
    assert.deepEqual([...t.probes], []);
  });

  test("a bracket or a comma in a descriptor's folder name does not split the arguments", async () => {
    const t = await parse(
      `100 openat(3<${ROOT}/odd(dir>, "f.txt", O_RDONLY|O_CLOEXEC) = 4<${ROOT}/odd(dir/f.txt>`,
      `100 openat(3<${ROOT}/x]y>, "g.txt", O_RDONLY) = 4`,
      `100 openat(3<${ROOT}/a,b{>, "h.txt", O_RDONLY) = 4`,
      `100 openat(3<${ROOT}/a\\76b>, "i.txt", O_RDONLY) = 4`,
    );
    assert.deepEqual([...t.reads].sort(), ['a,b{/h.txt', 'a>b/i.txt', 'odd(dir/f.txt', 'x]y/g.txt']);
  });
});

describe('stamp.mjs: the trace parser follows symlinks on disk', () => {
  test('a read through a symlinked folder or file is a read of the link and of the file it reaches', async () => {
    const { parseTrace } = await lib();
    const root = realpathSync(makeLinkedRepo(LINKED));
    symlinkSync('/etc', join(root, 'web/etc'));
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "web/fonts/a.txt", O_RDONLY) = 3`,
        `100 openat(AT_FDCWD<${root}/web>, "app.js", O_RDONLY) = 3`,
        `100 openat(AT_FDCWD<${root}>, "web/etc/hostname", O_RDONLY) = 3`,
        `100 openat(AT_FDCWD<${root}>, "web/fonts/b.txt", O_RDONLY) = -1 ENOENT (No such file or directory)`,
      ].join('\n'),
      root,
    );
    assert.deepEqual([...t.reads].sort(), ['shared/app.js', 'shared/fonts/a.txt', 'web/app.js', 'web/etc', 'web/fonts']);
    assert.deepEqual([...t.probes], ['shared/fonts/b.txt']);
    assert.equal(t.external, 1, 'a link out of the repo reaches a file outside it, which is not a read');
  });

  test('a chdir, an open of a folder and a readlink that cross a linked folder each read the link', async () => {
    const { parseTrace } = await lib();
    const root = realpathSync(makeLinkedRepo(LINKED));
    const crossings = {
      chdir: [`100 chdir("${root}/web/fonts") = 0`, `100 openat(AT_FDCWD<${root}/shared/fonts>, "a.txt", O_RDONLY) = 3`],
      folder: [`100 openat(AT_FDCWD<${root}>, "web/fonts", O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY) = 3`],
      readlink: [`100 readlink("${root}/web/fonts", "../shared/fonts", 4096) = 15`],
      readlinkat: [`100 readlinkat(AT_FDCWD<${root}/web>, "fonts", "../shared/fonts", 4096) = 15`],
    };
    for (const [name, lines] of Object.entries(crossings)) {
      const t = parseTrace(lines.join('\n'), root);
      assert.ok(t.reads.has('web/fonts'), `${name}: ${[...t.reads]}`);
    }
  });

  test('a `..` after a linked folder leads out of the folder the link reaches', async () => {
    const { parseTrace } = await lib();
    const root = realpathSync(makeLinkedRepo(LINKED, { 'shared/a.txt': 's\n', 'web/a.txt': 'w\n' }));
    const t = parseTrace(`100 openat(AT_FDCWD<${root}>, "web/fonts/../a.txt", O_RDONLY) = 3`, root);
    assert.deepEqual([...t.reads].sort(), ['shared/a.txt', 'web/fonts']);
  });

  test('a file written and renamed through a linked folder is its own output under its real path', async () => {
    const { parseTrace } = await lib();
    const root = realpathSync(makeLinkedRepo(LINKED));
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "web/fonts/t.tmp", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3`,
        `100 renameat2(AT_FDCWD<${root}>, "web/fonts/t.tmp", AT_FDCWD<${root}>, "web/fonts/gen.txt", RENAME_NOREPLACE) = 0`,
        `100 openat(AT_FDCWD<${root}>, "shared/fonts/gen.txt", O_RDONLY) = 3`,
      ].join('\n'),
      root,
    );
    assert.deepEqual([...t.reads], []);
    assert.ok(t.writes.has('shared/fonts/gen.txt'));
  });

  test('a write through a symlinked folder is a write of the file it reaches, and reading it back is no read', async () => {
    const { parseTrace } = await lib();
    const root = realpathSync(makeLinkedRepo(LINKED));
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "web/fonts/new.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3`,
        `100 openat(AT_FDCWD<${root}>, "shared/fonts/new.txt", O_RDONLY) = 3`,
      ].join('\n'),
      root,
    );
    assert.ok(t.writes.has('shared/fonts/new.txt'));
    assert.deepEqual([...t.reads], []);
  });
});

describe('stamp.mjs: the trace parser reads links as they stood at each call', () => {
  /** A repo holding config.json and shared/a.txt, with `links` made after the commit, as a task would. */
  const repoWith = (links = {}, dirs = []) => {
    const root = realpathSync(makeRepo({ t: PASS }, { 'config.json': '{}\n', 'shared/a.txt': 'a\n' }));
    for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
    for (const [at, to] of Object.entries(links)) symlinkSync(to, join(root, at));
    return root;
  };
  const before = (...files) => ({ existed: (f) => files.includes(f) });

  test('a write to a path the task later makes a link to a repo file is a write of that path, not of the file', async () => {
    const { parseTrace } = await lib();
    const root = repoWith({ 'config.local': 'config.json' });
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "config.local", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${root}/config.local>`,
        `101 unlinkat(AT_FDCWD<${root}>, "config.local", 0) = 0`,
        `102 symlinkat("config.json", AT_FDCWD<${root}>, "config.local") = 0`,
        `103 openat(AT_FDCWD<${root}>, "config.json", O_RDONLY) = 3<${root}/config.json>`,
      ].join('\n'),
      root,
      before('config.json', 'shared/a.txt'),
    );
    assert.ok(!t.writes.has('config.json'));
    assert.deepEqual([...t.reads], ['config.json']);
  });

  test('a read through a tracked link to a folder reaches a hard link the task made there', async () => {
    const { parseTrace } = await lib();
    const root = repoWith({ o: 'out' }, ['out']);
    const t = parseTrace(
      [
        `100 linkat(AT_FDCWD<${root}>, "config.json", AT_FDCWD<${root}>, "out/b.txt", 0) = 0`,
        `101 openat(AT_FDCWD<${root}>, "o/b.txt", O_RDONLY) = 3<${root}/out/b.txt>`,
      ].join('\n'),
      root,
      before('config.json', 'shared/a.txt', 'o'),
    );
    assert.deepEqual([...t.reads].sort(), ['config.json', 'o']);
  });

  test('a path probed while absent and then made a link by the task is no probe', async () => {
    const { parseTrace } = await lib();
    const root = repoWith({ 'build/src': '../shared' }, ['build']);
    const t = parseTrace(
      [
        `100 newfstatat(AT_FDCWD<${root}>, "build/src", 0x7ffc1, 0) = -1 ENOENT (No such file or directory)`,
        `101 symlinkat("../shared", AT_FDCWD<${root}>, "build/src") = 0`,
      ].join('\n'),
      root,
      before('config.json', 'shared/a.txt'),
    );
    assert.deepEqual([...t.probes], []);
  });

  test('a path whose name holds a flag is read by its flags argument alone', async () => {
    const { parseTrace } = await lib();
    const t = parseTrace(
      [
        '100 openat(AT_FDCWD</repo>, "docs/O_TMPFILE.md", O_RDONLY) = 3',
        '100 open("/repo/docs/O_WRONLY.md", O_RDONLY) = 3',
        '100 openat2(AT_FDCWD</repo>, "docs/O_TRUNC.md", {flags=O_RDONLY|O_CLOEXEC, mode=0, resolve=0}, 24) = 3',
      ].join('\n'),
      '/repo',
    );
    assert.deepEqual([...t.reads].sort(), ['docs/O_TMPFILE.md', 'docs/O_TRUNC.md', 'docs/O_WRONLY.md']);
    assert.deepEqual([...t.writes], []);
  });
});

describe('stamp.mjs: the trace parser acts on names the task removes or renames', () => {
  // Each case leaves the disk as the task would leave it, since links are read from there.
  const repoAt = (files = {}) => realpathSync(makeLinkedRepo(LINKED, { 'default.json': '{}\n', 'gen.txt': 'g\n', ...files }));
  const tracked = (root) => {
    const files = git(root, 'ls-files').split('\n');
    return { existed: (f) => files.includes(f) };
  };

  test('a link the task makes, removes and replaces with a file does not hide a read of its old target', async () => {
    const { parseTrace } = await lib();
    const root = repoAt();
    writeFileSync(join(root, 'config.json'), 'x\n');
    const t = parseTrace(
      [
        `100 symlinkat("default.json", AT_FDCWD<${root}>, "config.json") = 0`,
        `101 unlinkat(AT_FDCWD<${root}>, "config.json", 0) = 0`,
        `102 openat(AT_FDCWD<${root}>, "config.json", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${root}/config.json>`,
        `103 openat(AT_FDCWD<${root}>, "default.json", O_RDONLY) = 3<${root}/default.json>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.ok(!t.writes.has('default.json'));
    assert.deepEqual([...t.reads], ['default.json']);
  });

  test('a read through an ignored link the task then removes and remakes reads the link and what it reaches', async () => {
    const { parseTrace } = await lib();
    const root = repoAt({ 'shared/x': 'x\n', '.gitignore': 'build/\n' });
    mkdirSync(join(root, 'build'));
    symlinkSync('../shared', join(root, 'build/shared'));
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "build/shared/x", O_RDONLY) = 3<${root}/shared/x>`,
        `101 unlinkat(AT_FDCWD<${root}>, "build/shared", 0) = 0`,
        `102 symlinkat("../shared", AT_FDCWD<${root}>, "build/shared") = 0`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads].sort(), ['build/shared', 'shared/x']);
  });

  test('a read through a tracked link the task renamed reads the link and what it reaches', async () => {
    const { parseTrace } = await lib();
    const root = repoAt();
    renameSync(join(root, 'web/fonts'), join(root, 'web/f2'));
    const t = parseTrace(
      [
        `100 renameat2(AT_FDCWD<${root}>, "web/fonts", AT_FDCWD<${root}>, "web/f2", RENAME_NOREPLACE) = 0`,
        `101 openat(AT_FDCWD<${root}>, "web/f2/a.txt", O_RDONLY) = 3<${root}/shared/fonts/a.txt>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads].sort(), ['shared/fonts/a.txt', 'web/fonts']);
  });

  test('a read through a tracked link before the task renames it reads the link and what it reaches', async () => {
    const { parseTrace } = await lib();
    const root = repoAt();
    renameSync(join(root, 'web/fonts'), join(root, 'web/f2'));
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "web/fonts/a.txt", O_RDONLY) = 3<${root}/shared/fonts/a.txt>`,
        `101 renameat2(AT_FDCWD<${root}>, "web/fonts", AT_FDCWD<${root}>, "web/f2", RENAME_NOREPLACE) = 0`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads].sort(), ['shared/fonts/a.txt', 'web/fonts']);
  });

  test('a tracked file removed and made again, plainly or with O_EXCL, is no read of itself', async () => {
    const { parseTrace } = await lib();
    const root = repoAt();
    for (const flags of ['O_WRONLY|O_CREAT|O_EXCL', 'O_WRONLY|O_CREAT|O_TRUNC', 'O_RDWR|O_CREAT']) {
      const t = parseTrace(
        [
          `100 unlinkat(AT_FDCWD<${root}>, "gen.txt", 0) = 0`,
          `101 openat(AT_FDCWD<${root}>, "src/a.txt", O_RDONLY) = 3<${root}/src/a.txt>`,
          `101 openat(AT_FDCWD<${root}>, "gen.txt", ${flags}, 0644) = 4<${root}/gen.txt>`,
          `102 openat(AT_FDCWD<${root}>, "gen.txt", O_RDONLY) = 3<${root}/gen.txt>`,
        ].join('\n'),
        root,
        tracked(root),
      );
      assert.deepEqual([...t.reads], ['src/a.txt'], flags);
    }
  });

  test('an O_EXCL open that makes a file is no read of it, even where git tracked one', async () => {
    const { parseTrace } = await lib();
    const root = repoAt();
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "gen.txt", O_RDWR|O_CREAT|O_EXCL, 0644) = 4<${root}/gen.txt>`,
        `101 openat(AT_FDCWD<${root}>, "gen.txt", O_RDONLY) = 3<${root}/gen.txt>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads], []);
  });

  test('a link made in a folder the task removed and made again is followed', async () => {
    const { parseTrace } = await lib();
    const root = repoAt({ 'packages/pkg/index.js': 'i\n', '.gitignore': 'tmp/\n' });
    mkdirSync(join(root, 'tmp'));
    symlinkSync('../packages/pkg', join(root, 'tmp/pkg'));
    const t = parseTrace(
      [
        `100 unlinkat(AT_FDCWD<${root}>, "tmp", AT_REMOVEDIR) = 0`,
        `101 mkdir("tmp", 0777) = 0`,
        `102 symlinkat("../packages/pkg", AT_FDCWD<${root}>, "tmp/pkg") = 0`,
        `103 openat(AT_FDCWD<${root}>, "tmp/pkg/index.js", O_RDONLY) = 3<${root}/packages/pkg/index.js>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads], ['packages/pkg/index.js']);
  });

  test('a link made in a folder made where the task renamed one away is followed', async () => {
    const { parseTrace } = await lib();
    const root = repoAt({ 'dist/keep': 'd\n' });
    renameSync(join(root, 'dist'), join(root, 'dist.old'));
    mkdirSync(join(root, 'dist'));
    symlinkSync('../src', join(root, 'dist/src'));
    const t = parseTrace(
      [
        `100 renameat2(AT_FDCWD<${root}>, "dist", AT_FDCWD<${root}>, "dist.old", RENAME_NOREPLACE) = 0`,
        `101 mkdir("dist", 0777) = 0`,
        `102 symlinkat("../src", AT_FDCWD<${root}>, "dist/src") = 0`,
        `103 openat(AT_FDCWD<${root}>, "dist/src/a.txt", O_RDONLY) = 3<${root}/src/a.txt>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('a link made where the task removed a folder is not followed by a read before', async () => {
    const { parseTrace } = await lib();
    const root = repoAt({ 'shared/x': 'x\n', '.gitignore': 'build/\n' });
    mkdirSync(join(root, 'build'));
    symlinkSync('../shared', join(root, 'build/out'));
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "build/out/x", O_RDONLY) = 3<${root}/build/out/x>`,
        `101 unlinkat(AT_FDCWD<${root}/build/out>, "x", 0) = 0`,
        `101 unlinkat(AT_FDCWD<${root}>, "build/out", AT_REMOVEDIR) = 0`,
        `102 symlinkat("../shared", AT_FDCWD<${root}>, "build/out") = 0`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads], ['build/out/x']);
  });

  test('a tracked file the task removes and git writes back is read as the tracked file', async () => {
    const { parseTrace } = await lib();
    const root = repoAt();
    const t = parseTrace(
      [
        `100 unlinkat(AT_FDCWD<${root}>, "gen.txt", 0) = 0`,
        `101 execve("/usr/bin/git", ["git", "checkout", "-q", "--", "gen.txt"], 0x5 /* 9 vars */) = 0`,
        `101 openat(AT_FDCWD<${root}>, "gen.txt", O_WRONLY|O_CREAT|O_EXCL, 0666) = 4<${root}/gen.txt>`,
        `102 openat(AT_FDCWD<${root}>, "gen.txt", O_RDONLY) = 3<${root}/gen.txt>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads], ['gen.txt']);
  });

  test('a read under a folder renamed onto one the task removed reads what was under the renamed one', async () => {
    const { parseTrace } = await lib();
    const root = repoAt({ 'out/x': 'o\n', 'staging/x': 's\n' });
    rmSync(join(root, 'out'), { recursive: true });
    renameSync(join(root, 'staging'), join(root, 'out'));
    const t = parseTrace(
      [
        `100 unlinkat(AT_FDCWD<${root}/out>, "x", 0) = 0`,
        `100 unlinkat(AT_FDCWD<${root}>, "out", AT_REMOVEDIR) = 0`,
        `101 renameat2(AT_FDCWD<${root}>, "staging", AT_FDCWD<${root}>, "out", RENAME_NOREPLACE) = 0`,
        `102 openat(AT_FDCWD<${root}>, "out/x", O_RDONLY) = 3<${root}/out/x>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads], ['staging/x']);
  });

  test('a read under two folders the task swapped reads what was under the other one', async () => {
    const { parseTrace } = await lib();
    const root = repoAt({ 'out/x': 'o\n', 'staging/x': 's\n' });
    const t = parseTrace(
      [
        `100 openat(AT_FDCWD<${root}>, "out/y", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${root}/out/y>`,
        `101 renameat2(AT_FDCWD<${root}>, "out", AT_FDCWD<${root}>, "staging", RENAME_EXCHANGE) = 0`,
        `102 openat(AT_FDCWD<${root}>, "out/x", O_RDONLY) = 3<${root}/out/x>`,
        `103 openat(AT_FDCWD<${root}>, "staging/y", O_RDONLY) = 3<${root}/staging/y>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.deepEqual([...t.reads], ['staging/x']);
  });

  test('a write in a folder the task made, before a link takes its name, is not a write through the link', async () => {
    const { parseTrace } = await lib();
    const root = repoAt({ 'shared/a': 'a\n' });
    symlinkSync('shared', join(root, 'scratch'));
    const t = parseTrace(
      [
        `100 mkdir("scratch", 0777) = 0`,
        `101 openat(AT_FDCWD<${root}>, "scratch/a", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${root}/scratch/a>`,
        `102 unlinkat(AT_FDCWD<${root}/scratch>, "a", 0) = 0`,
        `102 unlinkat(AT_FDCWD<${root}>, "scratch", AT_REMOVEDIR) = 0`,
        `103 symlinkat("shared", AT_FDCWD<${root}>, "scratch") = 0`,
        `104 openat(AT_FDCWD<${root}>, "shared/a", O_RDONLY) = 3<${root}/shared/a>`,
      ].join('\n'),
      root,
      tracked(root),
    );
    assert.ok(!t.writes.has('shared/a'));
    assert.deepEqual([...t.reads], ['shared/a']);
  });

  test('a stat through a link that leaves the repo is no read of the link, and an open through it is', async () => {
    const { parseTrace } = await lib();
    const root = repoAt();
    symlinkSync('/etc', join(root, 'web/ext'));
    const stat = parseTrace(`100 newfstatat(AT_FDCWD<${root}>, "web/ext/.", {st_mode=S_IFDIR|0755, st_size=4096, ...}, 0) = 0`, root);
    assert.deepEqual([...stat.reads], []);
    const read = parseTrace(`100 openat(AT_FDCWD<${root}>, "web/ext/hostname", O_RDONLY) = 3</etc/hostname>`, root);
    assert.deepEqual([...read.reads], ['web/ext']);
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
});

describe('stamp.mjs: a traced run, end to end', async () => {
  const { straceAvailable } = await lib().catch(() => ({ straceAvailable: () => false }));
  const skip = existsSync(SCRIPT) && !straceAvailable() ? 'strace is absent or cannot trace here' : false;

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

  test('a file moved away and back, then read, is a read, and blocks the stamp', { skip }, () => {
    const run = 'cat src/a.txt; mv config.json config.json.bak; mv config.json.bak config.json; cat config.json';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'config.json': '{}\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+config\.json\n/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a read after a rename that swaps two files is a read of the other file, and blocks the stamp', { skip: noSwap }, () => {
    const run = `python3 -c "${swap}" && cat a.txt keep.txt`;
    const repo = makeRepo({ t: { run, inputs: ['keep.txt'] } }, { 'keep.txt': 'k\n', 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+b\.txt\n/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('an ignored folder removed, probed and made again is no probe under --strict', { skip }, () => {
    const run = 'rm -rf tmp/cfg && (test -e tmp/cfg || mkdir tmp/cfg) && cat keep.txt';
    const repo = makeRepo({ t: { run, inputs: ['keep.txt'] } }, { 'keep.txt': 'k\n', '.gitignore': 'tmp/\n', 'tmp/cfg/x': 'x\n' });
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

  test('a stand-in written while a file is moved away does not hide the read after the move back', { skip }, () => {
    const run = 'cat src/a.txt; mv config.json config.json.bak; echo tmp > config.json; mv config.json.bak config.json; cat config.json';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'config.json': '{}\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+config\.json\n/);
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

  test('a read through a tracked link to a folder of a hard link the task made there blocks the stamp', { skip }, () => {
    const repo = configRepo('ln config.json out/b.txt; cat o/b.txt', ['shared/**', 'o'], { 'out/.keep': '' });
    symlinkSync('out', join(repo, 'o'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'link');
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /READ BUT NOT DECLARED[^\n]*\n\s+config\.json\n/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a path probed while absent and then made a link by the task does not refuse a strict stamp', { skip }, () => {
    const repo = configRepo('cat config.json; test -e build/src || ln -s ../shared build/src', ['config.json'], {
      'build/.keep': '',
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
  const faultRepo = (run, inputs = ['keep.txt'], files = {}, covered) =>
    makeLinkedRepo(
      { run, inputs, ...(covered && { covered }) },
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
  const undeclared = (out) => (out.match(/READ BUT NOT DECLARED[^\n]*\n((?:\s{6}\S.*\n)*)/)?.[1] ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

  test('a link the task makes, removes and replaces with a file does not hide a read of its old target', { skip }, () => {
    const repo = faultRepo('ln -s default.json config.json; rm config.json; echo x > config.json; cat default.json', ['keep.txt'], {
      '.gitignore': 'config.json\n',
    });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['default.json']);
  });

  test('a read through an ignored link the task removes and remakes is a read of the link and of what it reaches', { skip }, () => {
    const repo = faultRepo('cat build/shared/x; rm build/shared; ln -s ../shared build/shared', ['keep.txt'], { '.gitignore': 'build/\n' });
    mkdirSync(join(repo, 'build'));
    symlinkSync('../shared', join(repo, 'build/shared'));
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['build/shared', 'shared/x']);

    config(repo, { t: { run: 'cat build/shared/x; rm build/shared; ln -s ../shared build/shared', inputs: ['keep.txt'], covered: ['build/**'] } });
    const still = stamp(repo, ['run']);
    assert.equal(still.status, 1, still.out);
    assert.deepEqual(undeclared(still.out), ['shared/x']);
  });

  test('a read through a tracked link the task renamed is a read of the link and of what it reaches', { skip }, () => {
    const repo = faultRepo('mv web/fonts web/f2; cat web/f2/a.txt; mv web/f2 web/fonts');
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['shared/fonts/a.txt', 'web/fonts']);
  });

  test('a tracked file removed and made again with O_EXCL is no read of itself', { skip }, () => {
    const repo = faultRepo('rm gen.txt; cp src/a.txt gen.txt; cat gen.txt', ['src/a.txt']);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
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

  test('a read through a link made in a folder the task removed and made again blocks the stamp', { skip }, () => {
    const run = 'rm -rf tmp && mkdir tmp && ln -s ../packages/pkg tmp/pkg && cat tmp/pkg/index.js';
    const repo = faultRepo(run, ['keep.txt'], { '.gitignore': 'tmp/\n' }, ['tmp/**']);
    mkdirSync(join(repo, 'tmp'));
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['packages/pkg/index.js']);
  });

  test('a read through a link made in a folder made where the task renamed one away blocks the stamp', { skip }, () => {
    const run = 'mv dist dist.old && mkdir dist && ln -s ../src dist/src && cat dist/src/a.txt';
    const repo = faultRepo(run, ['keep.txt'], {}, ['dist/**', 'dist.old/**']);
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['src/a.txt']);
  });

  test('a read in a folder the task then removes and makes a link is stamped', { skip }, () => {
    const run = 'cat build/out/x && rm -rf build/out && ln -s ../shared build/out';
    const repo = faultRepo(run, ['keep.txt'], { '.gitignore': 'build/\n' }, ['build/**']);
    write(repo, 'build/out/x', 'x\n');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').traced, true);
  });

  test('a read of a tracked file the task removes and git puts back blocks the stamp', { skip }, () => {
    const repo = faultRepo('rm gen.txt && git checkout -q -- gen.txt && cat gen.txt');
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.ok(undeclared(blocked.out).includes('gen.txt'), blocked.out);
  });

  test('a read under a folder renamed onto one the task removed blocks the stamp, and names the renamed file', { skip }, () => {
    const repo = faultRepo('rm -rf out && mv staging out && cat out/x');
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['staging/x']);
  });

  test('a read of a file after a link takes the name of a folder the task wrote in blocks the stamp', { skip }, () => {
    const run = 'mkdir scratch && echo x > scratch/a && rm -rf scratch && ln -s shared scratch && cat shared/a';
    const repo = faultRepo(run, ['keep.txt'], {}, ['scratch', 'scratch/**']);
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1, blocked.out);
    assert.deepEqual(undeclared(blocked.out), ['shared/a']);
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
    const commit = (work) => runStep('Commit stamps', { HOME: work }, work);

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
