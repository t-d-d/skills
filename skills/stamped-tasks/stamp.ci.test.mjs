import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCRIPT, lib, tempDir, NO_SIGN, git, write, config, makeRepo, stamp, stampOf, hasStamp, PASS, BUILD, step, runStep, workflowText } from './stamp.helpers.mjs';

// stamp.mjs in CI: who wrote a stamp, what a named runner does with one, and
// the example workflow's steps, run as a GitHub runner runs them. stamp.helpers.mjs holds what the files share.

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
    assert.match(workflowText(), /^env:\n(?:  .*\n)*  STAMP_RUNNER: ci$/m);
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
      assert.match(workflowText(), /^  STAMP: \.claude\/skills\/stamped-tasks\/stamp\.mjs /m);
    });

    test('does nothing in a repo with no stamps yet', () => {
      const repo = makeRepo({ t: PASS });
      assert.equal(commit(repo).status, 0);
    });

    // The workflow cancels a branch's older run when a newer one starts.
    // always() would still run this step in the cancelled job, and push
    // stamps from a run stopped partway.
    test('runs after a failed step, and not in a cancelled job', () => {
      const lines = jobs().stamp;
      const at = lines.findIndex((l) => l.trim() === '- name: Commit stamps');
      assert.ok(at >= 0, 'the stamp job has no "Commit stamps" step');
      const indent = lines[at].indexOf('-');
      let end = at + 1;
      while (end < lines.length && lines[end].search(/\S/) > indent) end++;
      const ifs = lines.slice(at + 1, end).filter((l) => /^\s+if:/.test(l)).map((l) => l.trim());
      assert.deepEqual(ifs, ['if: ${{ !cancelled() }}']);
    });

  });

  test("the status step exits with the run's status, and fails when there is none", () => {
    assert.equal(runStep("Report the run's status", { STATUS: '1' }).status, 1);
    assert.equal(runStep("Report the run's status", { STATUS: '0' }).status, 0);
    assert.equal(runStep("Report the run's status", {}).status, 1);
  });

  test('gate checks trace and author, audit audits, and each runs the script named in STAMP', () => {
    assert.match(workflowText(), /node "\$STAMP" check --require-traced --require-author=stamp-bot/);
    assert.match(workflowText(), /node "\$STAMP" check --require-traced$/m);
    assert.match(workflowText(), /node "\$STAMP" audit$/m);
    assert.match(workflowText(), /fetch-depth: 0/);
  });

  /** Each job under `jobs:`, by name, as its lines, read without a YAML parser. */
  const jobs = () => {
    const out = {};
    let name = null;
    for (const l of workflowText().split('\n').slice(workflowText().split('\n').indexOf('jobs:') + 1)) {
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

  // A manual run and a pull-request run on one branch fall in different
  // workflow-level groups, so the stamp job needs a group of its own, or both
  // push to the branch at once. It queues rather than cancels, so a push to
  // the pull request does not stop a manual run before it commits.
  test("the stamp job's concurrency group is keyed by the branch alone, and queues", () => {
    const text = jobs().stamp.join('\n');
    const m = text.match(/^ {4}concurrency:\n {6}group: (.*)\n {6}cancel-in-progress: (.*)$/m);
    assert.ok(m, 'the stamp job has no concurrency group of its own');
    assert.match(m[1], /github\.head_ref \|\| github\.ref_name/);
    assert.doesNotMatch(m[1], /event_name/);
    assert.equal(m[2], 'false');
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
