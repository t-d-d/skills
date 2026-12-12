import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lib, git, write, config, makeRepo, stamp, stampOf, hasStamp, hasCommitted, runUnenforced, runToStamps, PASS, BUILD, refusedReads, enforceNeeds, committedOf } from './stamp.helpers.mjs';

// stamp.mjs: audit, the flags and config it takes or refuses, and the keys and flags that are
// gone.
// stamp.helpers.mjs holds what the files share.

describe('stamp.mjs: audit', () => {
  test('fails when a fresh stamp says pass and the rerun fails, and writes nothing', () => {
    const repo = makeRepo({ t: { run: 'test ! -e flaky', inputs: ['src/**'] } });
    runToStamps(repo);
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
    runToStamps(repo, ['t']);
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
    const repo = makeRepo({ t: { run: 'cat note.txt > out.txt', inputs: ['src/**'], result: 'out.txt' } });
    write(repo, '.gitignore', 'out.txt\nnote.txt\n');
    write(repo, 'note.txt', 'one\n');
    runToStamps(repo);
    write(repo, 'note.txt', 'two\n');
    const r = stamp(repo, ['audit']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /agree\s+t\s+the result differs: stamped "one"\s+now\s+"two"/);
  });

  test('fails when the rerun writes an output that differs from the stamped one, and names it', () => {
    const run = 'mkdir -p out && cat src/a.txt > out/a.txt && { cat flaky >> out/a.txt 2>/dev/null || true; }';
    const repo = makeRepo({ t: { run, inputs: ['src/**'], outputs: ['out/**'] } });
    runToStamps(repo);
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
    runToStamps(repo);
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
    runUnenforced(repo);
    return repo;
  };

  for (const args of [
    ['check', '--require-trace'],
    ['check', '--force'],
    ['run', '--forse'],
    ['check', '--write'],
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

  test('run --write with a value exits 2 and names the flag', () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['run', '--write=yes']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /--write takes no value/);
    assert.ok(!hasCommitted(repo, 't'));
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

  test('a task with the "untraceable" key, now gone, exits 2, names the task, and says it is not a stamped task', () => {
    for (const value of [true, false]) {
      for (const args of [['check'], ['run'], ['list']]) {
        const r = stamp(makeRepo({ t: PASS, u: { ...PASS, untraceable: value } }), args);
        assert.equal(r.status, 2, r.out);
        assert.match(r.out, /task "u"/);
        assert.match(r.out, /"untraceable" key is gone/);
        assert.match(r.out, /a task that cannot run enforced is not a stamped task/i);
        // false was the default, so the task can run enforced and only the key goes.
        if (value) {
          assert.match(r.out, /run it as an ordinary CI step/);
        } else {
          assert.match(r.out, /delete the key/);
          assert.doesNotMatch(r.out, /CI step/);
        }
        assert.doesNotMatch(r.out, /\n\s+at /);
      }
    }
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

// The layer that said who wrote a stamp is gone: STAMP_RUNNER, the stamp's runner, check
// --require-runner and the task keys "ci" and "local". Each one a config or a command still
// names exits 2 and says so. So does each flag that asked for enforcement: run --write writes
// only enforced stamps.
describe('stamp.mjs: the keys and flags that are gone', () => {
  for (const [key, value] of [['ci', 'trust'], ['ci', 'confirm'], ['ci', 'rebuild'], ['local', 'defer'], ['local', 'require']]) {
    test(`a task with "${key}": "${value}" exits 2, names the task and the key, and says the key is gone`, () => {
      const repo = makeRepo({ t: { ...PASS, [key]: value } });
      for (const args of [['run'], ['check'], ['list']]) {
        const r = stamp(repo, args);
        assert.equal(r.status, 2, r.out);
        assert.match(r.out, new RegExp(`^stamp: task "t": the "${key}" key is gone`, 'm'));
        assert.ok(!hasStamp(repo, 't'));
      }
    });
  }

  test('a task with "ci": "rebuild" is told to leave stamp.config.json, since its outputs differ by machine', () => {
    const r = stamp(makeRepo({ t: { ...BUILD, ci: 'rebuild' } }), ['check']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /Take a task whose outputs differ by machine out of stamp\.config\.json/);
  });

  for (const arg of ['--require-runner=ci', '--require-runner', '--require-author=stamp-bot']) {
    test(`check ${arg} exits 2, says the flag is gone, and leaves who may change .stamps to a GitHub rule`, () => {
      const r = stamp(makeRepo({ t: PASS }), ['check', arg]);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, new RegExp(`^stamp: ${arg.split('=')[0]} is gone\\. Who may change \\.stamps is for a GitHub rule`, 'm'));
    });
  }

  for (const args of [
    ['check', '--require-enforced'],
    ['run', '--require-enforced'],
    ['run', '--no-enforce'],
    ['check', '--require-traced'],
    ['run', '--strict'],
    ['run', '--no-trace'],
  ]) {
    test(`${args.join(' ')} exits 2 with the line that says enforcement is no longer a flag`, () => {
      const repo = makeRepo({ t: PASS });
      const r = stamp(repo, args);
      assert.equal(r.status, 2, r.out);
      assert.equal(r.out, `stamp: ${args[1]} is gone: enforcement is no longer a flag, and \`stamp run --write\` writes only enforced stamps\n`);
      assert.ok(!hasStamp(repo, 't'));
    });
  }
});

// loadTasks builds each task once. A glob that starts ./ matches what it names, a key the
// script does not know is refused, and the hash of a task as it was written stays the same.
describe('stamp.mjs: each task built once from its config', async () => {
  const { skip: noEnforce } = await enforceNeeds();

  // Every key set, and the plainest task. The values are what the script wrote once FORMAT
  // rose to 12 (for FULL, once the "untraceable" key was gone), so a change to how a task is
  // built that moves the hash fails here. A change that raises FORMAT on purpose sets them anew.
  const FULL = {
    run: 'mkdir -p out && cat src/a.txt > out/a.txt',
    inputs: ['src/**', '!src/b.txt'],
    covered: ['README.md'],
    scratch: ['tmp/**'],
    outputs: ['out/**'],
    env: ['MODEL'],
    tools: ['echo v1'],
    result: 'reports/r.json',
  };
  test('the input hash of a fixed task on a fixed tree is the one it was', async () => {
    const repo = makeRepo({ full: FULL, pass: PASS });
    const r = runUnenforced(repo, [], { MODEL: 'a' });
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 'full').inputHash, '4034dfdb6aea8a84fbfa98b417f17dd584af5151926bedf34fff6e81ec2a855d');
    assert.equal(stampOf(repo, 'pass').inputHash, '684527c8656d65792d3bac0477f7d2d739a69436d52b82e36f51a629caf7bca3');
    assert.equal((await lib()).FORMAT, 12);
  });

  test('an "inputs" glob that starts ./ stamps the files it names, and check reads stale after an edit', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['./src/**'] } });
    const r = runToStamps(repo);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(committedOf(repo, 't').files), ['src/a.txt', 'src/b.txt']);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamp');
    write(repo, 'src/a.txt', 'changed\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /STALE\s+t/);
  });

  test('an "inputs" glob that starts !./ leaves out what it names', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['src/**', '!./src/b.txt'] } });
    runUnenforced(repo);
    assert.deepEqual(Object.keys(stampOf(repo, 't').files), ['src/a.txt']);
  });

  test('an "inputs" glob that starts ./ covers an enforced read', { skip: noEnforce }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['./src/**'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(refusedReads(r.out), []);
    assert.match(r.out, /STAMPED\s+t/);
  });

  test('a "covered" glob that starts ./ covers an enforced read', { skip: noEnforce }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt c.txt', inputs: ['src/**'], covered: ['./c.txt'] } }, { 'c.txt': 'c\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(refusedReads(r.out), []);
    assert.match(r.out, /STAMPED\s+t/);
  });

  test('an "outputs" glob that starts ./ hashes the output, so an edit to it is ALTERED', () => {
    const repo = makeRepo({ t: { run: 'mkdir -p out && cat src/a.txt > out/a.txt', inputs: ['src/**'], outputs: ['./out/**'] } });
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').outputs), ['out/a.txt']);
    write(repo, 'out/a.txt', 'edited\n');
    assert.match(stamp(repo, ['check']).out, /ALTERED\s+t/);
  });

  for (const [key, value] of [['output', ['out/**']], ['envs', ['MODEL']], ['tool', ['echo v1']], ['input', ['src/**']]]) {
    test(`a task key "${key}" the script does not know exits 2 and names the task and the key`, () => {
      const repo = makeRepo({ t: { ...PASS, [key]: value } });
      for (const cmd of ['check', 'run']) {
        const r = stamp(repo, [cmd]);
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
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(stampOf(repo, 't').result, { ok: 1 });
  });

  test('a "result" that ends in a slash names the file without it', async () => {
    const { buildTask } = await lib();
    assert.equal(buildTask('t', { ...PASS, result: 'reports/r.json/' }).result, 'reports/r.json');
  });

  test('buildTask fills the defaults and takes ./ off every glob', async () => {
    const { buildTask } = await lib();
    const t = buildTask('t', { run: 'true', inputs: ['./src/**', '!./src/b.txt'], covered: ['./c'], scratch: ['././tmp/**'], outputs: ['./out/**', './o/x'], result: './r/./x.json' });
    assert.deepEqual(
      { inputs: t.inputs, covered: t.covered, scratch: t.scratch, outputs: t.outputs, env: t.env, tools: t.tools, result: t.result },
      { inputs: ['src/**', '!src/b.txt'], covered: ['c'], scratch: ['tmp/**'], outputs: ['out/**', 'o/x'], env: [], tools: [], result: 'r/x.json' },
    );
    assert.equal(t.isInput('src/a.txt'), true);
    assert.equal(t.isInput('src/b.txt'), false);
    assert.equal(t.isCovered('c'), true);
    assert.equal(t.isScratch('tmp/x'), true);
    assert.equal(t.isOutput('out/a'), true);
    assert.equal(t.isOutput('o/x'), true);
    assert.equal(t.isOutput('o/y'), false);
    assert.deepEqual(t.definition.inputs, ['./src/**', '!./src/b.txt'], 'the hash reads the globs as the config writes them');
  });
});

// Where this machine cannot enforce a task's globs, a plain run says what is missing and
// remembers a pass that says it was not enforced. STAMP_LANDLOCK_MAX_ABI makes run act as if
// the kernel's Landlock ABI were at most its value.
describe('stamp.mjs: a run that cannot enforce, and discover', () => {
  test('with the ABI forced below 2, a plain run remembers enforced: false and says why, and check passes on it', () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['run'], { STAMP_LANDLOCK_MAX_ABI: '1' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^note: enforcing a task's globs needs (?:Landlock ABI 2 or later|a kernel with Landlock|python3|Linux)[^\n]*\. Tasks run unenforced, and their stamps say so\.$/m);
    assert.equal(stampOf(repo, 't').enforced, false);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  for (const args of [['discover'], ['discover', 't', 'u'], ['discover', 't', '--force'], ['discover', '--write', 't']]) {
    test(`${args.join(' ')} exits 2: discover takes one task name and no flag`, () => {
      const repo = makeRepo({ t: PASS, u: PASS });
      const r = stamp(repo, args);
      assert.equal(r.status, 2, r.out);
      assert.doesNotMatch(r.out, /^RUN/m, 'no task ran');
    });
  }

  for (const [key, glob] of [['scratch', '.git/**'], ['outputs', '.stamps/x.json'], ['scratch', './.git/hooks/']]) {
    test(`a "${key}" glob ${glob} under .git or .stamps exits 2`, () => {
      const repo = makeRepo({ t: { ...PASS, [key]: [glob] } });
      const r = stamp(repo, ['check']);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, new RegExp(`task "t": "${key}" may not name a path under \\.git or \\.stamps`));
    });
  }

  test('a "scratch" glob that matches a tracked file exits 2 before any task runs, and names the task, the glob and the file', () => {
    const repo = makeRepo({ a: { run: 'echo ran > ran.txt', inputs: ['src/**'] }, t: { ...PASS, scratch: ['src/**'] } }, { '.gitignore': 'ran.txt\n' });
    for (const args of [['run'], ['run', '--write'], ['audit'], ['discover', 't']]) {
      const r = stamp(repo, args);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.out}`);
      assert.match(r.out, /task "t": its "scratch" glob "src\/\*\*" matches src\/a\.txt, which git tracks/);
      assert.ok(!existsSync(join(repo, 'ran.txt')), 'a task ran');
      assert.ok(existsSync(join(repo, 'src/a.txt')), 'scratch was emptied');
    }
  });
});

describe('stamp.mjs: what run sets up before a task, enforced or not', () => {
  test('a missing output file named with no wildcard is made older than any input, so a make-style build still builds it', () => {
    const run = '[ docs/api.md -nt src/a.txt ] || cp src/a.txt docs/api.md';
    const repo = makeRepo({ t: { run, inputs: ['src/**'], outputs: ['docs/api.md'] } });
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').outputs), ['docs/api.md']);
  });

  test('emptying scratch leaves a nested repo\'s .git alone, whatever the glob matches', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt', inputs: ['src/**'], scratch: ['vendor/**'] } }, { '.gitignore': 'vendor/\n' });
    write(repo, 'vendor/lib/.git/logs/HEAD', 'reflog\n');
    write(repo, 'logs/old.txt', 'old\n');
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(join(repo, 'vendor/lib/.git/logs/HEAD'), 'utf-8'), 'reflog\n');
    assert.ok(!existsSync(join(repo, 'vendor/old.txt')));
  });
});

// The kernel grants a folder whole or not at all, so "scratch" and "outputs" name a folder as
// P/** or a file by its name, and any other entry exits 2 before a task runs.
describe('stamp.mjs: the forms "scratch" and "outputs" take', async () => {
  const { skip } = await enforceNeeds();
  const WHY = 'scratch and outputs name a whole folder as P/\\*\\* or a file by its name, since the kernel grants a folder whole or not at all';

  for (const [key, list, entry] of [
    ['scratch', ['build/**', '!build/vendor/**'], '!build/vendor/**'],
    ['outputs', ['docs/*.html'], 'docs/*.html'],
    ['outputs', ['./docs/*.html'], './docs/*.html'],
    ['outputs', ['**'], '**'],
    ['scratch', ['*/cache/**'], '*/cache/**'],
  ]) {
    test(`${key} ${JSON.stringify(list)} exits 2 before any task runs, naming the task, the key and ${entry}`, () => {
      const repo = makeRepo({ a: { run: 'echo ran > ran.txt', inputs: ['src/**'] }, t: { ...PASS, [key]: list } });
      const r = runUnenforced(repo);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, new RegExp(`task "t": "${key}" entry ${JSON.stringify(entry).replace(/[*!]/g, '\\$&')}: ${WHY}`));
      assert.ok(!existsSync(join(repo, 'ran.txt')));
    });
  }

  test('scratch build/** lets an enforced task make a file in a folder under build', { skip }, () => {
    const repo = makeRepo({ t: { run: 'mkdir -p build/sub && echo x > build/sub/out.txt && cat src/a.txt', inputs: ['src/**'], scratch: ['build/**'] } }, { '.gitignore': 'build/\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(join(repo, 'build/sub/out.txt'), 'utf-8'), 'x\n');
  });

  test('outputs docs/** lets an enforced task make a new file under docs', { skip }, () => {
    const repo = makeRepo({ t: { run: 'tr a-z A-Z < src/a.txt > docs/new.html', inputs: ['src/**'], outputs: ['docs/**'] } }, { 'docs/old.html': 'old\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.ok(existsSync(join(repo, 'docs/new.html')));
    assert.ok(Object.keys(stampOf(repo, 't').outputs).includes('docs/new.html'));
  });

  test('outputs docs/index.html and inputs with a ! pattern are accepted', () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt > docs/index.html', inputs: ['src/**', '!src/gen/**'], outputs: ['docs/index.html'] } });
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
  });
});
