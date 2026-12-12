import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lib, write, config, makeRepo, stamp, stampOf, hasStamp, PASS, BUILD } from './stamp.helpers.mjs';

// stamp.mjs: audit, and the flags and config it takes, refuses or cannot run.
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
