import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT, tempDir, git, write, config, makeRepo, stamp, stampOf, hasStamp, PASS, makeLinkedRepo, LINKED, undeclared, traceNeeds, refusedFor } from './stamp.helpers.mjs';

// stamp.mjs: tasks run under a real trace, end to end, second half: scratch,
// links, and what the reviews found. The cases skip where strace cannot
// trace. stamp.helpers.mjs holds what the files share.

describe('stamp.mjs: a traced run, end to end', async () => {
  const { skip, TRUE, noTool, noPython } = await traceNeeds();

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
