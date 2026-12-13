import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRACED } from './stamp.helpers.mjs';

// refusals.mjs reads strace's text for the enforced run: which reads and writes the kernel
// refused. It also lists, for "stamp discover", the repo files a task opened with nothing
// enforced. These cases build strace's lines by hand, with `hex` writing a path as strace's
// -xx does, so each case reads as the path it is about. The last cases run strace itself.

const MODULE = join(dirname(fileURLToPath(import.meta.url)), 'refusals.mjs');
// Loaded lazily so a missing module fails each case with its own message.
const lib = () => import(MODULE);

const temps = [];
process.once('exit', () => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });
/** A fresh folder by its real path, removed when the process exits. */
const tempDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'refusals-')));
  temps.push(dir);
  return dir;
};

/** A path as strace -xx prints it: every byte as \xNN. A Buffer gives its bytes as they are. */
const hex = (path) => [...(Buffer.isBuffer(path) ? path : Buffer.from(path))]
  .map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join('');
const q = (path) => `"${hex(path)}"`;
const fd = (dir, n = 'AT_FDCWD') => `${n}<${hex(dir)}>`;
const EACCES = '= -1 EACCES (Permission denied)';

const ROOT = '/work/repo';
const readsAll = () => true;
const readsNone = () => false;

describe('refusals.mjs: readRefusals', () => {
  test('a refused openat of an undeclared repo file for reading is a read', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([`512 openat(${fd(ROOT)}, ${q('secret/s.txt')}, O_RDONLY|O_CLOEXEC) ${EACCES}`], ROOT, readsNone);
    assert.deepEqual(r, { reads: ['secret/s.txt'], writes: [], outside: [], outsideFolders: [], unplaced: [] });
  });

  test('a relative path is placed by AT_FDCWD<dir> and by 3<dir>, and open("x.txt") with no folder is unplaced', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([
      `512 openat(${fd(`${ROOT}/src`)}, ${q('a.css')}, O_RDONLY) ${EACCES}`,
      `512 openat(${fd(`${ROOT}/lib`, 3)}, ${q('../b.js')}, O_RDONLY) ${EACCES}`,
      `513 open(${q('x.txt')}, O_RDONLY) ${EACCES}`,
    ], ROOT, readsNone);
    assert.deepEqual(r.reads, ['b.js', 'src/a.css']);
    assert.deepEqual(r.unplaced, ['x.txt (open)']);
  });

  test('a refused read through a declared link names the file the link reaches', async () => {
    const { readRefusals } = await lib();
    const root = tempDir();
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'secret'));
    writeFileSync(join(root, 'secret/s.txt'), 's');
    symlinkSync('../secret/s.txt', join(root, 'src/link-to-secret'));
    const r = readRefusals([`512 openat(${fd(root)}, ${q('src/link-to-secret')}, O_RDONLY) ${EACCES}`], root, readsNone);
    assert.deepEqual(r.reads, ['secret/s.txt']);
  });

  test('a path with .. after a linked folder resolves as the kernel resolves it', async () => {
    const { readRefusals } = await lib();
    const root = tempDir();
    mkdirSync(join(root, 'deep/inner'), { recursive: true });
    writeFileSync(join(root, 'deep/x.txt'), 'x');
    symlinkSync('deep/inner', join(root, 'in'));
    // in/.. is deep, the parent of what the link reaches, not the repo root.
    const r = readRefusals([`512 openat(${fd(root)}, ${q('in/../x.txt')}, O_RDONLY) ${EACCES}`], root, readsNone);
    assert.deepEqual(r.reads, ['deep/x.txt']);
  });

  test('a refused mkdir of a __pycache__ and a refused exclusive create of a .pyc are writes, and no read', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([
      `512 mkdir(${q(`${ROOT}/lambda/__pycache__`)}, 0777) ${EACCES}`,
      `512 openat(${fd(ROOT)}, ${q('lambda/__pycache__/h.cpython-312.pyc.1')}, O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC, 0644) ${EACCES}`,
    ], ROOT, readsNone);
    assert.deepEqual(r.writes, ['lambda/__pycache__', 'lambda/__pycache__/h.cpython-312.pyc.1']);
    assert.deepEqual(r.reads, []);
  });

  test('a refused O_RDWR open is a write where the path is readable, and a read where it is not', async () => {
    const { readRefusals } = await lib();
    const line = `512 openat(${fd(ROOT)}, ${q('db.sqlite')}, O_RDWR|O_CLOEXEC) ${EACCES}`;
    assert.deepEqual(readRefusals([line], ROOT, (rel) => rel === 'db.sqlite').writes, ['db.sqlite']);
    assert.deepEqual(readRefusals([line], ROOT, (rel) => rel === 'db.sqlite').reads, []);
    assert.deepEqual(readRefusals([line], ROOT, readsNone).reads, ['db.sqlite']);
    assert.deepEqual(readRefusals([line], ROOT, readsNone).writes, []);
  });

  test('a refused execve of a repo script is a read', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([`514 execve(${q(`${ROOT}/scripts/build.sh`)}, [${q('build.sh')}], 0x7ffd /* 12 vars */) ${EACCES}`], ROOT, readsAll);
    assert.deepEqual(r, { reads: ['scripts/build.sh'], writes: [], outside: [], outsideFolders: [], unplaced: [] });
  });

  test('a refused rename and an EXDEV link give writes for both paths', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([
      `512 renameat2(${fd(ROOT)}, ${q('out/tmp.json')}, ${fd(ROOT)}, ${q('out/result.json')}, 0) ${EACCES}`,
      `512 linkat(${fd(ROOT)}, ${q('a.txt')}, ${fd(`${ROOT}/scratch`)}, ${q('a.txt')}, 0) = -1 EXDEV (Invalid cross-device link)`,
    ], ROOT, readsAll);
    assert.deepEqual(r.writes, ['a.txt', 'out/result.json', 'out/tmp.json', 'scratch/a.txt']);
    assert.deepEqual(r.reads, []);
  });

  test('ENOENT, EEXIST, successful and unfinished lines are ignored', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([
      `512 openat(${fd(ROOT)}, ${q('gone.txt')}, O_RDONLY) = -1 ENOENT (No such file or directory)`,
      `512 mkdir(${q(`${ROOT}/out`)}, 0777) = -1 EEXIST (File exists)`,
      `512 openat(${fd(ROOT)}, ${q('ok.txt')}, O_RDONLY) = 3<${hex(`${ROOT}/ok.txt`)}>`,
      `512 openat(${fd(ROOT)}, ${q('half.txt')}, O_RDONLY <unfinished ...>`,
      `512 <... openat resumed>) = 3<${hex(`${ROOT}/half.txt`)}>`,
      `512 --- SIGCHLD {si_signo=SIGCHLD, si_code=CLD_EXITED, si_pid=513} ---`,
      `512 +++ exited with 0 +++`,
    ], ROOT, readsNone);
    assert.deepEqual(r, { reads: [], writes: [], outside: [], outsideFolders: [], unplaced: [] });
  });

  test('a refused path under .git or .stamps is listed as any other, since an enforced task may not write there', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([
      `512 openat(${fd(ROOT)}, ${q('.git/index.lock')}, O_RDWR|O_CREAT|O_EXCL, 0666) ${EACCES}`,
      `512 openat(${fd(ROOT)}, ${q('.stamps/t.json')}, O_RDONLY) ${EACCES}`,
    ], ROOT, readsNone);
    assert.deepEqual(r.writes, ['.git/index.lock']);
    assert.deepEqual(r.reads, ['.stamps/t.json']);
  });

  test('a path outside the repo goes to outside, absolute', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([
      `512 openat(${fd(ROOT)}, ${q('../other/x')}, O_RDONLY) ${EACCES}`,
      `512 openat(${fd(ROOT)}, ${q('/etc/shadow')}, O_RDONLY) ${EACCES}`,
      `512 openat(${fd(ROOT)}, ${q('/work/repository-not/y')}, O_RDONLY) ${EACCES}`,
    ], ROOT, readsNone);
    assert.deepEqual(r, { reads: [], writes: [], outside: ['/etc/shadow', '/work/other/x', '/work/repository-not/y'], outsideFolders: [], unplaced: [] });
  });

  test('a refused mkdir outside the repo is listed in outsideFolders too', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([
      `512 mkdir(${q('/work/cache')}, 0777) ${EACCES}`,
      `512 openat(${fd(ROOT)}, ${q('../new.txt')}, O_WRONLY|O_CREAT|O_TRUNC, 0644) ${EACCES}`,
    ], ROOT, readsNone);
    assert.deepEqual(r.outside, ['/work/cache', '/work/new.txt']);
    assert.deepEqual(r.outsideFolders, ['/work/cache']);
  });

  test('a name with a byte that is not UTF-8 decodes to its bytes, and is placed through a link with such a name', async () => {
    const { readRefusals } = await lib();
    const root = tempDir();
    mkdirSync(join(root, 'secret'));
    writeFileSync(join(root, 'secret/s.txt'), 's');
    const bad = Buffer.concat([Buffer.from('bad'), Buffer.from([0xff])]);
    symlinkSync('secret', Buffer.concat([Buffer.from(`${root}/`), bad]));
    const r = readRefusals([
      `512 openat(${fd(root)}, ${q(Buffer.concat([bad, Buffer.from('/s.txt')]))}, O_RDONLY) ${EACCES}`,
      `512 openat(${fd(root)}, ${q(Buffer.from([0x78, 0xff, 0x79]))}, O_RDONLY) ${EACCES}`,
    ], root, readsNone);
    // The second name is kept under the text its bytes decode to, as stamp.mjs keeps it.
    assert.deepEqual(r.reads, ['secret/s.txt', Buffer.from([0x78, 0xff, 0x79]).toString('utf8')]);
  });

  test('a call that acts on a link names the link, not what it reaches', async () => {
    const { readRefusals } = await lib();
    const root = tempDir();
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'out'));
    writeFileSync(join(root, 'src/a.js'), 'a');
    symlinkSync('../src/a.js', join(root, 'out/l'));
    const r = readRefusals([
      `512 unlinkat(${fd(root)}, ${q('out/l')}, 0) ${EACCES}`,
      `512 renameat2(${fd(root)}, ${q('out/l')}, ${fd(root)}, ${q('out/m')}, 0) ${EACCES}`,
      `512 openat(${fd(root)}, ${q('out/l')}, O_RDONLY|O_NOFOLLOW) ${EACCES}`,
    ], root, readsNone);
    assert.deepEqual(r.writes, ['out/l', 'out/m']);
    assert.deepEqual(r.reads, ['out/l']);
  });

  test('a refused symlink names the link it would make, and not its target', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([`512 symlinkat(${q('../secret/s.txt')}, ${fd(ROOT)}, ${q('src/l')}) ${EACCES}`], ROOT, readsAll);
    assert.deepEqual(r, { reads: [], writes: ['src/l'], outside: [], outsideFolders: [], unplaced: [] });
  });

  test('a descriptor that is not a folder places nothing: the path is unplaced', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([`512 inotify_add_watch(3<${hex('anon_inode:inotify')}>, ${q('src')}, IN_MODIFY) ${EACCES}`], ROOT, readsNone);
    assert.deepEqual(r, { reads: [], writes: [], outside: [], outsideFolders: [], unplaced: ['src (inotify_add_watch)'] });
  });

  test('a line strace writes without -o, under [pid N], is read too', async () => {
    const { readRefusals } = await lib();
    const r = readRefusals([`[pid   512] openat(${fd(ROOT)}, ${q('a.txt')}, O_RDONLY) ${EACCES}`], ROOT, readsNone);
    assert.deepEqual(r.reads, ['a.txt']);
  });
});

describe('refusals.mjs: readDiscovery', () => {
  test('it lists the descriptor paths of opens for reading and the link a readlink reads, and leaves out .git and writes', async () => {
    const { readDiscovery } = await lib();
    const root = tempDir();
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'lib'));
    writeFileSync(join(root, 'lib/real.txt'), 'r');
    symlinkSync('../lib/real.txt', join(root, 'src/l'));
    const files = readDiscovery([
      `512 openat(${fd(root)}, ${q('src/link-to-a')}, O_RDONLY|O_CLOEXEC) = 3<${hex(`${root}/a.txt`)}>`,
      `512 openat(${fd(root)}, ${q('b.txt')}, O_RDWR) = 4<${hex(`${root}/b.txt`)}>`,
      `512 openat(${fd(root)}, ${q('log.txt')}, O_WRONLY|O_CREAT|O_TRUNC, 0644) = 5<${hex(`${root}/log.txt`)}>`,
      `512 openat(${fd(root)}, ${q('.git/HEAD')}, O_RDONLY) = 6<${hex(`${root}/.git/HEAD`)}>`,
      `512 openat(${fd(root)}, ${q('/etc/ld.so.cache')}, O_RDONLY) = 3<${hex('/etc/ld.so.cache')}>`,
      `512 readlinkat(${fd(root)}, ${q('src/l')}, ${q('../lib/real.txt')}, 4095) = 15`,
      `513 execve(${q(`${root}/run.sh`)}, [${q('run.sh')}], 0x7ffd /* 3 vars */) = 0`,
      `513 execve(${q('tool')}, [${q('tool')}], 0x7ffd /* 3 vars */) = 0`,
      `512 openat(${fd(root)}, ${q('out.db')}, O_RDWR|O_CREAT|O_TRUNC, 0644) = 7<${hex(`${root}/out.db`)}>`,
      `512 openat(${fd(root)}, ${q('tmpXyz')}, O_RDWR|O_CREAT|O_EXCL, 0600) = 8<${hex(`${root}/tmpXyz`)}>`,
      `512 openat(${fd(root)}, ${q('kept.db')}, O_RDWR|O_CREAT, 0644) = 9<${hex(`${root}/kept.db`)}>`,
    ], root);
    // readlink reads the link itself, as stamp.mjs counts it. An open that makes or empties
    // a file reads nothing that was there, and one with O_CREAT alone may read what was.
    assert.deepEqual(files, ['a.txt', 'b.txt', 'kept.db', 'run.sh', 'src/l']);
  });
});

describe('refusals.mjs: what is printed', () => {
  test('printRefusals gives the lines for refused reads, writes and unplaced paths', async () => {
    const { printRefusals } = await lib();
    const lines = printRefusals('t', { reads: ['secret/s.txt', 'src/x.css'], writes: ['lambda/__pycache__'], outside: ['/etc/x'], unplaced: ['x.txt (open)'] });
    assert.deepEqual(lines, [
      'REFUSED  t: the task read files its globs do not declare, and the kernel refused them. No stamp written.',
      '    refused reads (2):',
      '      secret/s.txt',
      '      src/x.css',
      '    Add each to "inputs", or to "covered" if a hashed input pins it. "stamp discover t"',
      '    lists every file the task reads, where this run may have stopped at the first.',
      '    refused writes (1):',
      '      lambda/__pycache__',
      '    A refused write is not a failure. Name a folder the task must write in under "scratch".',
      '    could not place (1):',
      '      x.txt (open)',
    ]);
  });

  test('printRefusals leaves out a section with nothing in it', async () => {
    const { printRefusals } = await lib();
    const lines = printRefusals('t', { reads: ['a.txt'], writes: [], outside: [], unplaced: [] });
    assert.deepEqual(lines, [
      'REFUSED  t: the task read files its globs do not declare, and the kernel refused them. No stamp written.',
      '    refused reads (1):',
      '      a.txt',
      '    Add each to "inputs", or to "covered" if a hashed input pins it. "stamp discover t"',
      '    lists every file the task reads, where this run may have stopped at the first.',
    ]);
  });

  test('printDiscovery lists what was read but not declared and what was declared but never read, 15 at most', async () => {
    const { printDiscovery } = await lib();
    const declared = Array.from({ length: 17 }, (_, i) => `in/${String(i).padStart(2, '0')}.txt`);
    const lines = printDiscovery('t', ['in/00.txt', 'notes.md'], (rel) => rel.startsWith('in/'), declared);
    assert.deepEqual(lines, [
      'DISCOVER t: advice from one unenforced run, not a stamp.',
      '    read but not declared (1):',
      '      notes.md',
      '    declared but never read (16):',
      ...declared.slice(1, 16).map((f) => `      ${f}`),
      '      ... and 1 more',
    ]);
    assert.deepEqual(printDiscovery('t', ['in/00.txt'], () => true, ['in/00.txt']), ['DISCOVER t: advice from one unenforced run, not a stamp.']);
  });
});

// Each run under strace makes io_uring_setup fail with ENOSYS, so a task cannot read files
// through io_uring, whose opens strace does not show. The traced tests cannot catch a lost
// inject on a host that already refuses the call, so this reads the flags and needs no strace.
describe('refusals.mjs: the strace flags', () => {
  // It reads the flags as the constants spell them. strace takes other spellings of the same
  // flags too; one of those here fails this test, and the test is changed to read it.
  /** The values that follow each `-e` in `flags`. */
  const expressions = (flags) => flags.flatMap((f, i) => (f === '-e' ? [flags[i + 1]] : []));
  for (const name of ['REFUSAL_STRACE', 'DISCOVER_STRACE']) {
    test(`${name} traces io_uring_setup and makes it fail with ENOSYS`, async () => {
      const e = expressions((await lib())[name]);
      assert.ok(e.includes('inject=io_uring_setup:error=ENOSYS'), `${name} has ${e.join(' ')}`);
      const trace = e.find((x) => x.startsWith('trace='));
      assert.ok(trace?.slice('trace='.length).split(',').includes('io_uring_setup'), `${name} has ${e.join(' ')}`);
    });
  }
});

// The flags have to work together on the strace that runs them. Skipped where strace is
// missing or cannot trace.
const straceWorks = spawnSync('strace', ['-qq', '-o', '/dev/null', 'true']).status === 0;
describe('refusals.mjs: under strace', { skip: TRACED || (straceWorks ? false : 'strace is absent or cannot trace here') }, () => {
  test('readDiscovery reads a real DISCOVER_STRACE log, after a cd', async () => {
    const { DISCOVER_STRACE, readDiscovery } = await lib();
    const root = tempDir();
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'a.txt'), 'a');
    writeFileSync(join(root, 'b.txt'), 'b');
    const log = join(tempDir(), 'trace.log');
    const r = spawnSync('strace', [...DISCOVER_STRACE, '-o', log, 'sh', '-c', 'cat a.txt; cd sub; cat ../b.txt'], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readDiscovery(readFileSync(log, 'latin1').split('\n'), root), ['a.txt', 'b.txt']);
  });

  test('strace accepts the REFUSAL_STRACE flags together', async () => {
    const { REFUSAL_STRACE } = await lib();
    const log = join(tempDir(), 'trace.log');
    const r = spawnSync('strace', [...REFUSAL_STRACE, '-o', log, 'true'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });
});
