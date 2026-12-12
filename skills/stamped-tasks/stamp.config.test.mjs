import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lib, git, write, config, makeRepo, stamp, stampOf, hasStamp, PASS, BUILD, undeclared, traceNeeds } from './stamp.helpers.mjs';

// stamp.mjs: audit, the flags and config it takes or refuses, a task left to a named runner,
// and a task it cannot run under a trace.
// stamp.helpers.mjs holds what the files share.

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

  for (const flag of ['--require-runner', '--require-runner=']) {
    test(`check ${flag} with no value exits 2 and names the flag`, () => {
      const r = stamp(stamped(), ['check', flag]);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /--require-runner/);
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

  test('with no runner named, check --require-traced prints a fresh untraced deferred stamp as DEFERRED and exits 0, as run skips it', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['src/a.txt'], local: 'defer' } });
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamp');
    const r = stamp(repo, ['check', '--require-traced']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /DEFERRED\s+t\b.*named runner/);
    assert.doesNotMatch(r.out, /UNTRACED|need "stamp run"/);
    const ci = stamp(repo, ['check', '--require-traced'], named);
    assert.equal(ci.status, 1, ci.out);
    assert.match(ci.out, /UNTRACED\s+t\b/);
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

  test('a stamp left with merge conflict markers is UNREADABLE, and check fails on it with or without a runner named', () => {
    const repo = makeRepo({ t: DEFER });
    assert.equal(stamp(repo, ['run', '--no-trace', 't']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamp');
    rmSync(join(repo, 'log.txt'));
    const file = join(repo, '.stamps', 't.json');
    writeFileSync(file, `<<<<<<< HEAD\n${readFileSync(file, 'utf-8')}=======\n>>>>>>> x\n`);
    for (const env of [{}, named]) {
      const r = stamp(repo, ['check'], env);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /UNREADABLE\s+t\b.*\.stamps\/t\.json/);
      assert.doesNotMatch(r.out, /DEFERRED/);
    }
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /DEFERRED\s+t\b.*\.stamps\/t\.json.*Fix or delete the file, or name the task to run it here/, 'run with no task named leaves it, as it leaves a missing stamp, and names the file');
    assert.equal(ran(repo), '', 'the task did not run');
    const n = stamp(repo, ['run', '--no-trace', 't']);
    assert.equal(n.status, 0, n.out);
    assert.match(n.out, /STAMPED\s+t\b/);
    assert.equal(stamp(repo, ['check']).status, 0);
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
    const { snapshot, buildTask } = await lib();
    const repo = makeRepo({ t: PASS });
    assert.equal(snapshot(repo, buildTask('t', { ...PASS, untraceable: false }), {}).inputHash, snapshot(repo, buildTask('t', PASS), {}).inputHash);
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

// loadTasks builds each task once. A glob that starts ./ matches what it names, a key the
// script does not know is refused, and the hash of a task as it was written stays the same.
describe('stamp.mjs: each task built once from its config', async () => {
  const { skip: noTrace } = await traceNeeds();

  // Every key set, and the plainest task. The values are what the script wrote once FORMAT
  // rose to 11, so a change to how a task is built that moves the hash fails here. A change
  // that raises FORMAT on purpose sets them anew.
  const FULL = {
    run: 'mkdir -p out && cat src/a.txt > out/a.txt',
    inputs: ['src/**', '!src/b.txt'],
    covered: ['README.md'],
    scratch: ['tmp/**'],
    outputs: ['out/**'],
    env: ['MODEL'],
    tools: ['echo v1'],
    result: 'reports/r.json',
    untraceable: true,
    ci: 'trust',
    local: 'require',
  };
  test('the input hash of a fixed task on a fixed tree is the one it was', async () => {
    const repo = makeRepo({ full: FULL, pass: PASS });
    const r = stamp(repo, ['run', '--no-trace'], { MODEL: 'a' });
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 'full').inputHash, '7a5840a153cb8d12aaba0f67d7b2c9837299525eb8f12a01f59d5133eeb0c0a7');
    assert.equal(stampOf(repo, 'pass').inputHash, '7f39f6f40668024c1d08c709c3d0740b2235065f77153c4462e37c469b3f8268');
    assert.equal((await lib()).FORMAT, 11);
  });

  test('an "inputs" glob that starts ./ stamps the files it names, and check reads stale after an edit', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['./src/**'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').files), ['src/a.txt', 'src/b.txt']);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamp');
    write(repo, 'src/a.txt', 'changed\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /STALE\s+t/);
  });

  test('an "inputs" glob that starts !./ leaves out what it names', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['src/**', '!./src/b.txt'] } });
    stamp(repo, ['run', '--no-trace']);
    assert.deepEqual(Object.keys(stampOf(repo, 't').files), ['src/a.txt']);
  });

  test('an "inputs" glob that starts ./ covers a traced read', { skip: noTrace }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['./src/**'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(undeclared(r.out), []);
    assert.match(r.out, /STAMPED\s+t/);
  });

  test('a "covered" glob that starts ./ covers a traced read', { skip: noTrace }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt c.txt', inputs: ['src/**'], covered: ['./c.txt'] } }, { 'c.txt': 'c\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(undeclared(r.out), []);
    assert.match(r.out, /STAMPED\s+t/);
  });

  test('an "outputs" glob that starts ./ hashes the output, so an edit to it is ALTERED', () => {
    const repo = makeRepo({ t: { run: 'mkdir -p out && cat src/a.txt > out/a.txt', inputs: ['src/**'], outputs: ['./out/**'] } });
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').outputs), ['out/a.txt']);
    write(repo, 'out/a.txt', 'edited\n');
    assert.match(stamp(repo, ['check']).out, /ALTERED\s+t/);
  });

  for (const [key, value] of [['output', ['out/**']], ['envs', ['MODEL']], ['tool', ['echo v1']], ['input', ['src/**']]]) {
    test(`a task key "${key}" the script does not know exits 2 and names the task and the key`, () => {
      const repo = makeRepo({ t: { ...PASS, [key]: value } });
      for (const cmd of ['check', 'run']) {
        const r = stamp(repo, [cmd, '--no-trace'].slice(0, cmd === 'run' ? 2 : 1));
        assert.equal(r.status, 2, r.out);
        assert.match(r.out, new RegExp(`task "t".*"${key}"`));
        assert.doesNotMatch(r.out, /\n\s+at /);
      }
      assert.ok(!hasStamp(repo, 't'));
    });
  }

  for (const result of ['/tmp/r.json', '../r.json', 'out/../../r.json', '.', 'out/..', '.stamps/t.json', '.git/r.json', './.stamps']) {
    test(`a "result" of ${JSON.stringify(result)}, which is not a file in the repo, exits 2 and names the task`, () => {
      const r = stamp(makeRepo({ t: { ...PASS, result } }), ['check']);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /task "t".*"result"/);
    });
  }

  test('a "result" that starts ./ is read from where it names', () => {
    const repo = makeRepo({ t: { run: 'mkdir -p reports && echo \'{"ok":1}\' > reports/r.json', inputs: ['src/**'], result: './reports/r.json' } });
    write(repo, '.gitignore', 'reports/\n');
    const r = stamp(repo, ['run', '--no-trace']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(stampOf(repo, 't').result, { ok: 1 });
  });

  test('a "result" that ends in a slash names the file without it', async () => {
    const { buildTask } = await lib();
    assert.equal(buildTask('t', { ...PASS, result: 'reports/r.json/' }).result, 'reports/r.json');
  });

  test('buildTask fills the defaults and takes ./ off every glob', async () => {
    const { buildTask } = await lib();
    const t = buildTask('t', { run: 'true', inputs: ['./src/**', '!./src/b.txt'], covered: ['./c'], scratch: ['././tmp/**'], outputs: ['!./out/x', './out/**'], result: './r/./x.json' });
    assert.deepEqual(
      { inputs: t.inputs, covered: t.covered, scratch: t.scratch, outputs: t.outputs, env: t.env, tools: t.tools, result: t.result, untraceable: t.untraceable, ci: t.ci, local: t.local },
      { inputs: ['src/**', '!src/b.txt'], covered: ['c'], scratch: ['tmp/**'], outputs: ['!out/x', 'out/**'], env: [], tools: [], result: 'r/x.json', untraceable: false, ci: 'confirm', local: 'require' },
    );
    assert.equal(t.isInput('src/a.txt'), true);
    assert.equal(t.isInput('src/b.txt'), false);
    assert.equal(t.isCovered('c'), true);
    assert.equal(t.isScratch('tmp/x'), true);
    assert.equal(t.isOutput('out/a'), true);
    assert.equal(t.isOutput('out/x'), false);
    assert.deepEqual(t.definition.inputs, ['./src/**', '!./src/b.txt'], 'the hash reads the globs as the config writes them');
  });
});
