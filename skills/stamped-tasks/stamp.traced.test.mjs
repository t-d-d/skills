import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { SCRIPT, tempDir, config, makeRepo, stamp, stampOf, hasStamp, PASS, refusedReads, enforceNeeds, runUnenforced, committedOf, localStore } from './stamp.helpers.mjs';

// stamp.mjs: tasks run with the kernel enforcing their globs, end to end, first half. The
// cases skip where this machine cannot enforce: they need Linux with Landlock ABI 2 or later,
// python3 and strace. stamp.helpers.mjs holds what the files share.

const { skip } = await enforceNeeds();
const ENV = { PATH: process.env.PATH ?? '' };
/** Runs the script in `repo` through sh, so a case can redirect its descriptors. */
const shell = (repo, line) => spawnSync('sh', ['-c', line, 'sh', process.execPath, SCRIPT], { cwd: repo, encoding: 'utf-8', env: { ...ENV, HOME: repo } });
const python = spawnSync('python3', ['-c', '']).status === 0;

describe('stamp.mjs: an enforced run', () => {
  test('a task that reads an undeclared committed file ends REFUSED, names it, and writes no stamp, though it exits 0', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat secret.txt || true; cat src/a.txt', inputs: ['src/**'] } }, { 'secret.txt': 's\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^REFUSED  t: the task read files its globs do not declare, and the kernel refused them\. No stamp written\.$/m);
    assert.deepEqual(refusedReads(r.out), ['secret.txt']);
    assert.match(r.out, /"stamp discover t"/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a Node task that reads an undeclared package.json in a subfolder, and passes, ends REFUSED and names it', { skip }, () => {
    const repo = makeRepo({ t: { run: `"${process.execPath}" app/main.js`, inputs: ['src/**', 'app/main.js'] } }, { 'app/main.js': 'console.log("ran")\n', 'app/package.json': '{}\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^ran$/m, 'the task ran and passed');
    assert.match(r.out, /^REFUSED  t:/m);
    assert.ok(refusedReads(r.out).includes('app/package.json'), r.out);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a task that reads only declared files is STAMPED, and its stamp says enforced: true', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^STAMPED  t  \(2 files, enforced, \d+s\)$/m);
    assert.equal(committedOf(repo, 't').enforced, true);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  test('a task that runs mktemp, with the repo inside a temporary folder, is STAMPED', { skip }, () => {
    const repo = makeRepo({ t: { run: 'f=$(mktemp) && d=$(mktemp -d) && echo x > "$f" && echo y > "$d/y" && cat src/a.txt', inputs: ['src/**'] } });
    const r = stamp(repo, ['run'], { TMPDIR: realpathSync(join(repo, '..')) });
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /refused/);
  });

  test('a Python task run twice in a row is STAMPED both times, and writes no __pycache__ in the repo', { skip: skip || (!python && 'python3 is absent') }, () => {
    const repo = makeRepo({ t: { run: 'python3 -c "import m; print(m.X)"', inputs: ['src/**', 'm.py'] } }, { 'm.py': 'X = 1\n' });
    for (const args of [['run'], ['run', '--force']]) {
      const r = stamp(repo, args);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /^STAMPED  t /m);
      assert.doesNotMatch(r.out, /refused/);
    }
    assert.ok(!existsSync(join(repo, '__pycache__')));
  });

  test('a task that writes a "results" file that was not there is STAMPED with its hash in the stamp, and the file kept aside', { skip }, () => {
    const repo = makeRepo({ t: { run: `cat src/a.txt; echo '{"score": 1}' > score.json`, inputs: ['src/**'], results: ['score.json'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(stampOf(repo, 't').results), ['score.json']);
    assert.ok(!existsSync(join(repo, 'score.json')), 'a plain run leaves the tree as it found it');
    assert.equal(readFileSync(join(localStore(repo), 'results', 't', 'score.json'), 'utf-8'), '{"score": 1}\n');
  });

  test('a task with an undeclared file hard linked from outside the repo ends LINKED and does not run', { skip }, () => {
    const repo = makeRepo({ t: { run: 'echo ran > ran.txt; cat src/a.txt', inputs: ['src/**'] } }, { 'lib/h.txt': 'h\n', '.gitignore': 'ran.txt\n' });
    linkSync(join(repo, 'lib/h.txt'), join(realpathSync(tempDir('store-')), 'h'));
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^LINKED   t: these files have a second name, which the task could read unseen\. Declare them, or remove the other name\. Not run, and no stamp written\.\n\s+files \(1\):\n\s+lib\/h\.txt$/m);
    assert.ok(!existsSync(join(repo, 'ran.txt')), 'the task ran');
    assert.ok(!hasStamp(repo, 't'));
    config(repo, { t: { run: 'cat src/a.txt', inputs: ['src/**', 'lib/**'] } });
    assert.equal(stamp(repo, ['run']).status, 0, 'declared, the file is read where its other name is');
  });

  test('"stamp run < secret.txt" ends REFUSED and does not run the task', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat > /dev/null; echo ran > ran.txt', inputs: ['src/**'] } }, { 'secret.txt': 's\n', '.gitignore': 'ran.txt\n' });
    const r = shell(repo, '"$1" "$2" run < secret.txt');
    const out = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 1, out);
    assert.match(out, /^REFUSED  t: descriptor 0 reads the undeclared repo file secret\.txt; run the task with it elsewhere\. Not run, and no stamp written\.$/m);
    assert.ok(!existsSync(join(repo, 'ran.txt')), 'the task ran');
    assert.ok(!hasStamp(repo, 't'));
  });

  test('"stamp run > run.log", with run.log in the repo, is STAMPED', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; echo done >&2', inputs: ['src/**'] } });
    const r = shell(repo, '"$1" "$2" run > run.log 2>&1');
    const log = readFileSync(join(repo, 'run.log'), 'utf-8');
    assert.equal(r.status, 0, log);
    assert.match(log, /^STAMPED  t /m);
  });

  test('a task that runs touch on a declared input ends CHANGED, from the tree check', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; touch src/a.txt', inputs: ['src/**'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^CHANGED  t: what was there before the run differs after it\. No stamp written\.\n\s+differs \(1\):\n\s+changed\s+src\/a\.txt$/m);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('"stamp discover t" on a task that reads two undeclared files lists both, and writes no stamp', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt lib/x.txt lib/y.txt', inputs: ['src/**'] } }, { 'lib/x.txt': 'x\n', 'lib/y.txt': 'y\n' });
    const r = stamp(repo, ['discover', 't']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^DISCOVER t: advice from one unenforced run, not a stamp\.\n\s+read but not declared \(2\):\n\s+lib\/x\.txt\n\s+lib\/y\.txt\n\s+declared but never read \(1\):\n\s+src\/b\.txt$/m);
    assert.ok(!hasStamp(repo, 't'));
    const failing = makeRepo({ t: { run: 'cat src/a.txt; exit 3', inputs: ['src/**'] } });
    assert.equal(stamp(failing, ['discover', 't']).status, 3, 'discover exits with the task\'s status');
  });

  test('"stamp discover" of a Python task twice writes no __pycache__ in the repo, and lists none', { skip: skip || (!python && 'python3 is absent') }, () => {
    const repo = makeRepo({ t: { run: 'python3 -c "import mod"', inputs: ['mod.py'] } }, { 'mod.py': 'x = 1\n' });
    stamp(repo, ['discover', 't']);
    const r = stamp(repo, ['discover', 't']);
    assert.equal(r.status, 0, r.out);
    assert.ok(!existsSync(join(repo, '__pycache__')));
    assert.doesNotMatch(r.out, /\.pyc/);
  });
});

describe('stamp.mjs: how run counts what the kernel refused', () => {
  test('a passing task with one refused write is STAMPED, and prints the write under a note of its own', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; echo x > junk.txt || true', inputs: ['src/**'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^note: t: the kernel refused these writes, and the task went on\. A "scratch" glob that names them would allow them\.\n\s+refused writes \(1\):\n\s+junk\.txt\nSTAMPED  t /m);
    assert.equal(stampOf(repo, 't').enforced, true);
  });

  test('a task that removes the record of what was refused ends REFUSED with a line, and the tasks after it run', { skip }, () => {
    const repo = makeRepo({
      t: { run: 'cat src/a.txt; rm -f "$TMPDIR/../refused.log"', inputs: ['src/**'] },
      u: { run: 'cat src/b.txt', inputs: ['src/**'] },
    });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^REFUSED  t: the record of what the kernel refused is gone, .* No stamp written\.$/m);
    assert.ok(!hasStamp(repo, 't'));
    assert.match(r.out, /^STAMPED  u /m);
  });

  // In "covered", so the stamp need not hash the file, which run could not read either.
  test('a declared file whose mode refuses the read is no refused read of the globs', { skip: skip || (process.getuid?.() === 0 && 'root reads a file whatever its mode') }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; cat src/b.txt || true', inputs: ['src/a.txt'], covered: ['src/b.txt'] } });
    chmodSync(join(repo, 'src/b.txt'), 0);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /REFUSED/);
  });

  // A rename from another file system fails with EXDEV, and mv then copies the file.
  const shm = (() => {
    try {
      return existsSync('/dev/shm') && statSync('/dev/shm').dev !== statSync(tempDir('dev-')).dev && spawnSync('sh', ['-c', 'test -w /dev/shm']).status === 0;
    } catch {
      return false;
    }
  })();
  test('a rename across file systems that falls back to a copy is STAMPED, with no refusal printed', { skip: skip || (!shm && 'no /dev/shm on a file system of its own') }, () => {
    const f = `/dev/shm/stamped-${process.pid}-${Date.now()}`;
    const repo = makeRepo({ t: { run: `cat src/a.txt; echo x > ${f} && mv ${f} out/f`, inputs: ['src/**'], scratch: ['out/**'] } }, { '.gitignore': 'out/\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /refused/i);
    assert.equal(readFileSync(join(repo, 'out/f'), 'utf-8'), 'x\n');
  });
});

describe('stamp.mjs: an enforced run, end to end', () => {
  test('declaring the file a run was refused gets an enforced stamp', { skip }, () => {
    const reader = { run: 'cat src/a.txt lib/helper.txt', inputs: ['src/**'] };
    const repo = makeRepo({ t: reader }, { 'lib/helper.txt': 'h\n' });
    const blocked = stamp(repo, ['run']);
    assert.equal(blocked.status, 1);
    assert.match(blocked.out, /^FAILED   t  \(exit 1\)\. No stamp written\.\nREFUSED  t: /m);
    assert.deepEqual(refusedReads(blocked.out), ['lib/helper.txt']);
    assert.ok(!hasStamp(repo, 't'));

    config(repo, { t: { ...reader, inputs: ['src/**', 'lib/**'] } });
    const ok = stamp(repo, ['run', '--write']);
    assert.equal(ok.status, 0, ok.out);
    assert.equal(committedOf(repo, 't').enforced, true);
    assert.equal(stamp(repo, ['check']).status, 0);
  });

  // dash opens `0<>` with O_CREAT as well, which makes the refused open a write.
  test('a tracked file opened read-write is a refused read, though the task goes on', { skip: skip || (!python && 'python3 is absent') }, () => {
    const py = "import os\ntry: os.open('secret.cfg', os.O_RDWR)\nexcept OSError: pass";
    const repo = makeRepo({ t: { run: `python3 -c "${py}"; cat src/a.txt`, inputs: ['src/a.txt'] } }, { 'secret.cfg': 's\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(refusedReads(r.out), ['secret.cfg']);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a non-ASCII file name is matched by its glob', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/café.txt', inputs: ['src/**'] } }, { 'src/café.txt': 'c\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').enforced, true);
  });

  test('a file whose name is not UTF-8, and that no glob declares, is a refused read', { skip }, () => {
    const repo = makeRepo({ t: { run: `cat src/a.txt "$(printf 'lat\\351n.txt')"`, inputs: ['src/a.txt'] } });
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/lat`), Buffer.from([0xe9]), Buffer.from('n.txt')]), 'l');
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(refusedReads(r.out), ['lat\ufffdn.txt']);
  });

  test('a new file under scratch, and a results file, need no declaring', { skip }, () => {
    const run = 'mkdir -p build && cp src/a.txt build/x && echo 1 > score.json && cat src/a.txt';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], scratch: ['build/**'], results: ['score.json'] } });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /refused/);
    assert.deepEqual(Object.keys(committedOf(repo, 't').results), ['score.json']);
    assert.equal(readFileSync(join(repo, 'score.json'), 'utf-8'), '1\n');
  });

  test('a run that cannot enforce is held to nothing', () => {
    const repo = makeRepo({ t: { run: 'rm src/b.txt; cat secret.txt > gen.txt', inputs: ['src/a.txt'] } }, { 'secret.txt': 's\n' });
    const r = runUnenforced(repo);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').enforced, false);
  });

  for (const [what, run] of [
    ['removes', 'rm out/a.txt && tr a-z A-Z < src/a.txt > out/b.txt'],
    ['renames', 'mv out/a.txt out/b.txt && tr a-z A-Z < src/a.txt > out/a.txt'],
    ['empties the folder of', 'find out -mindepth 1 -delete && tr a-z A-Z < src/a.txt > out/a.txt'],
    ['writes', 'tr a-z A-Z < src/a.txt > out/a.txt'],
  ]) {
    test(`a build that ${what} an output from before the run gets a stamp, with its outputs`, { skip }, () => {
      const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], outputs: ['out/**'] } }, { 'out/a.txt': 'old\n' });
      const r = stamp(repo, ['run']);
      assert.equal(r.status, 0, r.out);
      assert.equal(stampOf(repo, 't').enforced, true);
      assert.ok(Object.keys(stampOf(repo, 't').outputs).length > 0);
    });
  }

  test('run --write stamps a build that empties its output folder and writes the outputs the commit holds', { skip }, () => {
    const run = 'find out -mindepth 1 -delete && tr a-z A-Z < src/a.txt > out/a.txt';
    const repo = makeRepo({ t: { run, inputs: ['src/a.txt'], outputs: ['out/**'] } }, { 'out/a.txt': 'A\n' });
    const r = stamp(repo, ['run', '--write']);
    assert.equal(r.status, 0, r.out);
    assert.equal(committedOf(repo, 't').enforced, true);
    assert.deepEqual(Object.keys(committedOf(repo, 't').outputs), ['out/a.txt']);
  });

  test('a change Landlock does not refuse, such as a new mode, ends CHANGED and names the file', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; chmod +x src/b.txt', inputs: ['src/a.txt'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /CHANGED\s+t: what was there before the run differs after it\. No stamp written\.\n[^\n]*\n\s+changed\s+src\/b\.txt\n/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a results file from before the run may be written again', { skip }, () => {
    const task = { run: `cat src/a.txt; echo '{"score": 0.9}' > result.json`, inputs: ['src/a.txt'], results: ['result.json'] };
    const repo = makeRepo({ t: task }, { 'result.json': '{"score": 0.1}\n' });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').results['result.json'], createHash('sha256').update('{"score": 0.9}\n').digest('hex').slice(0, 12));
    assert.equal(readFileSync(join(repo, 'result.json'), 'utf-8'), '{"score": 0.1}\n');
  });

  test('a results file given as "./out/r.txt" may be written again', { skip }, () => {
    const task = { run: 'cat src/a.txt; mkdir -p out; echo 1 > out/r.txt', inputs: ['src/a.txt'], results: ['./out/r.txt'] };
    const repo = makeRepo({ t: task });
    assert.equal(stamp(repo, ['run']).status, 0);
    const again = stamp(repo, ['run', '--force']);
    assert.equal(again.status, 0, again.out);
  });

  // The task calls io_uring_setup and passes if the call fails with one of the errnos given.
  // On any other result it prints what came back, so a failure's log says what happened.
  const ioUringRun = (errnos) => `cat src/a.txt; python3 -c "import ctypes, sys; r = ctypes.CDLL(None, use_errno=True).syscall(425, 4, ctypes.create_string_buffer(120)); e = ctypes.get_errno(); ok = r < 0 and e in (${errnos.join(', ')},); ok or print('io_uring_setup returned', r, 'errno', e); sys.exit(0 if ok else 1)"`;
  const ioUringRepo = (errnos) => makeRepo({ t: { run: ioUringRun(errnos), inputs: ['src/a.txt'] } });
  // What io_uring_setup gives here before strace sees it, the process's seccomp mode, and the
  // kernel.io_uring_disabled sysctl. Either a seccomp filter, such as a container runtime's, or
  // the sysctl gives an untraced call EPERM. A filter outranks strace, so the task sees EPERM.
  // The sysctl does not: with it at 2 and no filter, the task saw strace's ENOSYS.
  const PROBE = String.raw`
import ctypes
r = ctypes.CDLL(None, use_errno=True).syscall(425, 4, ctypes.create_string_buffer(120))
def read(path, key=None):
    try:
        text = open(path).read()
    except FileNotFoundError:
        return 'missing'
    except OSError:
        return '?'
    if key is None:
        return text.strip()
    return next((l.split()[1] for l in text.splitlines() if l.startswith(key + ':')), '?')
print(ctypes.get_errno() if r < 0 else 0, read('/proc/self/status', 'Seccomp'), read('/proc/sys/kernel/io_uring_disabled'))
`;
  /**
   * The errnos the io_uring task passes on: ENOSYS, and EPERM only where a seccomp filter is
   * what refused the call. Where the cause of an EPERM cannot be told, a string saying why.
   */
  const ioUringErrnos = () => {
    const [errno, seccomp, sysctl] = spawnSync('python3', ['-c', PROBE], { encoding: 'utf-8' }).stdout.trim().split(' ');
    if (errno !== '1') return [38];
    if (seccomp === '0' && sysctl !== '?') return [38];
    if (seccomp === '2' && (sysctl === '0' || sysctl === 'missing')) return [1, 38];
    return `io_uring_setup gets EPERM here, and its cause cannot be told (Seccomp ${seccomp}, io_uring_disabled ${sysctl})`;
  };

  test('a task cannot set up io_uring, whose opens strace does not show', { skip: skip || (!python && 'python3 is absent') }, (t) => {
    const errnos = ioUringErrnos();
    if (typeof errnos === 'string') return t.skip(errnos);
    const r = stamp(ioUringRepo(errnos), ['run']);
    assert.equal(r.status, 0, r.out);
  });

  // With no seccomp filter refusing the call before strace, an EPERM means the inject did not
  // happen, so the io_uring test's task fails on it. strace stands in for whatever returned it.
  test('with no seccomp filter refusing io_uring_setup, the io_uring task fails on EPERM and prints the errno', { skip: skip || (!python && 'python3 is absent') }, (t) => {
    const errnos = ioUringErrnos();
    if (typeof errnos === 'string') return t.skip(errnos);
    if (errnos.includes(1)) return t.skip('a seccomp filter already refuses io_uring_setup here');
    const repo = makeRepo({});
    const r = spawnSync('strace', ['-f', '-qq', '-o', '/dev/null', '-e', 'trace=io_uring_setup', '-e', 'inject=io_uring_setup:error=EPERM', 'sh', '-c', ioUringRun(errnos)], { cwd: repo, encoding: 'utf-8', env: ENV });
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^io_uring_setup returned -1 errno 1$/m);
  });

  // A container runtime's seccomp filter that fails io_uring_setup with EPERM outranks strace's,
  // so the task sees EPERM, not the ENOSYS strace injects. This filter stands in for the runtime's.
  const EPERM_FILTER = `# Installs a seccomp filter that fails io_uring_setup with EPERM, as a container runtime's profile does, then runs the command.
import ctypes, os, struct, sys
libc = ctypes.CDLL(None, use_errno=True)
f = b''.join(struct.pack('HBBI', *i) for i in [
    (0x20, 0, 0, 0),            # load the syscall number
    (0x15, 0, 1, 425),          # io_uring_setup?
    (0x06, 0, 0, 0x00050001),   # fail with EPERM
    (0x06, 0, 0, 0x7fff0000),   # allow
])
buf = ctypes.create_string_buffer(f)
class Prog(ctypes.Structure):
    _fields_ = [('len', ctypes.c_ushort), ('filter', ctypes.c_void_p)]
prog = Prog(4, ctypes.cast(buf, ctypes.c_void_p))
assert libc.prctl(38, 1, 0, 0, 0) == 0
assert libc.prctl(22, 2, ctypes.byref(prog), 0, 0) == 0, ctypes.get_errno()
os.execvp(sys.argv[1], sys.argv[1:])
`;

  test('a task cannot set up io_uring where a seccomp filter already fails the call with EPERM, and is STAMPED', { skip: skip || (!python && 'python3 is absent') }, () => {
    const repo = ioUringRepo([1]);
    const filter = join(realpathSync(tempDir('filter-')), 'eperm.py');
    writeFileSync(filter, EPERM_FILTER);
    const r = spawnSync('python3', [filter, process.execPath, SCRIPT, 'run'], { cwd: repo, encoding: 'utf-8', env: { ...ENV, HOME: repo } });
    const out = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 0, out);
    assert.match(out, /^STAMPED  t  \(1 files, enforced, \d+s\)$/m);
  });

  // Root lists any folder, so this case needs another user.
  test('a run in a repo with a folder that cannot be listed gets no stamp', { skip: skip || (process.getuid?.() === 0 ? 'root lists every folder' : false) }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; echo ran > ran.txt', inputs: ['src/a.txt'], scratch: ['ran.txt'] } }, { 'closed/x': 'x\n', '.gitignore': 'closed/\nran.txt\n' });
    chmodSync(join(repo, 'closed'), 0o300);
    try {
      const r = stamp(repo, ['run']);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /UNLISTED t: a folder could not be listed[^\n]*The task was not run, and no stamp is written\.\n\s+folders \(1\):\n\s+closed\n/);
      assert.ok(!existsSync(join(repo, 'ran.txt')), 'the task ran');
      assert.ok(!hasStamp(repo, 't'));
    } finally {
      chmodSync(join(repo, 'closed'), 0o700);
    }
  });

  test('a local clone of the repo into a temporary folder, which links out of .git or copies, is STAMPED', { skip }, () => {
    const run = 'cat src/a.txt; d=$(mktemp -d) && git clone -q . "$d/c"; s=$?; rm -rf "$d"; exit $s';
    const repo = makeRepo({ t: { run, inputs: ['**'] } });
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 0, r.out);
  });

  test('a file in the repo that only the run\'s errors go to is no change', { skip }, () => {
    const repo = makeRepo({ t: { run: 'cat src/a.txt; echo done >&2', inputs: ['src/**'] } }, { 'err.log': '', '.gitignore': 'err.log\n' });
    const log = openSync(join(repo, 'err.log'), 'w');
    const r = spawnSync(process.execPath, [SCRIPT, 'run'], { cwd: repo, env: { ...ENV, HOME: repo }, stdio: ['ignore', 'pipe', log], encoding: 'utf-8' });
    closeSync(log);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /STAMPED\s+t /);
  });

  test('a new mode on a folder from before the run is a change, and names the folder', { skip }, () => {
    const repo = makeRepo({ t: { run: 'chmod 700 src && cat src/a.txt', inputs: ['src/**'] } });
    chmodSync(join(repo, 'src'), 0o755);
    const r = stamp(repo, ['run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /differs \(1\):\n\s+changed\s+src\n/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('a file whose path holds ") = -1" is placed from strace\'s line', { skip }, () => {
    const files = { 'f(x) = -1.txt': 'f\n', 'g(y) = -2/in.txt': 'g\n' };
    for (const run of ["cat 'f(x) = -1.txt' 'g(y) = -2/in.txt' > /dev/null", "cd 'g(y) = -2' && cat in.txt '../f(x) = -1.txt' > /dev/null"]) {
      const r = stamp(makeRepo({ t: { run, inputs: ['src/a.txt'] } }, files), ['run']);
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(refusedReads(r.out).sort(), ['f(x) = -1.txt', 'g(y) = -2/in.txt']);
    }
  });

  test('a run whose temporary folder is in the repo gets a stamp, and leaves no folder there', { skip }, () => {
    const repo = makeRepo({ t: { run: 'f=$(mktemp) && echo x > "$f" && cat src/a.txt', inputs: ['src/**'] } }, { '.gitignore': 'ignored/\n' });
    mkdirSync(join(repo, 'ignored/tmp'), { recursive: true });
    const r = stamp(repo, ['run'], { TMPDIR: join(repo, 'ignored/tmp') });
    assert.equal(r.status, 0, r.out);
    assert.equal(spawnSync('ls', ['-A', join(repo, 'ignored/tmp')], { encoding: 'utf-8' }).stdout, '');
  });

  test('a run started by a path through a link tells the task the real folder', { skip }, () => {
    const repo = realpathSync(makeRepo({ t: { run: 'test "$PWD" = "$(pwd -P)" && cat src/a.txt', inputs: ['src/**'] } }));
    const via = join(realpathSync(tempDir('via-')), 'l');
    spawnSync('ln', ['-s', repo, via]);
    const r = stamp(via, ['run'], { PWD: via });
    assert.equal(r.status, 0, r.out);
  });
});
