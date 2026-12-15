import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCRIPT, lib, tempDir, NO_SIGN, git, initRepo, write, config, makeRepo, stamp, stampOf, hasStamp, committedOf, hasCommitted, commitStamp, localStore, runUnenforced, enforceNeeds, PASS, BUILD, step, runStep, workflowText } from './stamp.helpers.mjs';

// stamp.mjs: where a stamp is written and read, and the example workflow's steps, run as a
// GitHub runner runs them. stamp.helpers.mjs holds what the files share.

// A plain run remembers a pass on this machine, in the repo's git folder, and leaves .stamps as
// it is. run --write writes .stamps, and only from an enforced run.
describe('stamp.mjs: where stamps live', async () => {
  const { skip } = await enforceNeeds();
  const clean = (repo) => git(repo, 'status', '--porcelain', '--untracked-files=all');
  // A task that leaves a line in log.txt each time it runs, which an unenforced run allows.
  const COUNT = { run: 'echo ran >> log.txt', inputs: ['src/**'] };
  const runs = (repo) => (existsSync(join(repo, 'log.txt')) ? readFileSync(join(repo, 'log.txt'), 'utf-8').split('\n').filter(Boolean).length : 0);
  const cloneOf = (origin) => {
    const work = join(tempDir('stamped-clone-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    return work;
  };

  test('a plain run of a passing task leaves git status empty and writes the stamp in the git folder', () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(clean(repo), '');
    assert.ok(existsSync(join(repo, '.git', 'stamps', 't.json')));
    assert.ok(!existsSync(join(repo, '.stamps')));
    assert.match(r.out, /^Remembered on this machine\. stamp run --write writes the stamps the repo commits\.$/m);
  });

  test('a second plain run does not run the task, and says nothing of remembering', () => {
    const repo = makeRepo({ t: COUNT });
    assert.equal(runUnenforced(repo).status, 0);
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.equal(runs(repo), 1);
    assert.match(r.out, /^fresh\s+t\b/m);
    assert.doesNotMatch(r.out, /Remembered/);
  });

  test('check after a plain run prints fresh (here) and passes, and fails in a clone of the same commit', () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^fresh \(here\) t\s+\(passed on this machine, not yet in \.stamps\)$/m);
    const other = stamp(cloneOf(repo), ['check']);
    assert.equal(other.status, 1, other.out);
    assert.match(other.out, /^(?:STALE|MISSING)\s+t\b/m);
  });

  test('run --write after a plain run copies the stamp to .stamps without running the task, and runs it in a clone with none', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    assert.equal(stamp(repo, ['run']).status, 0);
    const local = stampOf(repo, 't');
    assert.equal(local.enforced, true);
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /^RUN\b/m);
    assert.match(r.out, /^COPIED\s+t\b/m);
    assert.deepEqual(committedOf(repo, 't'), local);
    assert.match(stamp(repo, ['check']).out, /^fresh\s+t\s+\(/m);

    const other = cloneOf(makeRepo({ t: PASS }));
    const o = stamp(other, ['run', '--write']);
    assert.equal(o.status, 0, o.out);
    assert.match(o.out, /^RUN\s+t\b/m);
    assert.equal(committedOf(other, 't').enforced, true);
    assert.doesNotMatch(o.out, /Remembered/);
  });

  test('run --write does not copy a local stamp that was not enforced: it runs the task', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
    assert.equal(stampOf(repo, 't').enforced, false);
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^RUN\s+t\b/m);
    assert.equal(committedOf(repo, 't').enforced, true);
  });

  test('run --write reads freshness from .stamps alone, and runs a task with a fresh unenforced stamp there', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
    commitStamp(repo, 't', { enforced: false });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^RUN\s+t\b/m);
    assert.equal(committedOf(repo, 't').enforced, true);
  });

  test('with the ABI forced below 2, run --write exits 1 before any task runs and names what is missing, and a plain run remembers an unenforced pass', () => {
    const repo = makeRepo({ t: COUNT });
    const r = stamp(repo, ['run', '--write'], { STAMP_LANDLOCK_MAX_ABI: '1' });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /needs (?:Landlock ABI 2 or later|a kernel with Landlock|python3|Linux)/);
    assert.match(r.out, /--write writes only enforced stamps/);
    assert.equal(runs(repo), 0);
    assert.ok(!hasCommitted(repo, 't'));
    assert.ok(!hasStamp(repo, 't'));
    const p = runUnenforced(repo);
    assert.equal(p.status, 0, p.out);
    assert.equal(stampOf(repo, 't').enforced, false);
    assert.ok(!hasCommitted(repo, 't'));
  });

  test('check prints UNENFORCED and fails for an unenforced stamp in .stamps, and passes on an unenforced local one', () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
    assert.equal(stamp(repo, ['check']).status, 0);
    commitStamp(repo, 't', { enforced: false });
    rmSync(join(localStore(repo), 't.json'));
    const r = stamp(repo, ['check']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^UNENFORCED t\b/m);
  });

  test('a stamp in .stamps that says enforced is fresh to check, and a plain run does not run its task', () => {
    const repo = makeRepo({ t: COUNT });
    runUnenforced(repo);
    commitStamp(repo, 't');
    rmSync(join(localStore(repo), 't.json'));
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /^fresh\s+t\s+\(/m);
    assert.equal(runUnenforced(repo).status, 0);
    assert.equal(runs(repo), 1);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('in a linked worktree, the local stamp is written under that worktree\'s own git folder', () => {
    const repo = makeRepo({ t: PASS });
    const wt = join(tempDir('stamped-wt-'), 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt);
    const r = runUnenforced(wt);
    assert.equal(r.status, 0, r.out);
    const own = git(wt, 'rev-parse', '--absolute-git-dir');
    assert.notEqual(own, join(repo, '.git'));
    assert.ok(existsSync(join(own, 'stamps', 't.json')));
    assert.ok(!existsSync(join(repo, '.git', 'stamps')));
    assert.equal(clean(wt), '');
    assert.equal(stamp(repo, ['check']).status, 1, 'the main worktree has no stamp of its own');
  });

  // run --write stamps a task with outputs only where each has the bytes a checkout of the last commit writes.
  const LINE = 'the outputs differ from what a checkout of the last commit writes. Commit what the task writes and run again. If they still differ, the task does not write the same bytes on each machine, or .gitattributes changes them on checkout.';
  test('run --write prints DIFFERS and writes no stamp where a committed output differs from what the task writes, and stamps it once that is committed', { skip }, () => {
    const repo = makeRepo({ t: BUILD }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^DIFFERS  t\b/m);
    assert.ok(r.out.includes(LINE), r.out);
    assert.match(r.out, /^\s+out\/a\.txt$/m);
    assert.ok(!hasCommitted(repo, 't'));
    assert.equal(readFileSync(join(repo, 'out/a.txt'), 'utf-8'), 'A\n', 'the new bytes stay in the working tree');
    git(repo, 'commit', '-q', '-am', 'build');
    const again = stamp(repo, ['run', '--write']);
    assert.equal(again.status, 0, again.out);
    assert.ok(hasCommitted(repo, 't'));
  });

  test('run --write prints DIFFERS where the task writes an output the commit lacks, and where the commit holds one it no longer writes', { skip }, () => {
    const added = makeRepo({ t: BUILD });
    const a = stamp(added, ['run', '--write']);
    assert.equal(a.status, 1, a.out);
    assert.match(a.out, /^DIFFERS  t\b[\s\S]*^\s+out\/a\.txt$/m);
    assert.ok(!hasCommitted(added, 't'));

    const removed = makeRepo({ t: { ...BUILD, run: `rm -f out/old.txt && ${BUILD.run}` } }, { 'out/a.txt': 'A\n', 'out/old.txt': 'left over\n' });
    const r = stamp(removed, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^\s+out\/old\.txt$/m);
    assert.doesNotMatch(r.out, /^\s+out\/a\.txt$/m);
    assert.ok(!hasCommitted(removed, 't'));
  });

  // git compares a file after its clean filters, and a stamp hashes the bytes on the disk, so
  // an output is held to the bytes a checkout of the last commit writes for it.
  test('run --write prints DIFFERS where git sees no change but a checkout writes other bytes, as with eol=crlf and a task that writes LF', { skip }, () => {
    const repo = makeRepo({ t: BUILD }, { '.gitattributes': '* text eol=crlf\n', 'out/a.txt': 'A\n' });
    assert.equal(git(repo, 'diff', '--name-only', 'HEAD'), '', 'git sees no change before the run');
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^DIFFERS  t\b[\s\S]*^\s+out\/a\.txt$/m);
    assert.ok(!hasCommitted(repo, 't'));
  });

  test('run --write reads eol settings from the last commit, not from a .gitattributes changed since', { skip }, () => {
    const repo = makeRepo({ t: BUILD }, { '.gitattributes': '* text eol=crlf\n', 'out/a.txt': 'A\n' });
    write(repo, '.gitattributes', '* -text\n');
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^DIFFERS  t\b[\s\S]*^\s+out\/a\.txt$/m);
    assert.ok(!hasCommitted(repo, 't'));
  });

  test('run --write runs a smudge filter whose command is a path in the repo, as a checkout does', { skip }, () => {
    const repo = makeRepo({ t: { ...BUILD, run: "mkdir -p out && printf 'Y\\n' > out/a.txt" } }, { '.gitattributes': 'out/* filter=f\n', 'tools/smudge': '#!/bin/sh\nsed s/X/Y/\n', 'out/a.txt': 'X\n' });
    git(repo, 'update-index', '--chmod=+x', 'tools/smudge');
    chmodSync(join(repo, 'tools/smudge'), 0o755);
    git(repo, 'commit', '-q', '-m', 'smudge');
    git(repo, 'config', 'filter.f.smudge', 'tools/smudge');
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.ok(hasCommitted(repo, 't'));
  });

  test('run --write stamps a task under eol=crlf that writes the CRLF bytes a checkout writes', { skip }, () => {
    const repo = makeRepo({ t: { ...BUILD, run: "mkdir -p out && printf 'A\\r\\n' > out/a.txt" } }, { '.gitattributes': '* text eol=crlf\n', 'out/a.txt': 'A\n' });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.ok(hasCommitted(repo, 't'));
  });

  test('run --write stamps a task whose outputs are the executable file and the link the commit holds, and prints DIFFERS where the link points elsewhere', { skip }, () => {
    const run = (target) => `mkdir -p out && printf '#!/bin/sh\\n' > out/x.sh && chmod +x out/x.sh && ln -sfn ${target} out/link`;
    const repo = makeRepo({ t: { ...BUILD, run: run('../src/a.txt') } });
    assert.equal(stamp(repo, ['run']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'build');
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.ok(hasCommitted(repo, 't'));
    config(repo, { t: { ...BUILD, run: run('../src/b.txt') } });
    git(repo, 'commit', '-q', '-am', 'point elsewhere');
    const d = stamp(repo, ['run', '--write']);
    assert.equal(d.status, 1, d.out);
    assert.match(d.out, /^DIFFERS  t\b[\s\S]*^\s+out\/link$/m);
    assert.doesNotMatch(d.out, /^\s+out\/x\.sh$/m);
  });

  test('run --write stamps a task whose outputs are two committed names that are not UTF-8 and read as the same text', { skip }, () => {
    const run = `mkdir -p out && printf 'x\\n' > "out/b$(printf '\\376')" && printf 'y\\n' > "out/b$(printf '\\377')"`;
    const repo = makeRepo({ t: { ...BUILD, run } });
    assert.equal(stamp(repo, ['run']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'build');
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.ok(hasCommitted(repo, 't'));
  });

  test('run --write prints DIFFERS where an output marked skip-worktree differs from the last commit', { skip }, () => {
    const repo = makeRepo({ t: BUILD }, { 'out/a.txt': 'old\n' });
    git(repo, 'update-index', '--skip-worktree', 'out/a.txt');
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^DIFFERS  t\b[\s\S]*^\s+out\/a\.txt$/m);
    assert.ok(!hasCommitted(repo, 't'));
  });

  test('a plain run stamps whatever the commit holds, and run --write then copies nothing and prints DIFFERS', { skip }, () => {
    const repo = makeRepo({ t: BUILD }, { 'out/a.txt': 'old\n' });
    const p = stamp(repo, ['run']);
    assert.equal(p.status, 0, p.out);
    assert.equal(stampOf(repo, 't').enforced, true);
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.doesNotMatch(r.out, /^RUN\b/m);
    assert.match(r.out, /^DIFFERS  t\b/m);
    assert.ok(!hasCommitted(repo, 't'));
  });

  test('a task that reads the outputs of a task that ended DIFFERS is BLOCKED', { skip }, () => {
    const repo = makeRepo({ t: BUILD, u: { run: 'cat out/a.txt', inputs: ['out/**'] } }, { 'out/a.txt': 'old\n' });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^DIFFERS  t\b/m);
    assert.match(r.out, /^BLOCKED  u\b/m);
    assert.ok(!hasCommitted(repo, 'u'));
  });

  test('run --write does not copy the local stamp of a task that reads the outputs of a task that ended DIFFERS: it is BLOCKED', { skip }, () => {
    const repo = makeRepo({ t: BUILD, u: { run: 'cat out/a.txt', inputs: ['out/**'] } }, { 'out/a.txt': 'old\n' });
    const p = stamp(repo, ['run']);
    assert.equal(p.status, 0, p.out);
    assert.equal(stampOf(repo, 'u').enforced, true);
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^DIFFERS  t\b/m);
    assert.match(r.out, /^BLOCKED  u\b/m);
    assert.doesNotMatch(r.out, /^COPIED   u\b/m);
    assert.ok(!hasCommitted(repo, 'u'));
  });

  test('a task that reads the outputs of a task that failed is not run', () => {
    const repo = makeRepo({
      t: { run: 'mkdir -p out && echo half > out/a.txt && false', inputs: ['src/**'], outputs: ['out/**'] },
      u: { run: 'mkdir -p gen && cp out/a.txt gen/a.txt', inputs: ['out/**'], outputs: ['gen/**'] },
    });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /FAILED\s+t\b/);
    assert.match(r.out, /BLOCKED\s+u\b/);
    assert.ok(!hasStamp(repo, 'u'));
    assert.ok(!existsSync(join(repo, 'gen')));
  });

  test('a task whose stamp names outputs that a failed task removed is not run', () => {
    const repo = makeRepo({
      t: { run: 'rm -rf out && mkdir out && test -e src/go && echo A > out/a.txt', inputs: ['src/**'], outputs: ['out/**'] },
      u: { run: 'mkdir -p gen && ls out > gen/list.txt', inputs: ['out/**'], outputs: ['gen/**'] },
    }, { 'src/go': '' });
    assert.equal(runUnenforced(repo).status, 0);
    rmSync(join(repo, 'src/go'));
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /FAILED\s+t\b/);
    assert.match(r.out, /BLOCKED\s+u\b/);
    assert.equal(readFileSync(join(repo, 'gen/list.txt'), 'utf-8'), 'a.txt\n', 'u did not run');
  });

  test('in a repo with no commit yet, run --write does not compare outputs with a commit', { skip }, () => {
    const repo = tempDir('stamped-');
    initRepo(repo);
    write(repo, 'src/a.txt', 'a\n');
    write(repo, 'stamp.config.json', JSON.stringify({ tasks: { t: BUILD } }));
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.ok(hasCommitted(repo, 't'));
  });

  test('audit and outputs ignore a local stamp', () => {
    const repo = makeRepo({ t: BUILD });
    runUnenforced(repo);
    assert.equal(stamp(repo, ['check']).status, 0);
    assert.equal(stamp(repo, ['outputs']).out, '');
    const a = stamp(repo, ['audit']);
    assert.equal(a.status, 1, a.out);
    assert.match(a.out, /^MISSING\s+t\b.*not audited/m);
  });

  test('STAMP_RUNNER is ignored, and no stamp gets a runner field', () => {
    const repo = makeRepo({ t: PASS });
    const r = runUnenforced(repo, [], { STAMP_RUNNER: 'ci' });
    assert.equal(r.status, 0, r.out);
    assert.ok(!Object.hasOwn(stampOf(repo, 't'), 'runner'));
  });

  test('a stamp with a runner field reads as it would without one', () => {
    const repo = makeRepo({ t: PASS });
    runUnenforced(repo);
    commitStamp(repo, 't', { enforced: true, runner: 'ci' });
    rmSync(join(localStore(repo), 't.json'));
    const r = stamp(repo, ['check'], { STAMP_RUNNER: 'local' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^fresh\s+t\s+\(/m);
  });
});

// The example workflow runs the script in four jobs. Its steps are bash, so
// these cases run each one the way a GitHub runner does and assert what it
// does. A repo that changes a step in its own copy of the workflow changes
// the example here to match, so the step stays tested.
describe('the example workflow', () => {
  const githubOutput = () => join(tempDir('stamped-out-'), 'output');
  const noSetsid = spawnSync('setsid', ['true']).status !== 0 && 'the run step runs the script under setsid, which is missing here';

  test('no script takes a ${{ }} expression, so each runs here as it runs there', () => {
    for (const name of ['Run stale tasks', 'Commit stamps', "Report the run's status"]) assert.doesNotMatch(step(name), /\$\{\{/);
  });

  // The step runs `run --write`, which needs Landlock, python3 and strace.
  // Where one is missing, it exits 1 before any task runs, so only that is
  // checked there; the stamps are checked only where the run is enforced.
  // Where setsid is missing, as on macOS, a stand-in that runs its command
  // takes its place here: this case asks nothing of the process group.
  const withSetsid = () => {
    if (!noSetsid) return process.env.PATH ?? '';
    const bin = tempDir('stamped-bin-');
    writeFileSync(join(bin, 'setsid'), '#!/bin/sh\nexec "$@"\n');
    chmodSync(join(bin, 'setsid'), 0o755);
    return `${bin}:${process.env.PATH ?? ''}`;
  };
  test('the run step writes .stamps and records the exit status without failing', async () => {
    assert.doesNotMatch(workflowText(), /STAMP_RUNNER|--require-|--no-enforce/);
    const { enforcementGap } = await lib();
    const repo = makeRepo({ t: PASS, bad: { run: 'false', inputs: ['src/**'] } });
    const out = githubOutput();
    const r = runStep('Run stale tasks', { PATH: withSetsid(), STAMP: SCRIPT, GITHUB_OUTPUT: out, HOME: repo }, repo);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(out, 'utf-8'), 'status=1\n');
    if (enforcementGap() === null) {
      assert.equal(committedOf(repo, 't').enforced, true);
    } else {
      assert.match(`${r.stdout}${r.stderr}`, /--write writes only enforced stamps/);
      assert.ok(!hasCommitted(repo, 't'));
    }
    assert.ok(!hasCommitted(repo, 'bad'));
    assert.ok(!hasStamp(repo, 't'), 'run --write remembers nothing on the machine');
  });

  describe('the commit step', () => {
    const cloneWithStamp = () => {
      const origin = makeRepo({ t: PASS });
      const work = join(tempDir('stamped-work-'), 'clone');
      git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
      git(origin, 'checkout', '-q', '--detach');
      runUnenforced(work);
      commitStamp(work, 't');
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

    test('commits .stamps alone, and no output beside it', () => {
      const origin = makeRepo({ t: BUILD });
      const work = join(tempDir('stamped-work-'), 'clone');
      git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
      git(origin, 'checkout', '-q', '--detach');
      runUnenforced(work);
      commitStamp(work, 't');
      const r = commit(work);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json');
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

  // A job that reaches its own timeout ends cancelled, and the commit step,
  // which skips a cancelled job, would keep none of the stamps the finished
  // tasks wrote. A step that reaches its timeout fails, and the job runs on.
  test('the run step has a timeout of its own, shorter than the stamp job\'s', () => {
    const lines = jobs().stamp;
    const job = lines.map((l) => l.match(/^ {4}timeout-minutes: (\d+)\b/)).find(Boolean);
    assert.ok(job, 'the stamp job has no timeout-minutes');
    const at = lines.findIndex((l) => l.trim() === '- name: Run stale tasks');
    assert.ok(at >= 0, 'the stamp job has no "Run stale tasks" step');
    const indent = lines[at].indexOf('-');
    let end = at + 1;
    while (end < lines.length && lines[end].search(/\S/) > indent) end++;
    const own = lines.slice(at + 1, end).map((l) => l.match(/^\s+timeout-minutes: (\d+)\b/)).find(Boolean);
    assert.ok(own, 'the "Run stale tasks" step has no timeout-minutes');
    assert.ok(Number(own[1]) < Number(job[1]), `the step's ${own[1]} minutes are not fewer than the job's ${job[1]}`);
  });

  // A nightly audit that reaches the job's timeout ends cancelled, which
  // GitHub does not show as a failure. One that reaches the step's own
  // timeout fails the step, and the run fails.
  test('the audit step has a timeout of its own, shorter than the audit job\'s', () => {
    const lines = jobs().audit;
    const job = lines.map((l) => l.match(/^ {4}timeout-minutes: (\d+)\b/)).find(Boolean);
    assert.ok(job, 'the audit job has no timeout-minutes');
    const at = lines.findIndex((l) => l.trim() === '- name: Audit');
    assert.ok(at >= 0, 'the audit job has no "Audit" step');
    const indent = lines[at].indexOf('-');
    let end = at + 1;
    while (end < lines.length && lines[end].search(/\S/) > indent) end++;
    const own = lines.slice(at + 1, end).map((l) => l.match(/^\s+timeout-minutes: (\d+)\b/)).find(Boolean);
    assert.ok(own, 'the "Audit" step has no timeout-minutes');
    assert.ok(Number(own[1]) < Number(job[1]), `the step's ${own[1]} minutes are not fewer than the job's ${job[1]}`);
  });

  // At a step's timeout the runner sends SIGINT to the step's shell alone,
  // SIGTERM 7.5 seconds later, and kills the shell 2.5 seconds after that. A
  // task still running after the shell ends could write while the commit
  // step runs. A stand-in for stamp.mjs runs `task`, a shell script that
  // writes `started` once it is ready to be signalled. The step is sent
  // SIGINT, and SIGTERM after `term` ms if it has not ended.
  const stopStep = async (task, { term = 1000, end = 3000, script = [] } = {}) => {
    const dir = tempDir('stamped-stop-');
    const fake = join(dir, 'fake-stamp.mjs');
    writeFileSync(fake, [
      "import { spawnSync } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('script-pid', String(process.pid));",
      ...script,
      `spawnSync('sh', ['-c', ${JSON.stringify(task)}], { stdio: 'inherit' });`,
      "writeFileSync('late-stamp', '');",
    ].join('\n'));
    const out = githubOutput();
    const sh = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step('Run stale tasks')], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', STAMP: fake, GITHUB_OUTPUT: out },
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => sh.on('exit', resolve));
    const within = (ms) => Promise.race([exited.then(() => true), sleep(ms).then(() => false)]);
    for (let i = 0; i < 100 && !existsSync(join(dir, 'started')); i++) await sleep(50);
    assert.ok(existsSync(join(dir, 'started')), 'the stand-in never started');
    sh.kill('SIGINT');
    if (!(await within(term))) sh.kill('SIGTERM');
    const ended = await within(end);
    if (!ended) sh.kill('SIGKILL');
    // The script leads its group, so what a failed case left running ends here.
    try {
      process.kill(-Number(readFileSync(join(dir, 'script-pid'), 'utf-8')), 'SIGKILL');
    } catch {}
    return { dir, ended, output: () => readFileSync(out, 'utf-8') };
  };
  // A killed process whose parent has gone waits as a zombie until it is
  // reaped, and a zombie runs nothing, so it counts as ended.
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    try {
      return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf-8'));
    } catch {
      return true;
    }
  };

  test('stopped as the runner stops it, the run step ends the script and its task before it ends, and records a failed run', { skip: noSetsid }, async () => {
    // The task cleans up for a moment when it is signalled, as an eval may.
    const { dir, ended, output } = await stopStep('trap "sleep 1; echo done > cleaned-up; exit 1" TERM; : > started; sleep 2 & wait; echo late > late-task');
    assert.ok(ended, 'the step did not end');
    assert.ok(existsSync(join(dir, 'cleaned-up')), 'the step ended before the task had');
    await sleep(2500);
    assert.ok(!existsSync(join(dir, 'late-task')), 'the task ran on after the step ended');
    assert.ok(!existsSync(join(dir, 'late-stamp')), 'the script ran on after the step ended');
    assert.match(output(), /^status=[1-9]\d*\n$/);
  });

  // The runner kills the shell 10 seconds after its first signal, and leaves
  // the shell's group to run on, so the step kills what is left before then.
  test('stopped as the runner stops it, the run step kills a task that ignores the signal before the runner kills the step', { skip: noSetsid }, async () => {
    const { dir, ended, output } = await stopStep('trap "" TERM; echo $$ > started; sleep 30', { term: 7500, end: 2000 });
    assert.ok(ended, 'the step did not end before the runner would kill it');
    const pid = Number(readFileSync(join(dir, 'started'), 'utf-8'));
    for (let i = 0; i < 20 && alive(pid); i++) await sleep(50);
    assert.ok(!alive(pid), 'the task ran on after the step ended');
    assert.match(output(), /^status=[1-9]\d*\n$/);
  });

  // The 5 seconds count from the signal, and the script is in them too.
  test('stopped as the runner stops it, the run step kills a script that does not end before the runner kills the step', { skip: noSetsid }, async () => {
    const { dir, ended } = await stopStep(': > started; sleep 30', {
      term: 7500,
      end: 2000,
      script: ["process.on('SIGTERM', () => {});", "setTimeout(() => writeFileSync('late-timer', ''), 8000);"],
    });
    assert.ok(ended, 'the step did not end before the runner would kill it');
    await sleep(3000);
    assert.ok(!existsSync(join(dir, 'late-timer')), 'the script ran on after the step was stopped');
  });

  test("the status step exits with the run's status, and fails when there is none", () => {
    assert.equal(runStep("Report the run's status", { STATUS: '1' }).status, 1);
    assert.equal(runStep("Report the run's status", { STATUS: '0' }).status, 0);
    assert.equal(runStep("Report the run's status", {}).status, 1);
  });

  test('the stamp job runs run --write, gate and fork run a plain check, audit audits, and each runs the script named in STAMP', () => {
    assert.match(step('Run stale tasks'), /^setsid node "\$STAMP" run --write & pid=\$!$/m);
    assert.match(step('Check the stamps on main'), /^node "\$STAMP" check$/);
    assert.match(step('Check every stamp'), /^node "\$STAMP" check$/);
    assert.match(workflowText(), /node "\$STAMP" audit$/m);
    assert.doesNotMatch(workflowText(), /fetch-depth/);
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
  test("the stamp job's concurrency group is keyed by the branch, not the event, and queues", () => {
    const text = jobs().stamp.join('\n');
    const m = text.match(/^ {4}concurrency:\n {6}group: (.*)\n {6}cancel-in-progress: (.*)$/m);
    assert.ok(m, 'the stamp job has no concurrency group of its own');
    assert.match(m[1], /github\.head_ref \|\| github\.ref_name/);
    assert.doesNotMatch(m[1], /event_name/);
    assert.equal(m[2], 'false');
  });

  // A fork's branch can share a name with a branch here or in another fork,
  // as every `patch-1` does. Keyed by the branch alone, a fork's run on
  // `feature` would cancel a run on `feature` here, or replace its waiting
  // stamp job, and the reverse.
  test('a fork and this repo on branches of one name fall in different concurrency groups', () => {
    /** A group key with each `${{ a || b }}` worked out against `ctx`, as GitHub does. */
    const group = (key, ctx) =>
      key.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expr) =>
        expr.split('||').map((path) => path.trim().split('.').reduce((v, k) => v?.[k], ctx)).find(Boolean) ?? '');
    const keys = {
      workflow: workflowText().match(/^concurrency:\n {2}group: (.*)$/m)?.[1],
      stamp: jobs().stamp.join('\n').match(/^ {4}concurrency:\n {6}group: (.*)$/m)?.[1],
    };
    const pr = (repo) => ({
      github: {
        event_name: 'pull_request', head_ref: 'feature', ref_name: '7/merge', repository: 'owner/repo',
        event: { pull_request: { head: { repo: { full_name: repo } } } },
      },
    });
    const here = pr('owner/repo');
    const fork = pr('someone/repo');
    const other = pr('another/repo');
    const manual = { github: { event_name: 'workflow_dispatch', head_ref: '', ref_name: 'feature', repository: 'owner/repo', event: {} } };
    for (const [name, key] of Object.entries(keys)) {
      assert.ok(key, `no ${name} concurrency group`);
      assert.notEqual(group(key, fork), group(key, here), `the ${name} group is the same for a fork's branch of the same name`);
      assert.notEqual(group(key, fork), group(key, other), `the ${name} group is the same for two forks' branches of the same name`);
    }
    // A manual run and a pull-request run on one branch here still share the stamp job's group.
    assert.equal(group(keys.stamp, manual), group(keys.stamp, here));
  });

  // A task's `tools` may run `strace -V`. Where strace is missing that hashes
  // an error, so a job without strace reads the stamp job's stamp as stale.
  test('every job installs strace and python3 as the stamp job does, before it runs the script', () => {
    /** The "Install strace and python3" step's lines, up to the next step, or null. */
    const install = (lines) => {
      const at = lines.findIndex((l) => l.trim() === '- name: Install strace and python3');
      if (at < 0) return null;
      const indent = lines[at].indexOf('-');
      let end = at + 1;
      while (end < lines.length && lines[end].trim() && !(lines[end].search(/\S/) <= indent)) end++;
      return { at, text: lines.slice(at, end).join('\n') };
    };
    const all = jobs();
    const want = install(all.stamp);
    assert.ok(want, 'the stamp job has no "Install strace and python3" step');
    for (const [name, lines] of Object.entries(all)) {
      const got = install(lines);
      assert.equal(got?.text, want.text, `the ${name} job does not install strace as the stamp job does`);
      const runs = lines.findIndex((l) => l.includes('node "$STAMP"'));
      assert.ok(runs > got.at, `the ${name} job runs the script before it installs strace`);
    }
  });

  // In a fresh clone the index is written in the same second as the files, so
  // git cannot trust an entry and reads every tracked file. In an enforced run,
  // a task that runs `git diff` then reads files it did not declare. The stamp
  // job refreshes the index first, a second after its setup. The other jobs run
  // no task enforced, so they need no refresh.
  describe('the refresh step', () => {
    test('the stamp job alone refreshes the index, after its setup and before it runs tasks', () => {
      const all = jobs();
      for (const [name, lines] of Object.entries(all)) {
        const at = lines.findIndex((l) => l.trim() === '- name: Refresh the index');
        if (name !== 'stamp') {
          assert.equal(at, -1, `the ${name} job runs no task enforced, so it needs no refresh`);
          continue;
        }
        assert.ok(at >= 0, 'the stamp job has no "Refresh the index" step');
        const setupAt = Math.max(...lines.map((l, i) => (/ADJUST: setup|- name: Install strace and python3/.test(l) ? i : -1)));
        assert.ok(at > setupAt, 'the stamp job refreshes the index before its setup ends');
        assert.ok(lines.findIndex((l) => l.includes('node "$STAMP" run')) > at, 'the stamp job runs tasks before it refreshes the index');
      }
    });

    /** Gives the index at `index` and every file git tracks in `dir` the same second, as a checkout can. */
    const racy = (dir, index) => {
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      for (const f of [index, ...git(dir, 'ls-files').split('\n').map((f) => join(dir, f))]) utimesSync(f, now, now);
    };
    const secs = (f) => Math.floor(statSync(f).mtimeMs / 1000);
    const newestTracked = (dir) => Math.max(...git(dir, 'ls-files').split('\n').map((f) => secs(join(dir, f))));

    test('leaves no tracked file racy where the checkout wrote the index in the same second', () => {
      const origin = makeRepo({ t: PASS });
      const work = join(tempDir('stamped-work-'), 'clone');
      git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
      const index = join(work, '.git', 'index');
      racy(work, index);
      const r = runStep('Refresh the index', { HOME: work }, work);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(secs(index) > newestTracked(work), 'the index is no newer than a tracked file, so git reads it again');
    });

    test('refreshes the index of each submodule too', () => {
      const sub = makeRepo({ t: PASS });
      const origin = makeRepo({ t: PASS });
      git(origin, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', `file://${sub}`, 'sub');
      git(origin, ...NO_SIGN, 'commit', '-qm', 'sub');
      const work = join(tempDir('stamped-work-'), 'clone');
      git(tmpdir(), '-c', 'protocol.file.allow=always', 'clone', '-q', '--recurse-submodules', ...NO_SIGN, `file://${origin}`, work);
      const subDir = join(work, 'sub');
      const index = git(subDir, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
      racy(subDir, index);
      const r = runStep('Refresh the index', { HOME: work }, work);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(secs(index) > newestTracked(subDir), "the submodule's index is no newer than its files, so git status reads them again");
    });
  });

  test("a fork's pull request is checked read-only, so a stale stamp fails before main", () => {
    const fork = jobs().fork.join('\n');
    assert.match(fork, /head\.repo\.full_name != github\.repository/);
    assert.match(jobs().stamp.join('\n'), /head\.repo\.full_name == github\.repository/);
    assert.match(fork, /contents: read/);
    assert.match(fork, /node "\$STAMP" check$/m);
    assert.doesNotMatch(fork, /secrets\.|git push/);
  });
});

// A task whose scores differ on each run, and where a plain run keeps the files it wrote.
const EVAL = { run: 'mkdir -p rep && date +%s%N > rep/score.txt', inputs: ['src/**'], results: ['rep/**'] };
const kept = (repo, task, f) => join(localStore(repo), 'results', task, f);
const body = (repo, f) => readFileSync(join(repo, f), 'utf-8');

describe('the example workflow: the commit step and results', () => {
  test('commits the results of a task fresh in .stamps with .stamps, and not those of a task that is not', () => {
    const origin = makeRepo({ t: EVAL, u: { ...EVAL, results: ['other/**'], run: 'false' } }, { 'rep/score.txt': '1\n', 'other/x': '1\n' });
    const work = join(tempDir('stamped-work-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    git(origin, 'checkout', '-q', '--detach');
    runUnenforced(work);
    write(work, 'rep/score.txt', readFileSync(kept(work, 't', 'rep/score.txt'), 'utf-8'));
    commitStamp(work, 't');
    write(work, 'other/x', 'not stamped\n');
    const r = runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(git(origin, 'show', '--name-only', '--format=', 'main').split('\n').sort(), ['.stamps/t.json', 'rep/score.txt']);
    assert.equal(git(origin, 'show', 'main:rep/score.txt'), body(work, 'rep/score.txt').trim());
  });

  test('a config with no results commits .stamps alone, as before', () => {
    const origin = makeRepo({ t: PASS });
    const work = join(tempDir('stamped-work-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    git(origin, 'checkout', '-q', '--detach');
    config(work, { t: PASS });
    runUnenforced(work);
    commitStamp(work, 't');
    const r = runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json');
  });

  test('commits a results file whose name holds pathspec magic as that file alone', () => {
    // Git reads "rep/[ab].txt" as a glob that matches rep/a.txt, which is no result.
    const t = { ...EVAL, results: ['rep/[ab].txt'], run: 'mkdir -p rep && date +%s%N > "rep/[ab].txt"' };
    const origin = makeRepo({ t }, { 'rep/[ab].txt': '1\n', 'rep/a.txt': 'committed\n' });
    const work = join(tempDir('stamped-work-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    git(origin, 'checkout', '-q', '--detach');
    runUnenforced(work);
    write(work, 'rep/[ab].txt', readFileSync(kept(work, 't', 'rep/[ab].txt'), 'utf-8'));
    write(work, 'rep/a.txt', 'an unrelated edit\n');
    commitStamp(work, 't');
    const r = runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(git(origin, 'show', '--name-only', '--format=', 'main').split('\n').sort(), ['.stamps/t.json', 'rep/[ab].txt']);
    assert.equal(git(work, 'diff', '--cached', '--name-only'), '', 'nothing else was staged');
  });

  test("commits a results file that only the runner's info/exclude ignores", () => {
    const origin = makeRepo({ t: EVAL }, { 'rep/score.txt': '1\n' });
    const work = join(tempDir('stamped-work-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    git(origin, 'checkout', '-q', '--detach');
    write(work, '.git/info/exclude', 'rep/\n');
    runUnenforced(work);
    write(work, 'rep/score.txt', readFileSync(kept(work, 't', 'rep/score.txt'), 'utf-8'));
    commitStamp(work, 't');
    const r = runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(git(origin, 'show', '--name-only', '--format=', 'main').split('\n').sort(), ['.stamps/t.json', 'rep/score.txt']);
  });

  test("leaves out a file under .stamps that the repo's .gitignore ignores", () => {
    const origin = makeRepo({ t: PASS }, { '.gitignore': '*.orig\n' });
    const work = join(tempDir('stamped-work-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    git(origin, 'checkout', '-q', '--detach');
    runUnenforced(work);
    commitStamp(work, 't');
    write(work, '.stamps/t.json.orig', 'left over\n');
    const r = runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json');
  });

  for (const rule of ['.stamps/', '.stamps/*.json']) {
    test(`fails, names the stamp and commits nothing, where the repo's .gitignore ignores a stamp with "${rule}"`, () => {
      const origin = makeRepo({ t: PASS }, { '.gitignore': `${rule}\n` });
      const work = join(tempDir('stamped-work-'), 'clone');
      git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
      git(origin, 'checkout', '-q', '--detach');
      runUnenforced(work);
      commitStamp(work, 't');
      const head = git(origin, 'rev-parse', 'main');
      const r = runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);
      assert.notEqual(r.status, 0);
      assert.match(r.stdout + r.stderr, /\.stamps\/t\.json/);
      assert.equal(git(origin, 'rev-parse', 'main'), head);
    });
  }

  test("commits a stamp that only the runner's info/exclude ignores", () => {
    const origin = makeRepo({ t: PASS });
    const work = join(tempDir('stamped-work-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    git(origin, 'checkout', '-q', '--detach');
    runUnenforced(work);
    commitStamp(work, 't');
    write(work, '.git/info/exclude', '.stamps/*.json\n');
    assert.equal(git(work, 'check-ignore', '.stamps/t.json'), '.stamps/t.json', 'the rule took effect');
    const r = runStep('Commit stamps', { HOME: work, STAMP: SCRIPT }, work);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json');
  });

  test("commits a stamp that only the runner's global excludes file ignores, and still leaves out one the repo's .gitignore ignores", () => {
    const origin = makeRepo({ t: PASS }, { '.gitignore': '*.orig\n' });
    const work = join(tempDir('stamped-work-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    git(origin, 'checkout', '-q', '--detach');
    runUnenforced(work);
    commitStamp(work, 't');
    write(work, '.stamps/t.json.orig', 'left over\n');
    const home = tempDir('stamped-home-');
    write(home, 'ignore', '*.json\n');
    write(home, '.gitconfig', `[core]\n\texcludesFile = ${join(home, 'ignore')}\n`);
    const global = { GIT_CONFIG_GLOBAL: join(home, '.gitconfig') };
    assert.equal(git(work, 'check-ignore', '.stamps/t.json', { env: global }), '.stamps/t.json', 'the rule took effect');
    const r = runStep('Commit stamps', { HOME: home, ...global, STAMP: SCRIPT }, work);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(origin, 'show', '--name-only', '--format=', 'main'), '.stamps/t.json');
  });

  test('fails, and commits nothing, where the script cannot list the results', () => {
    const origin = makeRepo({ t: EVAL }, { 'rep/score.txt': '1\n' });
    const work = join(tempDir('stamped-work-'), 'clone');
    git(tmpdir(), 'clone', '-q', ...NO_SIGN, `file://${origin}`, work);
    git(origin, 'checkout', '-q', '--detach');
    runUnenforced(work);
    commitStamp(work, 't');
    const head = git(origin, 'rev-parse', 'main');
    const r = runStep('Commit stamps', { HOME: work, STAMP: join(work, 'no-such-script.mjs') }, work);
    assert.notEqual(r.status, 0);
    assert.equal(git(origin, 'rev-parse', 'main'), head);
  });
});
