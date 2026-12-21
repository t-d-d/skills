import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PASS, commitStamp, committedOf, enforceNeeds, git, hasCommitted, hasStamp, lib, localStore,
  makeRepo, runToStamps, runUnenforced, stamp, stampOf, write,
} from './stamp.helpers.mjs';

// The `results` key: files a run writes that the repo commits and whose bytes differ from run
// to run, such as an eval's scores or a screenshot. They change only when .stamps does: every
// run empties them first, and only a stamped `run --write` keeps what the task wrote.

const { skip } = await enforceNeeds();
const body = (repo, f) => readFileSync(join(repo, f), 'utf-8');
const kept = (repo, task, f) => join(localStore(repo), 'results', task, f);
// A task whose scores differ on each run, as a model's would.
const EVAL = { run: 'mkdir -p rep && date +%s%N > rep/score.txt', inputs: ['src/**'], results: ['rep/**'] };

describe('stamp.mjs: the results key', () => {
  test('a task with the "result" key exits 2, and the line names "results"', () => {
    const r = stamp(makeRepo({ t: { ...PASS, result: 'out.json' } }), ['check']);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /task "t".*"result".*"results"/);
  });

  test('a "results" entry with a wildcard elsewhere than P/**, a "!" pattern, or under .git or .stamps exits 2', () => {
    for (const results of [['rep/*.txt'], ['!rep/a.txt'], ['.stamps/x'], ['.git/**'], 'rep/a.txt']) {
      const r = stamp(makeRepo({ t: { ...PASS, results } }), ['check']);
      assert.equal(r.status, 2, `${JSON.stringify(results)}: ${r.out}`);
      assert.match(r.out, /task "t".*"results"/);
    }
  });

  test('a path both "outputs" and "results" of one task match exits 2', () => {
    for (const [outputs, results] of [[['out/**'], ['out/r.json']], [['out/r.json'], ['out/**']], [['out/**'], ['out/sub/**']], [['r.json'], ['r.json']]]) {
      const r = stamp(makeRepo({ t: { ...PASS, outputs, results } }), ['check']);
      assert.equal(r.status, 2, `${outputs} ${results}: ${r.out}`);
      assert.match(r.out, /task "t".*"outputs".*"results"/);
    }
  });

  test('a task whose "inputs" or "covered" match a file another task\'s "results" match exits 2 before any task runs, naming both', () => {
    for (const reader of [{ run: 'touch ran', inputs: ['src/**', 'rep/**'] }, { run: 'touch ran', inputs: ['src/**'], covered: ['rep/score.txt'] }]) {
      const repo = makeRepo({ ev: EVAL, docs: reader }, { 'rep/score.txt': '1\n' });
      const r = runUnenforced(repo);
      assert.equal(r.status, 2, r.out);
      for (const word of [/\bev\b/, /\bdocs\b/, /rep\/score\.txt/]) assert.match(r.out, word);
      assert.ok(!existsSync(join(repo, 'ran')), 'no task ran');
    }
    // A file named with no wildcard counts before the task has ever written it.
    const repo = makeRepo({ ev: { ...EVAL, results: ['rep/score.txt'] }, docs: { run: 'true', inputs: ['src/**', 'rep/**'] } });
    assert.equal(runUnenforced(repo).status, 2);
  });

  test('a task with neither key has a stamp without "resultHash" or "result", and the input hash a stamp from before this change holds', async () => {
    const { snapshot, buildTask, FORMAT } = await lib();
    const repo = makeRepo({ t: PASS });
    assert.equal(runUnenforced(repo).status, 0);
    const s = stampOf(repo, 't');
    assert.ok(!Object.hasOwn(s, 'resultHash') && !Object.hasOwn(s, 'results') && !Object.hasOwn(s, 'result'), JSON.stringify(s));
    // The hash as the script before this change worked it out, with `result: null` in the definition.
    const sha = (d) => createHash('sha256').update(d).digest('hex');
    const definition = { run: PASS.run, inputs: PASS.inputs, covered: [], scratch: [], env: [], tools: [], result: null, outputs: [] };
    const files = { 'src/a.txt': sha('a\n'), 'src/b.txt': sha('b\n'), 'stamp.config.json': undefined };
    delete files['stamp.config.json'];
    const old = sha(JSON.stringify({ format: FORMAT, definition, files, env: {}, tools: {} }));
    assert.equal(snapshot(repo, buildTask('t', PASS)).inputHash, old);
    assert.equal(s.inputHash, old);
  });

  test('changing a file "results" match leaves the input hash as it was, and "results" is part of it', async () => {
    const { snapshot, buildTask } = await lib();
    const repo = makeRepo({ t: EVAL }, { 'rep/score.txt': '1\n' });
    const t = buildTask('t', { ...EVAL, inputs: ['src/**', 'rep/**'] });
    const was = snapshot(repo, t);
    write(repo, 'rep/score.txt', '2\n');
    const now = snapshot(repo, t);
    assert.equal(now.inputHash, was.inputHash);
    assert.notEqual(now.resultHash, was.resultHash);
    assert.deepEqual(Object.keys(now.results), ['rep/score.txt']);
    assert.notEqual(snapshot(repo, buildTask('t', { ...EVAL, results: ['rep/score.txt'] })).inputHash, was.inputHash);
  });

  test('a plain run that ends STAMPED leaves each results file as it was, keeps the task\'s files in the git folder, prints where, and check passes', () => {
    const repo = makeRepo({ t: { ...EVAL, run: 'mkdir -p rep && echo new > rep/a.txt && echo new > rep/b.txt' } }, { 'rep/a.txt': 'old\n' });
    write(repo, 'rep/a.txt', 'edited, not committed\n');
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /STAMPED\s+t\s+\(2 files, 2 results/);
    assert.equal(body(repo, 'rep/a.txt'), 'edited, not committed\n');
    assert.ok(!existsSync(join(repo, 'rep/b.txt')), 'a file that was not there before the run is gone');
    assert.equal(readFileSync(kept(repo, 't', 'rep/a.txt'), 'utf-8'), 'new\n');
    assert.equal(readFileSync(kept(repo, 't', 'rep/b.txt'), 'utf-8'), 'new\n');
    assert.ok(r.out.includes(join(localStore(repo), 'results', 't')), r.out);
    const s = stampOf(repo, 't');
    assert.match(s.resultHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(s.results).sort(), ['rep/a.txt', 'rep/b.txt']);
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 0, c.out);
    assert.doesNotMatch(c.out, /ALTERED/);
  });

  test('a task that passes and writes none of its results gets no stamp, and the files from before the run are back', () => {
    const repo = makeRepo({ t: { ...EVAL, run: 'true' } }, { 'rep/score.txt': 'old\n' });
    write(repo, 'rep/score.txt', 'an earlier run\n');
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /NO RESULT t\b.*"results"/);
    assert.ok(!hasStamp(repo, 't'));
    assert.equal(body(repo, 'rep/score.txt'), 'an earlier run\n');
  });

  test('a plain run where the task fails puts back the files from before the run', () => {
    const repo = makeRepo({ t: { ...EVAL, run: 'mkdir -p rep && echo new > rep/score.txt && echo new > rep/x.txt && exit 3' } }, { 'rep/score.txt': 'old\n' });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.equal(body(repo, 'rep/score.txt'), 'old\n');
    assert.ok(!existsSync(join(repo, 'rep/x.txt')));
    assert.equal(git(repo, 'status', '--porcelain'), '');
  });

  test('a plain run killed while the task runs leaves the copies, and the next check or run puts them back first', () => {
    const kill = { ...EVAL, run: 'mkdir -p rep && echo new > rep/score.txt && kill -9 $PPID' };
    for (const next of [['check'], ['run', 'u']]) {
      const repo = makeRepo({ t: kill, u: PASS }, { 'rep/score.txt': 'old\n' });
      write(repo, 'rep/score.txt', 'uncommitted\n');
      runUnenforced(repo, ['t']);
      assert.equal(body(repo, 'rep/score.txt'), 'new\n', 'the run was killed with the task\'s bytes in the tree');
      stamp(repo, next, { STAMP_LANDLOCK_MAX_ABI: '1' });
      assert.equal(body(repo, 'rep/score.txt'), 'uncommitted\n', `${next.join(' ')} puts back what was there`);
      assert.ok(!existsSync(join(localStore(repo), 'before', 't')), 'the copies are gone once back');
    }
  });

  test('run --write stamps a task whose results differ from the last commit, and the files stay in the tree', { skip }, () => {
    const repo = makeRepo({ t: EVAL }, { 'rep/score.txt': 'committed\n' });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /STAMPED\s+t/);
    const s = committedOf(repo, 't');
    assert.ok(!Object.hasOwn(s, 'result'));
    assert.match(s.resultHash, /^[0-9a-f]{64}$/);
    const now = body(repo, 'rep/score.txt');
    assert.notEqual(now, 'committed\n');
    assert.equal(s.results['rep/score.txt'], createHash('sha256').update(now).digest('hex').slice(0, 12));
    assert.equal(stamp(repo, ['check']).status, 0);
    assert.ok(!existsSync(join(localStore(repo), 'before', 't')), 'the copies are dropped');
  });

  test('run --write still ends DIFFERS and exits 1 where an output of the same task differs from the last commit', { skip }, () => {
    const repo = makeRepo({ t: { ...EVAL, run: `${EVAL.run} && mkdir -p out && echo built > out/o.txt`, outputs: ['out/**'] } }, { 'rep/score.txt': 'committed\n', 'out/o.txt': 'old\n' });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /DIFFERS\s+t/);
    assert.ok(!hasCommitted(repo, 't'));
    assert.equal(body(repo, 'rep/score.txt'), 'committed\n', 'a run that ends DIFFERS puts the results back');
  });

  test('run --write where the task fails leaves each results file as it was', { skip }, () => {
    const repo = makeRepo({ t: { ...EVAL, run: `${EVAL.run} && exit 1` } }, { 'rep/score.txt': 'committed\n' });
    write(repo, 'rep/score.txt', 'edited\n');
    assert.equal(stamp(repo, ['run', '--write']).status, 1);
    assert.equal(body(repo, 'rep/score.txt'), 'edited\n');
  });

  test('check prints ALTERED where a results file is edited after run --write, and run --write then runs the task', { skip }, () => {
    const repo = makeRepo({ t: EVAL });
    assert.equal(stamp(repo, ['run', '--write']).status, 0);
    write(repo, 'rep/score.txt', 'edited by hand\n');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /ALTERED\s+t/);
    assert.match(c.out, /results \(1\):\s+changed\s+rep\/score\.txt/);
    const again = stamp(repo, ['run', '--write']);
    assert.match(again.out, /RUN\s+t/);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('run --write after a plain run copies the stamp and puts the task\'s files from the git folder in the tree', { skip }, () => {
    const repo = makeRepo({ t: EVAL }, { 'rep/score.txt': 'committed\n' });
    assert.equal(stamp(repo, ['run']).status, 0);
    const ran = readFileSync(kept(repo, 't', 'rep/score.txt'), 'utf-8');
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /COPIED\s+t/);
    assert.equal(body(repo, 'rep/score.txt'), ran);
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /^fresh\s+t/m);
  });

  test('audit passes where a rerun writes different results, prints the path, and leaves the tree as it found it', { skip }, () => {
    const repo = makeRepo({ t: EVAL });
    assert.equal(stamp(repo, ['run', '--write']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamps');
    const r = stamp(repo, ['audit']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /agree\s+t/);
    assert.match(r.out, /results that differ from the stamped ones \(1\):\s+changed\s+rep\/score\.txt/);
    assert.equal(git(repo, 'status', '--porcelain'), '');
  });

  test('audit still fails where an output differs, and puts the results back', { skip }, () => {
    const t = { ...EVAL, run: `${EVAL.run} && mkdir -p out && echo "\${X:-a}" > out/o.txt`, outputs: ['out/**'] };
    const repo = makeRepo({ t }, { 'out/o.txt': 'a\n' });
    assert.equal(stamp(repo, ['run', '--write']).status, 0);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stamps');
    const r = stamp(repo, ['audit'], { X: 'b' });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /DISAGREE t: the rerun wrote outputs/);
    assert.equal(git(repo, 'status', '--porcelain'), 'M out/o.txt', 'the outputs stay, so git diff shows how, and the results are back');
  });

  test('outputs --results prints the paths the "results" of the tasks fresh in .stamps match', () => {
    const repo = makeRepo({ t: EVAL, u: { ...EVAL, results: ['other/**'], run: 'mkdir -p other && echo 1 > other/x' } }, { 'rep/score.txt': '1\n', 'other/x': '1\n' });
    runUnenforced(repo);
    // Put the kept files in the tree and the stamp in .stamps, as run --write leaves them.
    write(repo, 'rep/score.txt', readFileSync(kept(repo, 't', 'rep/score.txt'), 'utf-8'));
    commitStamp(repo, 't');
    const r = stamp(repo, ['outputs', '--results']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.out, 'rep/score.txt\n');
    assert.equal(stamp(repo, ['outputs']).out, '', 'outputs alone prints the "outputs" paths');
  });
});

describe('stamp.mjs: results, where a run goes wrong', () => {
  test('a "results" entry that overlaps "scratch" exits 2, since scratch may hold no tracked file', () => {
    for (const [scratch, results] of [[['out/**'], ['out/result.json']], [['out/r.json'], ['out/**']]]) {
      const r = stamp(makeRepo({ t: { ...PASS, scratch, results } }), ['check']);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /task "t".*"scratch".*"results"/);
    }
  });

  test('a "scratch", "outputs" or "results" entry with a . or .. step, or that is absolute, exits 2', () => {
    for (const key of ['scratch', 'outputs', 'results']) {
      for (const entry of ['out/../.git/hooks/**', '../shared/**', '/tmp/x', 'a/./b']) {
        const r = stamp(makeRepo({ t: { ...PASS, [key]: [entry] } }), ['check']);
        assert.equal(r.status, 2, `${key} ${entry}: ${r.out}`);
        assert.match(r.out, new RegExp(`task "t": "${key}"`));
      }
    }
  });

  test('a task that puts a file where a results folder was ends without a crash, and the folder is back', () => {
    const repo = makeRepo({ t: { run: 'rm -rf out/a && echo 1 > out/a', inputs: ['src/**'], results: ['out/**'] } }, { 'out/a/x.json': '{}\n' });
    const r = runUnenforced(repo);
    assert.doesNotMatch(r.out, /\n\s+at /, r.out);
    assert.equal(body(repo, 'out/a/x.json'), '{}\n');
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.doesNotMatch(stamp(repo, ['check']).out, /\n\s+at /);
  });

  test('a results file whose name is not UTF-8 comes back under the same name', () => {
    const repo = makeRepo({ t: { run: 'true', inputs: ['src/**'], results: ['rep/**'] } });
    const name = Buffer.concat([Buffer.from(`${repo}/rep/caf`), Buffer.from([0xe9]), Buffer.from('.txt')]);
    mkdirSync(join(repo, 'rep'));
    writeFileSync(name, 'old\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'latin-1 name');
    runUnenforced(repo);
    assert.equal(readFileSync(name, 'utf-8'), 'old\n');
    assert.equal(git(repo, 'status', '--porcelain'), '');
  });

  test('the copies of a run still going are left alone by another command', () => {
    const repo = makeRepo({ t: EVAL, u: PASS }, { 'rep/score.txt': 'old\n' });
    const live = spawn('sleep', ['30']);
    try {
      const held = join(localStore(repo), 'before', 't');
      mkdirSync(join(held, 'files', 'rep'), { recursive: true });
      writeFileSync(join(held, 'files', 'rep', 'score.txt'), 'old\n');
      writeFileSync(join(held, 'results.json'), JSON.stringify(EVAL.results));
      writeFileSync(join(held, 'pid'), String(live.pid));
      write(repo, 'rep/score.txt', 'the live run is writing this\n');
      stamp(repo, ['check']);
      assert.equal(body(repo, 'rep/score.txt'), 'the live run is writing this\n');
      assert.ok(existsSync(held));
      // A process that has exited, as a killed run has.
      writeFileSync(join(held, 'pid'), String(spawnSync('true').pid));
      stamp(repo, ['check']);
      assert.equal(body(repo, 'rep/score.txt'), 'old\n', 'once that run is gone, its copies come back');
    } finally {
      live.kill();
    }
  });

  test('audit names results in why a task whose results differ from its stamp is not audited', () => {
    const repo = makeRepo({ t: EVAL }, { 'rep/score.txt': '1\n' });
    runUnenforced(repo);
    commitStamp(repo, 't');
    const r = stamp(repo, ['audit']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /ALTERED\s+t\s+\(not audited: the stamp does not match the outputs or results here\)/);
  });
});

describe('stamp.mjs: a folder a task matches that cannot be searched', () => {
  const root = process.getuid?.() === 0 && 'root searches every folder';
  const namesIt = (r, file, what = 'look at') => {
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, new RegExp(`^stamp: could not ${what} ${file}: EACCES`, 'm'));
    assert.doesNotMatch(r.out, /\n\s+at /);
  };

  test('a task that leaves its results folder so ends the run with a line that names the file, and the old results come back once it is mended', { skip: root }, () => {
    const repo = makeRepo({ ev: { ...EVAL, run: 'mkdir -p rep && echo new > rep/score.txt && chmod 600 rep' } }, { 'rep/score.txt': 'old\n' });
    try {
      namesIt(runUnenforced(repo), 'rep/score.txt', 'put back');
      assert.equal(hasStamp(repo, 'ev'), false);
    } finally {
      chmodSync(join(repo, 'rep'), 0o755);
    }
    stamp(repo, ['check']);
    assert.equal(body(repo, 'rep/score.txt'), 'old\n');
  });

  test('a failing task that leaves its new results folder so still ends FAILED, and other tasks go on', { skip: root }, () => {
    const repo = makeRepo({ ev: { ...EVAL, run: 'mkdir -p rep && echo new > rep/score.txt && chmod 600 rep; exit 3' }, u: PASS });
    try {
      const r = runUnenforced(repo);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /FAILED\s+ev\b/);
      assert.match(r.out, /STAMPED\s+u\b/);
      assert.equal(stamp(repo, ['check', 'u']).status, 0);
    } finally {
      chmodSync(join(repo, 'rep'), 0o755);
    }
  });

  test('results a task swapped for a link into a folder that cannot be searched come back, and other tasks go on', { skip: root }, () => {
    const repo = makeRepo({ ev: { ...EVAL, run: 'mkdir .git/far && chmod 600 .git/far && rm -rf rep && ln -s .git/far rep; exit 3' }, u: PASS }, { 'rep/score.txt': 'old\n' });
    const r = runUnenforced(repo);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /FAILED\s+ev\b/);
    assert.match(r.out, /STAMPED\s+u\b/);
    assert.equal(body(repo, 'rep/score.txt'), 'old\n');
  });

  test('outputs says which task it cannot look at, and still prints the paths of the others', { skip: root }, () => {
    const repo = makeRepo({ ev: { ...PASS, run: 'mkdir -p out && echo 1 > out/f', outputs: ['out/**'] }, b: { ...PASS, outputs: ['shut/**'] } }, { 'shut/f.txt': 'f\n' });
    runToStamps(repo, ['ev']);
    chmodSync(join(repo, 'shut'), 0o600);
    try {
      const r = stamp(repo, ['outputs']);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /^out\/f$/m);
      assert.match(r.out, /^stamp: b: could not look at shut\/f\.txt: EACCES/m);
    } finally {
      chmodSync(join(repo, 'shut'), 0o755);
    }
  });

  test('discover prints its report where the task itself shuts its outputs folder', { skip: skip || root }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt extra.txt; mkdir -p shut; echo 1 > shut/f; chmod 600 shut', inputs: ['src/**'], outputs: ['shut/**'] } }, { 'extra.txt': 'x\n' });
    try {
      const r = stamp(repo, ['discover', 't']);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /read but not declared \(1\):\s+extra\.txt/);
    } finally {
      chmodSync(join(repo, 'shut'), 0o755);
    }
  });

  for (const key of ['inputs', 'outputs', 'results']) {
    for (const glob of ['shut/f.txt', 'shut/**']) {
      test(`discover names a file "${key}" matches by ${glob} in one, and does not run the task`, { skip: skip || root }, () => {
        const repo = makeRepo({ t: { run: 'touch ran', inputs: ['src/**'], [key]: [glob] } }, { 'shut/f.txt': 'f\n' });
        chmodSync(join(repo, 'shut'), 0o600);
        try {
          namesIt(stamp(repo, ['discover', 't']), 'shut/f.txt');
          assert.equal(existsSync(join(repo, 'ran')), false, 'the task ran');
        } finally {
          chmodSync(join(repo, 'shut'), 0o755);
        }
      });
    }
  }
});
