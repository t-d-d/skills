import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT, tempDir, config, makeRepo, stamp, stampOf, hasStamp, undeclared, traceNeeds, SWAP, refusedFor } from './stamp.helpers.mjs';

// stamp.mjs: tasks run under a real trace, end to end, first half. The cases
// skip where strace cannot trace. stamp.helpers.mjs holds what the files share.

describe('stamp.mjs: a traced run, end to end', async () => {
  const { skip, TRUE, noTool, noPython, noSwap } = await traceNeeds();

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

  // Node looks a file up with statx where the kernel has it, and with newfstatat where it does
  // not, so this case guards statx only on the first. The parser's statx case guards it on all.
  test('a file Node looks for with statx and does not find is a probe under --strict', { skip }, () => {
    const run = `"${process.execPath}" -e "try{require('fs').statSync('nothere.cfg')}catch{}"`;
    const repo = makeRepo({ t: { run, inputs: ['stamp.config.json'] } });
    const r = stamp(repo, ['run', '--strict']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^UNCOVERED t/m);
    assert.match(r.out, /PROBED[^\n]*\n(?:\s{6}\S.*\n)*\s+nothere\.cfg\n/);
  });

  test('a file moved away and back gets no stamp, and the output names the rename', { skip }, () => {
    const run = 'cat src/a.txt; mv config.json config.json.bak; mv config.json.bak config.json; cat config.json';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'] } }, { 'config.json': '{}\n' });
    assert.equal(refusedFor(repo), 'renamed config.json');
  });

  test('a rename that swaps two files gets no stamp', { skip: noSwap }, () => {
    const run = `python3 -c "${SWAP}" a.txt b.txt && cat a.txt keep.txt`;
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
});
