import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lib, tempDir, makeRepo, PASS, tree } from './stamp.helpers.mjs';
import { countSteps } from './count-steps.mjs';

// stamp.mjs: the trace parser, given traces written out by hand, the tree
// before a run, and the coverage check. stamp.helpers.mjs holds what the files share.

describe('stamp.mjs: the trace parser', () => {
  const ROOT = '/repo';
  const parse = async (before, ...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, before);
  const open = (pid, path, flags = 'O_RDONLY|O_CLOEXEC', result = `3<${ROOT}/${path}>`) =>
    `${pid} openat(AT_FDCWD<${ROOT}>, "${path}", ${flags}) = ${result}`;
  const ENOENT = '-1 ENOENT (No such file or directory)';

  test('a read-only open of a file from before the run is a read', async () => {
    const t = await parse(tree('src/a.txt'), open(100, 'src/a.txt'));
    assert.deepEqual([...t.reads], ['src/a.txt']);
    assert.equal(t.refused, null);
  });

  test('a file the task makes is its own, and a read of it is no read', async () => {
    const t = await parse(tree('src/a.txt'), open(100, 'out.txt', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open(100, 'out.txt'));
    assert.deepEqual([...t.writes], ['out.txt']);
    assert.deepEqual([...t.reads], []);
    assert.equal(t.refused, null);
  });

  test('the file read is the one strace prints for the descriptor, whatever name the call gave', async () => {
    const before = tree('shared/x', ['build/out', '../shared']);
    const t = await parse(before, open(100, 'build/out/x', 'O_RDONLY', `3<${ROOT}/shared/x>`));
    assert.deepEqual([...t.reads].sort(), ['build/out', 'shared/x']);
    assert.equal(t.refused, null);
  });

  test('an ENOENT from an open or a stat call is a probe', async () => {
    const t = await parse(
      tree('src/a.txt'),
      open(100, 'missing.cfg', 'O_RDONLY', ENOENT),
      `100 newfstatat(AT_FDCWD<${ROOT}>, "probe.json", 0x7ffc1, 0) = ${ENOENT}`,
      `100 access("${ROOT}/other.rc", R_OK) = ${ENOENT}`,
    );
    assert.deepEqual([...t.probes].sort(), ['missing.cfg', 'other.rc', 'probe.json']);
    assert.deepEqual([...t.reads], []);
  });

  test('a path probed while absent and then made by the task is no probe', async () => {
    const t = await parse(
      tree('build/'),
      `100 newfstatat(AT_FDCWD<${ROOT}>, "build/src", 0x7ffc1, 0) = ${ENOENT}`,
      `101 symlinkat("../shared", AT_FDCWD<${ROOT}>, "build/src") = 0`,
      `100 newfstatat(AT_FDCWD<${ROOT}>, "tmp/d2", 0x7ffc1, 0) = ${ENOENT}`,
      `100 mkdirat(AT_FDCWD<${ROOT}>, "tmp/d2", 0777) = 0`,
    );
    assert.deepEqual([...t.probes], []);
    assert.deepEqual([...t.writes].sort(), ['build/src', 'tmp/d2']);
  });

  test('an unfinished call and its resumed line join into one call', async () => {
    const t = await parse(
      tree('src/a.txt', 'src/b.txt'),
      `101 openat(AT_FDCWD<${ROOT}>, "src/b.txt", O_RDONLY <unfinished ...>`,
      open(100, 'src/a.txt'),
      `101 <... openat resumed>) = 4<${ROOT}/src/b.txt>`,
    );
    assert.deepEqual([...t.reads].sort(), ['src/a.txt', 'src/b.txt']);
  });

  test('where strace prints no path for the descriptor, the path is walked from the directory it prints for AT_FDCWD', async () => {
    const t = await parse(tree('src/a.txt', 'sub/'), `100 openat(AT_FDCWD<${ROOT}/sub>, "../src/a.txt", O_RDONLY) = 3`);
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('with no directory printed, it resolves against a preceding chdir, which a forked child inherits', async () => {
    const t = await parse(
      tree('sub/c.txt', 'sub/d.txt'),
      `100 chdir("${ROOT}/sub") = 0`,
      '100 open("c.txt", O_RDONLY) = 3',
      '100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD) = 200',
      '200 open("d.txt", O_RDONLY) = 3',
    );
    assert.deepEqual([...t.reads].sort(), ['sub/c.txt', 'sub/d.txt']);
  });

  test('the directory strace prints for AT_FDCWD is where the process is, whatever chdir was read before', async () => {
    const t = await parse(
      tree('sub/c.txt', 'other/c.txt'),
      `100 chdir("${ROOT}/sub") = 0`,
      `100 newfstatat(AT_FDCWD<${ROOT}/other>, "c.txt", {st_mode=S_IFREG|0644, st_size=2, ...}, 0) = 0`,
      '100 open("c.txt", O_RDONLY) = 3',
    );
    assert.deepEqual([...t.reads], ['other/c.txt']);
  });

  test('a successful execve of a repo file is a read', async () => {
    const t = await parse(tree('bin/tool'), `100 execve("${ROOT}/bin/tool", ["tool"], 0x7ffd /* 5 vars */) = 0`);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('paths outside the repo and under .git/ or .stamps/ are ignored, and an open of a directory is no read', async () => {
    const t = await parse(
      tree('src/a.txt'),
      `100 openat(AT_FDCWD<${ROOT}>, "/etc/passwd", O_RDONLY) = 3</etc/passwd>`,
      open(100, '.git/HEAD'),
      open(100, '.stamps/t.json'),
      open(100, 'src', 'O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY'),
      open(100, 'src', 'O_RDONLY'),
    );
    assert.deepEqual([...t.reads], []);
    assert.equal(t.external, 1);
    assert.equal(t.refused, null);
  });

  test('a read-write open of a file from before the run is a read, and one that makes a file is not', async () => {
    const t = await parse(
      tree('secret.cfg', 'old.db'),
      open(100, 'secret.cfg', 'O_RDWR|O_CLOEXEC'),
      open(100, 'old.db', 'O_RDWR|O_CREAT|O_CLOEXEC, 0644'),
      open(100, 'new.db', 'O_RDWR|O_CREAT|O_CLOEXEC, 0644'),
      open(100, 'excl.txt', 'O_RDWR|O_CREAT|O_EXCL, 0600'),
      open(100, 'log.txt', 'O_WRONLY|O_CREAT|O_APPEND, 0644'),
    );
    assert.deepEqual([...t.reads].sort(), ['old.db', 'secret.cfg']);
    assert.deepEqual([...t.writes].sort(), ['excl.txt', 'log.txt', 'new.db']);
    assert.equal(t.refused, null);
  });

  test('a name strace prints with escapes is decoded, in the path, the directory and the descriptor', async () => {
    const before = tree('src/café.txt', 'déjà/vu.txt', 'a"b\\c\tx', 'a>b/i.txt');
    const t = await parse(
      before,
      `100 openat(AT_FDCWD<${ROOT}>, "src/caf\\303\\251.txt", O_RDONLY) = 3`,
      `100 openat(AT_FDCWD<${ROOT}/d\\303\\251j\\303\\240>, "vu.txt", O_RDONLY) = 3<${ROOT}/d\\303\\251j\\303\\240/vu.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "a\\\"b\\\\c\\tx", O_RDONLY) = 3`,
      `100 openat(AT_FDCWD<${ROOT}>, "a>b/i.txt", O_RDONLY) = 3<${ROOT}/a\\76b/i.txt>`,
    );
    assert.deepEqual([...t.reads].sort(), ['a"b\\c\tx', 'a>b/i.txt', 'déjà/vu.txt', 'src/café.txt']);
    assert.equal(t.refused, null);
  });

  test('a file the task wrote and renamed is its own output under the new name', async () => {
    const t = await parse(
      tree('src/a.txt'),
      open(100, 'out/r.tmp', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
      `100 renameat2(AT_FDCWD<${ROOT}>, "out/r.tmp", AT_FDCWD<${ROOT}>, "out/r.json", RENAME_NOREPLACE) = 0`,
      open(100, 'out/r.json'),
      open(100, 'out/s.tmp', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
      `100 rename("out/s.tmp", "out/s.json") = 0`,
      open(100, 'out/s.json'),
    );
    assert.deepEqual([...t.reads], []);
    assert.ok(t.writes.has('out/r.json') && t.writes.has('out/s.json'));
    assert.equal(t.refused, null);
  });

  test('an O_TMPFILE open of a folder reads nothing', async () => {
    const t = await parse(
      tree('tmp/'),
      open(100, 'tmp', 'O_RDWR|O_EXCL|O_NOFOLLOW|O_CLOEXEC|O_TMPFILE, 0600', `7<${ROOT}/tmp/#719 (deleted)>`),
      open(100, 'gone', 'O_RDWR|O_CLOEXEC|O_TMPFILE, 0600', ENOENT),
    );
    assert.deepEqual([...t.reads], []);
    assert.deepEqual([...t.probes], []);
    assert.equal(t.refused, null);
  });

  test("a bracket or a comma in a descriptor's folder name does not split the arguments", async () => {
    const t = await parse(
      tree('odd(dir/f.txt', 'x]y/g.txt', 'a,b{/h.txt', 'a>b/i.txt'),
      `100 openat(3<${ROOT}/odd(dir>, "f.txt", O_RDONLY|O_CLOEXEC) = 4<${ROOT}/odd(dir/f.txt>`,
      `100 openat(3<${ROOT}/x]y>, "g.txt", O_RDONLY) = 4`,
      `100 openat(3<${ROOT}/a,b{>, "h.txt", O_RDONLY) = 4`,
      `100 openat(3<${ROOT}/a\\76b>, "i.txt", O_RDONLY) = 4`,
    );
    assert.deepEqual([...t.reads].sort(), ['a,b{/h.txt', 'a>b/i.txt', 'odd(dir/f.txt', 'x]y/g.txt']);
  });

  test('a path whose name holds a flag is read by its flags argument alone', async () => {
    const t = await parse(
      tree('docs/O_TMPFILE.md', 'docs/O_WRONLY.md', 'docs/O_TRUNC.md'),
      '100 openat(AT_FDCWD</repo>, "docs/O_TMPFILE.md", O_RDONLY) = 3',
      '100 open("/repo/docs/O_WRONLY.md", O_RDONLY) = 3',
      '100 openat2(AT_FDCWD</repo>, "docs/O_TRUNC.md", {flags=O_RDONLY|O_CLOEXEC, mode=0, resolve=0}, 24) = 3',
    );
    assert.deepEqual([...t.reads].sort(), ['docs/O_TMPFILE.md', 'docs/O_TRUNC.md', 'docs/O_WRONLY.md']);
    assert.deepEqual([...t.writes], []);
    assert.equal(t.refused, null);
  });

  test('a file reached through a path outside the repo is a read, and is not refused', async () => {
    const t = await parse(
      tree('src/a.txt'),
      `100 openat(AT_FDCWD<${ROOT}>, "/proc/self/fd/3", O_RDONLY) = 4<${ROOT}/src/a.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "/elsewhere/link/a.txt", O_RDONLY) = 4<${ROOT}/src/a.txt>`,
    );
    assert.deepEqual([...t.reads], ['src/a.txt']);
    assert.equal(t.refused, null);
  });
});

// One case per name in the script's PROBE and OPEN lists, each line as strace 6.8 prints that
// call. The names are written out here, not taken from the script, so a name the script drops
// fails its own case. The script does not export the lists, so no check sees a name it adds:
// give a new name its case here.
describe('stamp.mjs: the trace parser, on each call it reads a look or an open from', () => {
  const ROOT = '/repo';
  const parse = async (before, line) => (await lib()).parseTrace(line, ROOT, before);
  const ENOENT = '-1 ENOENT (No such file or directory)';
  const at = `AT_FDCWD<${ROOT}>`;
  const looks = {
    stat: `stat("${ROOT}/missing.cfg", 0x7ffc1)`,
    lstat: `lstat("${ROOT}/missing.cfg", 0x7ffc1)`,
    stat64: `stat64("${ROOT}/missing.cfg", 0x7ffc1)`,
    lstat64: `lstat64("${ROOT}/missing.cfg", 0x7ffc1)`,
    newfstatat: `newfstatat(${at}, "missing.cfg", 0x7ffc1, 0)`,
    fstatat64: `fstatat64(${at}, "missing.cfg", 0x7ffc1, 0)`,
    statx: `statx(${at}, "missing.cfg", AT_STATX_SYNC_AS_STAT, STATX_BASIC_STATS, 0x7ffc1)`,
    access: `access("${ROOT}/missing.cfg", R_OK)`,
    faccessat: `faccessat(${at}, "missing.cfg", R_OK)`,
    faccessat2: `faccessat2(${at}, "missing.cfg", R_OK, 0)`,
    readlink: `readlink("${ROOT}/missing.cfg", 0x7ffc1, 512)`,
    readlinkat: `readlinkat(${at}, "missing.cfg", 0x7ffc1, 512)`,
  };
  for (const [sys, call] of Object.entries(looks)) {
    test(`${sys} on a repo path that is not there is a probe`, async () => {
      const t = await parse(tree('src/a.txt'), `100 ${call} = ${ENOENT}`);
      assert.deepEqual([...t.probes], ['missing.cfg']);
      assert.deepEqual([...t.reads], []);
      assert.equal(t.refused, null);
    });
  }

  const fd = (path) => `3<${ROOT}/${path}>`;
  const opens = {
    open: [`open("${ROOT}/src/a.txt", O_RDONLY) = ${fd('src/a.txt')}`, { reads: ['src/a.txt'], writes: [] }],
    openat: [`openat(${at}, "src/a.txt", O_RDONLY) = ${fd('src/a.txt')}`, { reads: ['src/a.txt'], writes: [] }],
    openat2: [`openat2(${at}, "src/a.txt", {flags=O_RDONLY|O_CLOEXEC, resolve=0}, 24) = ${fd('src/a.txt')}`, { reads: ['src/a.txt'], writes: [] }],
    creat: [`creat("${ROOT}/out.txt", 0644) = ${fd('out.txt')}`, { reads: [], writes: ['out.txt'] }],
  };
  for (const [sys, [call, want]] of Object.entries(opens)) {
    const what = want.reads.length ? 'an open of a file from before the run is a read' : 'a new file is a write';
    test(`${sys}: ${what}`, async () => {
      const t = await parse(tree('src/a.txt'), `100 ${call}`);
      assert.deepEqual({ reads: [...t.reads], writes: [...t.writes] }, want);
      assert.equal(t.refused, null);
    });
  }

  test('readlink of a link from before the run is a read of the link', async () => {
    const t = await parse(tree('src/a.txt', ['lnk', 'src/a.txt']), `100 readlink("${ROOT}/lnk", "src/a.txt", 512) = 9`);
    assert.deepEqual([...t.reads], ['lnk']);
    assert.equal(t.refused, null);
  });
});

describe('stamp.mjs: the trace parser walks links over the tree from before the run', () => {
  const ROOT = '/repo';
  const BEFORE = tree('shared/fonts/a.txt', 'shared/app.js', 'shared/a.txt', 'web/a.txt', ['web/fonts', '../shared/fonts'], ['web/app.js', '../shared/app.js'], ['web/etc', '/etc']);
  const parse = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE);
  const ENOENT = '-1 ENOENT (No such file or directory)';

  test('a read through a linked folder or file is a read of the link and of the file it reaches', async () => {
    const t = await parse(
      `100 openat(AT_FDCWD<${ROOT}>, "web/fonts/a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`,
      `100 openat(AT_FDCWD<${ROOT}/web>, "app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
      `100 openat(AT_FDCWD<${ROOT}>, "web/etc/hostname", O_RDONLY) = 3</etc/hostname>`,
      `100 openat(AT_FDCWD<${ROOT}>, "web/fonts/b.txt", O_RDONLY) = ${ENOENT}`,
    );
    assert.deepEqual([...t.reads].sort(), ['shared/app.js', 'shared/fonts/a.txt', 'web/app.js', 'web/etc', 'web/fonts']);
    assert.deepEqual([...t.probes], ['shared/fonts/b.txt']);
    assert.equal(t.external, 1, 'a link out of the repo reaches a file outside it, which is not a read');
    assert.equal(t.refused, null);
  });

  test('a chdir, an open of a folder and a readlink that cross a linked folder each read the link', async () => {
    const crossings = {
      chdir: [`100 chdir("${ROOT}/web/fonts") = 0`, `100 open("a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`],
      folder: [`100 openat(AT_FDCWD<${ROOT}>, "web/fonts", O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY) = 3<${ROOT}/shared/fonts>`],
      readlink: [`100 readlink("${ROOT}/web/fonts", "../shared/fonts", 4096) = 15`],
      readlinkat: [`100 readlinkat(AT_FDCWD<${ROOT}/web>, "fonts", "../shared/fonts", 4096) = 15`],
    };
    for (const [name, lines] of Object.entries(crossings)) {
      const t = await parse(...lines);
      assert.ok(t.reads.has('web/fonts'), `${name}: ${[...t.reads]}`);
      assert.equal(t.refused, null, name);
    }
    const afterChdir = await parse(...crossings.chdir);
    assert.deepEqual([...afterChdir.reads].sort(), ['shared/fonts/a.txt', 'web/fonts']);
  });

  test('a `..` after a linked folder leads out of the folder the link reaches', async () => {
    const t = await parse(`100 openat(AT_FDCWD<${ROOT}>, "web/fonts/../a.txt", O_RDONLY) = 3<${ROOT}/shared/a.txt>`);
    assert.deepEqual([...t.reads].sort(), ['shared/a.txt', 'web/fonts']);
    assert.equal(t.refused, null);
  });

  test('a link crossed to write a new file is no read, and the file is the task\'s own under its real path', async () => {
    const t = await parse(
      `100 openat(AT_FDCWD<${ROOT}>, "web/fonts/t.tmp", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/shared/fonts/t.tmp>`,
      `100 renameat2(AT_FDCWD<${ROOT}>, "web/fonts/t.tmp", AT_FDCWD<${ROOT}>, "web/fonts/gen.txt", RENAME_NOREPLACE) = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "shared/fonts/gen.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/gen.txt>`,
    );
    assert.deepEqual([...t.reads], []);
    assert.ok(t.writes.has('shared/fonts/gen.txt'));
    assert.equal(t.refused, null);
  });

  test('a stat through a link that leaves the repo is no read of the link, and an open through it is', async () => {
    const stat = await parse(`100 newfstatat(AT_FDCWD<${ROOT}>, "web/etc/.", {st_mode=S_IFDIR|0755, st_size=4096, ...}, 0) = 0`);
    assert.deepEqual([...stat.reads], []);
    const read = await parse(`100 openat(AT_FDCWD<${ROOT}>, "web/etc/hostname", O_RDONLY) = 3</etc/hostname>`);
    assert.deepEqual([...read.reads], ['web/etc']);
  });

  test('a link the task makes is followed, and is no read itself', async () => {
    const t = await parse(
      `100 mkdir("build", 0777) = 0`,
      `100 symlinkat("../shared", AT_FDCWD<${ROOT}>, "build/src") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "build/src/a.txt", O_RDONLY) = 3<${ROOT}/shared/a.txt>`,
      `100 symlink("../web/fonts", "build/f") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "build/f/a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "build/../shared/app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
    );
    assert.deepEqual([...t.reads].sort(), ['shared/a.txt', 'shared/app.js', 'shared/fonts/a.txt', 'web/fonts']);
    assert.equal(t.refused, null);
  });

  test('a link the task makes is followed under the name it has after a rename, of it or of a folder above it', async () => {
    const t = await parse(
      `100 mkdir("stage", 0777) = 0`,
      `100 symlinkat("../web/fonts", AT_FDCWD<${ROOT}>, "stage/f") = 0`,
      `100 rename("stage/f", "stage/g") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "stage/g/a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`,
      `100 rename("stage", "dist") = 0`,
      `100 linkat(AT_FDCWD<${ROOT}>, "dist/g", AT_FDCWD<${ROOT}>, "dist/h", 0) = 0`,
      `100 unlinkat(AT_FDCWD<${ROOT}>, "dist/g", 0) = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "dist/h/../app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
    );
    assert.deepEqual([...t.reads].sort(), ['shared/app.js', 'shared/fonts/a.txt', 'web/fonts']);
    assert.equal(t.refused, null);
  });

  test('a read that reached a file by a way the walk does not show gets no stamp', async () => {
    const t = await parse(
      `100 rename("/elsewhere/thing", "${ROOT}/in") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "in/a.txt", O_RDONLY) = 3<${ROOT}/shared/fonts/a.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "shared/app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
    );
    assert.equal(t.refused?.why, 'unfollowed');
    assert.equal(t.refused.path, 'shared/fonts/a.txt');
    assert.ok(!t.reads.has('shared/app.js'), 'nothing is read after the call that ends the reading');
  });

  test('a `..` after a name that came from outside the repo gets no stamp, since the name may be a link', async () => {
    const t = await parse(
      `100 rename("/elsewhere/thing", "${ROOT}/in") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "in/../shared/app.js", O_RDONLY) = 3<${ROOT}/shared/app.js>`,
    );
    assert.equal(t.refused?.why, 'unfollowed');
  });
});

describe('stamp.mjs: the trace parser ends at the first call that changes what was there before the run', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', 'src/b.txt', 'empty/', 'shared/x', ['lnk', 'shared/x'], 'tmp/t1', 'tmp/sub/t2');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const open = (path, flags = 'O_RDONLY', at = path) => `100 openat(AT_FDCWD<${ROOT}>, "${path}", ${flags}) = 3<${ROOT}/${at}>`;
  const mv = (from, to, flags = '0') => `100 renameat2(AT_FDCWD<${ROOT}>, "${from}", AT_FDCWD<${ROOT}>, "${to}", ${flags}) = 0`;

  const breaks = {
    'removes a file': [`100 unlinkat(AT_FDCWD<${ROOT}>, "src/a.txt", 0) = 0`, { why: 'removed', path: 'src/a.txt', call: 'unlinkat' }],
    'removes a link': [`100 unlink("lnk") = 0`, { why: 'removed', path: 'lnk', call: 'unlink' }],
    'removes a folder': [`100 rmdir("${ROOT}/empty") = 0`, { why: 'removed', path: 'empty', call: 'rmdir' }],
    'renames a file': [mv('src/a.txt', 'n1'), { why: 'renamed', path: 'src/a.txt', call: 'renameat2' }],
    'renames a folder': [`100 rename("src", "lib") = 0`, { why: 'renamed', path: 'src', call: 'rename' }],
    'renames a file out of the repo': [`100 rename("src/a.txt", "/elsewhere/a") = 0`, { why: 'renamed', path: 'src/a.txt', call: 'rename' }],
    'renames a file of its own onto one': [mv('n1', 'src/a.txt'), { why: 'replaced', path: 'src/a.txt', call: 'renameat2' }],
    'swaps one with a file of its own': [mv('n1', 'src/a.txt', 'RENAME_EXCHANGE'), { why: 'renamed', path: 'src/a.txt', call: 'renameat2' }],
    'makes a hard link to one': [`100 linkat(AT_FDCWD<${ROOT}>, "src/a.txt", AT_FDCWD<${ROOT}>, "n1", 0) = 0`, { why: 'hard linked', path: 'src/a.txt', call: 'linkat' }],
    'opens one to write': [open('src/a.txt', 'O_WRONLY|O_APPEND'), { why: 'wrote', path: 'src/a.txt', call: 'openat' }],
    'truncates one': [open('src/a.txt', 'O_RDWR|O_TRUNC'), { why: 'wrote', path: 'src/a.txt', call: 'openat' }],
    'writes one through a link': [open('lnk', 'O_WRONLY|O_CREAT|O_TRUNC, 0666', 'shared/x'), { why: 'wrote', path: 'shared/x', call: 'openat' }],
  };
  for (const [name, [line, want]] of Object.entries(breaks)) {
    test(`a task that ${name} from before the run is refused, and the call and the path are named`, async () => {
      const t = await parse([open('src/b.txt'), line, open('tmp/t1')]);
      assert.deepEqual({ why: t.refused?.why, path: t.refused?.path, call: t.refused?.call }, want);
      assert.deepEqual([...t.reads], ['src/b.txt'], 'the calls before it are read, and none after');
    });
  }

  test('a call that fails changes nothing, and neither does a rename of a name onto itself', async () => {
    const t = await parse([
      `100 unlinkat(AT_FDCWD<${ROOT}>, "src", 0) = -1 EISDIR (Is a directory)`,
      `100 rename("src/a.txt", "nowhere/a") = -1 ENOENT (No such file or directory)`,
      `100 openat(AT_FDCWD<${ROOT}>, "src", O_WRONLY|O_CREAT|O_TRUNC, 0666) = -1 EISDIR (Is a directory)`,
      mv('src/a.txt', 'src/a.txt'),
      mv('src/a.txt', 'src/a.txt', 'RENAME_EXCHANGE'),
    ]);
    assert.equal(t.refused, null);
  });

  test('a task may make, rename and remove names of its own anywhere, and write under .git and .stamps', async () => {
    const t = await parse([
      `100 mkdir("src/gen", 0777) = 0`,
      open('src/gen/x.tmp', 'O_WRONLY|O_CREAT|O_EXCL, 0666'),
      mv('src/gen/x.tmp', 'src/gen/x'),
      `100 linkat(AT_FDCWD<${ROOT}>, "src/gen/x", AT_FDCWD<${ROOT}>, "src/gen/y", 0) = 0`,
      open('src/gen/x', 'O_WRONLY|O_TRUNC'),
      `100 unlink("src/gen/y") = 0`,
      mv('src/gen', 'src/gen2'),
      open('.git/index.lock', 'O_RDWR|O_CREAT|O_EXCL, 0666'),
      mv('.git/index.lock', '.git/index'),
      open('.stamps/t.json', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'),
    ]);
    assert.equal(t.refused, null);
  });

  test('inside what a scratch glob matches a task may remove, rename and write what was there before', async () => {
    const t = await parse(
      [
        open('tmp/t1', 'O_WRONLY|O_TRUNC'),
        mv('tmp/t1', 'tmp/t3'),
        `100 unlinkat(AT_FDCWD<${ROOT}/tmp/sub>, "t2", 0) = 0`,
        `100 unlinkat(AT_FDCWD<${ROOT}>, "tmp/sub", AT_REMOVEDIR) = 0`,
        `100 unlinkat(AT_FDCWD<${ROOT}/tmp>, "t3", 0) = 0`,
        `100 rmdir("tmp") = 0`,
        `100 mkdir("tmp", 0777) = 0`,
      ],
      { scratch: ['tmp/**'] },
    );
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], []);
  });

  test('a rename or a hard link from inside scratch to outside it is refused', async () => {
    const out = {
      'a rename out of scratch': mv('tmp/t1', 'n1'),
      'a swap with a name outside scratch': mv('n1', 'tmp/t1', 'RENAME_EXCHANGE'),
      'a hard link out of scratch': `100 link("tmp/t1", "n1") = 0`,
    };
    for (const [name, line] of Object.entries(out)) {
      const t = await parse([line], { scratch: ['tmp/**'] });
      assert.equal(t.refused?.why, 'moved out', name);
      assert.equal(t.refused.path, 'tmp/t1', name);
    }
    const within = await parse([mv('tmp/t1', 'tmp/t2')], { scratch: ['tmp/**'] });
    assert.equal(within.refused, null, 'a rename that stays in scratch is no way out');
  });

  test('a read under a scratch glob that held files before the run is a read of every file the glob held', async () => {
    const options = { scratch: ['tmp/**', 'cache/**', '!tmp/sub/keep'] };
    const before = tree('src/a.txt', 'tmp/t1', 'tmp/sub/t2', 'tmp/sub/keep', ['tmp/l', '../src']);
    const parseWith = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, before, options);

    const made = await parseWith(open('tmp/new', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open('tmp/new'));
    assert.deepEqual([...made.reads].sort(), ['tmp/l', 'tmp/sub/t2', 'tmp/t1'], 'even a read of a file the task made there');

    const empty = await parseWith(open('cache/new', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open('cache/new'));
    assert.deepEqual([...empty.reads], [], 'a glob that held nothing before the run reads nothing');

    const written = await parseWith(open('tmp/t1', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'));
    assert.deepEqual([...written.reads], [], 'a write alone reads nothing');

    const through = await parseWith(`100 openat(AT_FDCWD<${ROOT}>, "tmp/l/a.txt", O_RDONLY) = 3<${ROOT}/src/a.txt>`);
    assert.deepEqual([...through.reads].sort(), ['src/a.txt', 'tmp/l', 'tmp/sub/t2', 'tmp/t1'], 'a read that passes through scratch reads the glob and the file it reaches');
    assert.equal(through.refused, null);
  });

  test('a path probed under scratch is no probe', async () => {
    const t = await parse([`100 newfstatat(AT_FDCWD<${ROOT}>, "tmp/cfg", 0x7ffc1, 0) = -1 ENOENT (No such file or directory)`], { scratch: ['tmp/**'] });
    assert.deepEqual([...t.probes], []);
  });
});

describe('stamp.mjs: the trace parser knows the folder each process is in', () => {
  const ROOT = '/repo';
  const BEFORE = tree('bin/tool', 'src/a.txt', 'sub/d/f.txt', 'input.txt');
  const parse = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE);
  const exec = (pid, path) => `${pid} execve("${path}", ["${path}"], 0x7ffd1 /* 9 vars */) = 0`;

  // vfork holds the parent until the child execs, so strace prints the child's calls first.
  test('a child that changes folder and execs before its fork returns keeps its folder', async () => {
    const t = await parse(
      '100 vfork( <unfinished ...>',
      '101 chdir("bin") = 0',
      '101 execve("./tool", ["./tool"], 0x7ffd1 /* 9 vars */ <unfinished ...>',
      '100 <... vfork resumed>) = 101',
      '101 <... execve resumed>) = 0',
    );
    assert.deepEqual([...t.reads], ['bin/tool']);
    assert.equal(t.refused, null);
  });

  test('a child seen before its fork returns starts in the folder its parent was in', async () => {
    const t = await parse(
      '100 chdir("src") = 0',
      '100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD <unfinished ...>',
      '101 chdir("../bin") = 0',
      exec(101, './tool'),
      '100 <... clone resumed>, child_tidptr=0x7f1) = 101',
    );
    assert.deepEqual([...t.reads], ['bin/tool']);
    assert.equal(t.refused, null);
  });

  test('threads share one folder, so a chdir in one moves the others', async () => {
    const thread = '100 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD, child_tid=0x7f1, exit_signal=0, stack=0x7f2, stack_size=0x7fff00}, 88) = 101';
    const moved = await parse(thread, '101 chdir("sub") = 0', '100 rename("d", "d2") = 0');
    assert.deepEqual({ why: moved.refused?.why, path: moved.refused?.path }, { why: 'renamed', path: 'sub/d' });

    const own = await parse(
      '100 mkdir("work", 0777) = 0',
      thread,
      '100 chdir("work") = 0',
      `100 openat(AT_FDCWD<${ROOT}/work>, "input.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/work/input.txt>`,
      '101 unlink("input.txt") = 0',
    );
    assert.equal(own.refused, null, 'the file removed is the one in the folder the thread is in');
  });

  test('a process that forks without CLONE_FS keeps its folder when the child changes its own', async () => {
    const t = await parse('100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, child_tidptr=0x7f1) = 101', '101 chdir("sub") = 0', '100 unlink("d") = -1 ENOENT (No such file or directory)', exec(100, 'bin/tool'));
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('fchdir moves a process to the folder strace prints for the descriptor', async () => {
    const t = await parse(`100 fchdir(3<${ROOT}/sub>) = 0`, '100 rename("d", "d2") = 0');
    assert.deepEqual({ why: t.refused?.why, path: t.refused?.path }, { why: 'renamed', path: 'sub/d' });
  });

  test('an exec of, or a chdir to, a repo path that was not there before and that the task did not make is refused', async () => {
    const ran = await parse(exec(100, './tool'));
    assert.deepEqual({ why: ran.refused?.why, path: ran.refused?.path, call: ran.refused?.call }, { why: 'unfollowed', path: 'tool', call: 'execve' });
    const went = await parse('100 chdir("nowhere") = 0');
    assert.deepEqual({ why: went.refused?.why, path: went.refused?.path }, { why: 'unfollowed', path: 'nowhere' });

    const made = await parse(
      '100 mkdir("out", 0777) = 0',
      `100 openat(AT_FDCWD<${ROOT}>, "out/gen", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3<${ROOT}/out/gen>`,
      '100 rename("out", "out2") = 0',
      '100 chdir("out2") = 0',
      exec(100, './gen'),
      `100 mknodat(AT_FDCWD<${ROOT}/out2>, "pipe", S_IFIFO|0644) = 0`,
      exec(100, '/usr/bin/true'),
    );
    assert.equal(made.refused, null, 'a file the task made, under a folder it made and renamed, is its own');
  });
});

describe('stamp.mjs: the trace parser follows links under scratch', () => {
  const ROOT = '/repo';
  const BEFORE = tree('bin/tool', 'src/a.txt', 'sub/d/f.txt', ['lnk', 'src'], 'dist/old', ['dist/to-src', '../src']);
  const options = { scratch: ['dist/**'] };
  const parse = async (...lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const exec = (path) => `100 execve("${path}", ["${path}"], 0x7ffd1 /* 9 vars */) = 0`;
  const open = (path, at) => `100 openat(AT_FDCWD<${ROOT}>, "${path}", O_RDONLY) = 3<${ROOT}/${at}>`;

  test('a path that goes into scratch and back out by ".." reads what it reaches', async () => {
    const ran = await parse(exec('./dist/../bin/tool'));
    assert.deepEqual([...ran.reads], ['bin/tool']);
    const read = await parse(open('dist/../lnk/a.txt', 'src/a.txt'));
    assert.deepEqual([...read.reads].sort(), ['lnk', 'src/a.txt']);
    assert.equal(read.refused, null);
  });

  test('a rename given by a path through scratch is a rename of what the path reaches', async () => {
    const t = await parse('100 rename("dist/../sub/d", "dist/../sub/d2") = 0');
    assert.deepEqual({ why: t.refused?.why, path: t.refused?.path }, { why: 'renamed', path: 'sub/d' });
  });

  test('a link the task makes under scratch is followed', async () => {
    const t = await parse(`100 symlinkat("../bin/tool", AT_FDCWD<${ROOT}>, "dist/tool") = 0`, exec('./dist/tool'));
    assert.deepEqual([...t.reads].sort(), ['bin/tool', 'dist/old', 'dist/to-src']);
    assert.equal(t.refused, null);
  });

  test('a link under scratch from before the run is followed, and still after the task renames it', async () => {
    const first = await parse(open('dist/to-src/a.txt', 'src/a.txt'));
    assert.deepEqual([...first.reads].sort(), ['dist/old', 'dist/to-src', 'src/a.txt'], 'crossing a link under scratch reads the glob, since the link may be from before the run');
    assert.equal(first.refused, null);

    const moved = await parse('100 rename("dist/to-src", "dist/s2") = 0', open('dist/s2/a.txt', 'src/a.txt'), open('dist/to-src/a.txt', 'src/a.txt'));
    assert.deepEqual([...moved.reads].sort(), ['dist/old', 'dist/to-src', 'src/a.txt']);
    assert.equal(moved.refused?.why, 'unfollowed', 'the old name leads nowhere now, so a read by it is not one the trace shows');
  });

  test('a link the task removes under scratch is not followed after', async () => {
    const t = await parse('100 unlink("dist/to-src") = 0', '100 mkdir("dist/to-src", 0777) = 0', `100 openat(AT_FDCWD<${ROOT}>, "dist/to-src/n", O_WRONLY|O_CREAT, 0666) = 3<${ROOT}/dist/to-src/n>`);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], []);
  });
});

describe('stamp.mjs: the trace parser, on calls and names it once read wrongly', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', ['lnk', 'src/a.txt'], 'tmp/t1');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);

  test('an open of a link itself, with O_NOFOLLOW, is a read of the link', async () => {
    const t = await parse([`100 openat(AT_FDCWD<${ROOT}>, "lnk", O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_PATH) = 3<${ROOT}/lnk>`]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['lnk']);
  });

  test('a link made under a folder the task made outside the repo and moved in is followed', async () => {
    const t = await parse([
      '100 mkdir("/elsewhere/pkg", 0777) = 0',
      `100 rename("/elsewhere/pkg", "${ROOT}/n_pkg") = 0`,
      `100 symlinkat("../src/a.txt", AT_FDCWD<${ROOT}>, "n_pkg/l") = 0`,
      `100 openat(AT_FDCWD<${ROOT}>, "n_pkg/l", O_RDONLY) = 3<${ROOT}/src/a.txt>`,
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test('a folder or a file the task made outside the repo is no link once it moves in', async () => {
    const moved = `100 rename("/elsewhere/pkg", "${ROOT}/n_pkg") = 0`;
    const dots = `100 openat(AT_FDCWD<${ROOT}>, "n_pkg/sub/../x.h", O_RDONLY) = 3<${ROOT}/n_pkg/x.h>`;
    const own = await parse(['100 mkdir("/elsewhere/pkg", 0777) = 0', moved, dots, '100 chdir("n_pkg") = 0']);
    assert.equal(own.refused, null);
    const file = await parse([
      '100 openat(AT_FDCWD</elsewhere>, "tool.tmp", O_WRONLY|O_CREAT|O_EXCL, 0700) = 3</elsewhere/tool.tmp>',
      `100 rename("/elsewhere/tool.tmp", "${ROOT}/tool") = 0`,
      `100 execve("${ROOT}/tool", ["./tool"], 0x7ffd1 /* 9 vars */) = 0`,
    ]);
    assert.equal(file.refused, null);

    // One the trace did not show being made may be a link, and no call says where it leads.
    const unknown = await parse([moved, dots]);
    assert.equal(unknown.refused?.why, 'unfollowed');
    const blind = await parse([moved, '100 execve("n_pkg/tool", ["tool"], 0x7ffd1 /* 9 vars */) = 0']);
    assert.equal(blind.refused?.why, 'unfollowed');
  });

  test('a rename or a hard link out of .git or .stamps is allowed, since nothing read there counts', async () => {
    const t = await parse([
      `100 link(".git/objects/aa/bb", "/elsewhere/clone/.git/objects/aa/bb") = 0`,
      `100 rename(".git/x", "n1") = 0`,
      `100 rename(".stamps/t.json", "n2") = 0`,
    ]);
    assert.equal(t.refused, null);
  });

  test('a scratch glob takes a folder only when it takes everything under it', async () => {
    const { scratchOf } = await lib();
    assert.equal(scratchOf(['tmp/**']).has('tmp'), true);
    assert.equal(scratchOf(['tmp/*']).has('tmp'), false);
    assert.equal(scratchOf(['tmp/*']).has('tmp/t1'), true);
    assert.equal(scratchOf(['**/__pycache__/**']).has('pkg/__pycache__'), true);
    assert.equal(scratchOf(['dist/**/*.js']).has('dist'), false);
  });

  test('a folder that held something the scratch globs leave out is not scratch', async () => {
    const { scratchOf, parseTrace } = await lib();
    const kept = tree('dist/keep/f.txt', 'dist/o.js');
    const not = scratchOf(['dist/**', '!dist/keep/**'], kept);
    assert.deepEqual(['dist', 'dist/keep', 'dist/keep/f.txt', 'dist/o.js', 'dist/new'].map((f) => not.has(f)), [false, false, false, true, true]);
    const shallow = scratchOf(['build/*/*', 'tmp/**'], tree('build/top.txt', 'build/a/b'));
    assert.deepEqual(['build', 'build/a', 'build/a/b'].map((f) => shallow.has(f)), [false, false, true]);

    const t = parseTrace(`100 rename("dist/keep", "dist/k2") = 0`, ROOT, kept, { scratch: ['dist/**', '!dist/keep/**'] });
    assert.deepEqual(t.refused, { why: 'renamed', path: 'dist/keep', call: 'rename' });
  });

  test('a read of a repo name that was not there before the run, and that no call made, is not followed', async () => {
    const open = (p, flags = 'O_RDONLY') => `100 openat(AT_FDCWD<${ROOT}>, "${p}", ${flags}) = 3<${ROOT}/${p}>`;
    // A rename by a path the walk cannot place in the repo is not seen.
    const unseen = '100 rename("/elsewhere/alias/src", "/elsewhere/alias/s2") = 0';
    const file = await parse([unseen, open('s2/a.txt')]);
    assert.deepEqual(file.refused, { why: 'unfollowed', path: 's2/a.txt', call: 'openat' });
    const folder = await parse([unseen, open('s2', 'O_RDONLY|O_DIRECTORY')]);
    assert.equal(folder.refused?.why, 'unfollowed');
    const link = await parse([unseen, `100 readlink("s2/l", "x", 4096) = 1`]);
    assert.equal(link.refused?.why, 'unfollowed');

    // What the task made is its own, under a folder it made too, and with an open that may make it.
    const own = await parse(['100 mkdir("n", 0777) = 0', open('n/x', 'O_WRONLY|O_CREAT|O_TRUNC, 0666'), open('n/x'), open('n', 'O_RDONLY|O_DIRECTORY'), open('db', 'O_RDWR|O_CREAT, 0644')]);
    assert.equal(own.refused, null);
    assert.deepEqual([...own.reads], []);
  });

  test('a descriptor strace marks as deleted is read as the path it prints', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, "n.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/n.txt>`,
      `100 openat(AT_FDCWD<${ROOT}>, "n.txt", O_RDONLY) = 4<${ROOT}/n.txt>(deleted)`,
      `100 openat(5<${ROOT}/src>(deleted), "a.txt", O_RDONLY) = 6<${ROOT}/src/a.txt>(deleted)`,
      `100 fchdir(5<${ROOT}/src>(deleted)) = 0`,
      '100 execve("./a.txt", ["a"], 0x7ffd1 /* 9 vars */) = 0',
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['src/a.txt']);
  });

  test("a path through a process's folder under /proc starts from the folder the process is in", async () => {
    const moved = await parse([`100 rename("/proc/self/cwd/src", "/proc/self/cwd/s2") = 0`]);
    assert.deepEqual(moved.refused, { why: 'renamed', path: 'src', call: 'rename' });
    const ran = await parse([
      '100 chdir("src") = 0',
      '100 execve("/proc/self/cwd/a.txt", ["a"], 0x7ffd1 /* 9 vars */) = 0',
      '200 execve("/proc/100/cwd/../lnk", ["a"], 0x7ffd1 /* 9 vars */) = 0',
      '200 execve("/proc/thread-self/root/repo/tmp/t1", ["a"], 0x7ffd1 /* 9 vars */) = 0',
    ], { scratch: ['tmp/**'] });
    assert.equal(ran.refused, null);
    assert.deepEqual([...ran.reads].sort(), ['lnk', 'src/a.txt', 'tmp/t1']);
  });

  test('a link under .git from before the run is followed, and is no read itself', async () => {
    const before = tree('src/a.txt', 'src/deep/d.txt', ['.git/lnk', '../src']);
    const { parseTrace } = await lib();
    const ran = parseTrace('100 execve(".git/lnk/a.txt", ["a"], 0x7ffd1 /* 9 vars */) = 0', ROOT, before);
    assert.equal(ran.refused, null);
    assert.deepEqual([...ran.reads], ['src/a.txt']);
    const moved = parseTrace('100 rename(".git/lnk/deep", "x") = 0', ROOT, before);
    assert.deepEqual(moved.refused, { why: 'renamed', path: 'src/deep', call: 'rename' });
  });

  test('a folder from outside the repo is not known for what the task made in it', async () => {
    const tool = `100 execve("${ROOT}/work/tool", ["tool"], 0x7ffd1 /* 9 vars */) = 0`;
    const wrote = await parse([
      '100 openat(AT_FDCWD</elsewhere>, "work/out.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3</elsewhere/work/out.txt>',
      `100 rename("/elsewhere/work", "${ROOT}/work") = 0`,
      tool,
    ]);
    assert.equal(wrote.refused?.why, 'unfollowed');
    // A name from outside, moved into a folder the task made, is as unknown there.
    const filled = await parse([
      '100 mkdir("/elsewhere/work", 0777) = 0',
      '100 rename("/elsewhere/old/tool", "/elsewhere/work/tool") = 0',
      `100 rename("/elsewhere/work", "${ROOT}/work") = 0`,
      tool,
    ]);
    assert.equal(filled.refused?.why, 'unfollowed');
  });
});

describe('stamp.mjs: the trace parser, on what a third review found', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', 'bin/tool', ['lnk', 'src/a.txt'], 'tmp/t1', '.cache/model.bin', 'out/old');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const exec = (p, pid = 100) => `${pid} execve("${p}", ["x"], 0x7ffd1 /* 9 vars */) = 0`;
  // What the file system holds after the run, for the names the trace cannot place.
  const look = (now) => (abs) => (abs in now ? now[abs] : null);

  test('a file hard linked into the repo from outside it is a file, and can be run', async () => {
    const t = await parse(['100 mkdir("nm", 0777) = 0', `100 link("/store/true", "${ROOT}/nm/tool") = 0`, exec(`${ROOT}/nm/tool`)]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], []);
    assert.deepEqual(t.aliases, ['nm/tool']);
  });

  test('a file the task made outside the repo by a path with a link in it is known once it moves in', async () => {
    const made = await parse([
      '100 openat(AT_FDCWD</x>, "/tmplink/t1", O_RDWR|O_CREAT|O_EXCL, 0600) = 3</tmpreal/t1>',
      `100 rename("/tmplink/t1", "${ROOT}/tool") = 0`,
      exec(`${ROOT}/tool`),
    ]);
    assert.equal(made.refused, null);
    const inFolder = await parse([
      '100 mkdir("/tmplink/w", 0700) = 0',
      '100 openat(AT_FDCWD</x>, "/tmplink/w/a.out", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3</tmpreal/w/a.out>',
      `100 rename("/tmplink/w/a.out", "${ROOT}/tool") = 0`,
      exec(`${ROOT}/tool`),
    ]);
    assert.equal(inFolder.refused, null);
    const back = await parse(['100 mkdir("d", 0777) = 0', '100 mkdir("d/s", 0777) = 0', '100 rename("d", "/stage/g") = 0', `100 rename("/stage/g/s", "${ROOT}/s2") = 0`, `100 chdir("${ROOT}/s2") = 0`]);
    assert.equal(back.refused, null);
  });

  test('a repo folder with a link in it, moved out of the repo and back, is still known', async () => {
    const t = await parse([
      '100 mkdir("n", 0777) = 0',
      `100 symlink("../bin/tool", "${ROOT}/n/l") = 0`,
      '100 rename("n", "/elsewhere/n") = 0',
      `100 rename("/elsewhere/n", "${ROOT}/m") = 0`,
      exec(`${ROOT}/m/l`),
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a name is made from the time its call starts, whatever finishes first in the trace', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, "n1", O_WRONLY|O_CREAT|O_EXCL, 0644 <unfinished ...>`,
      `200 openat(AT_FDCWD<${ROOT}>, "n1", O_RDONLY) = 3<${ROOT}/n1>`,
      `100 <... openat resumed>) = 3<${ROOT}/n1>`,
      '100 mkdir("d1", 0777 <unfinished ...>',
      `200 chdir("${ROOT}/d1") = 0`,
      '100 <... mkdir resumed>) = 0',
      `100 symlink("../bin/tool", "${ROOT}/l1" <unfinished ...>`,
      `200 openat(AT_FDCWD<${ROOT}>, "l1", O_RDONLY) = 3<${ROOT}/bin/tool>`,
      '100 <... symlink resumed>) = 0',
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a read of a file moved from one scratch glob to another is a read of what both held', async () => {
    const scratch = ['out/**', '.cache/**'];
    const open = `100 openat(AT_FDCWD<${ROOT}>, "out/model.bin", O_RDONLY) = 3<${ROOT}/out/model.bin>`;
    const moved = await parse(['100 rename(".cache/model.bin", "out/model.bin") = 0', open], { scratch });
    assert.deepEqual([...moved.reads].sort(), ['.cache/model.bin', 'out/old']);
    const linked = await parse(['100 link(".cache/model.bin", "out/model.bin") = 0', open], { scratch });
    assert.deepEqual([...linked.reads].sort(), ['.cache/model.bin', 'out/old']);
    const result = await parse(['100 rename(".cache/model.bin", "out.json") = 0', `100 openat(AT_FDCWD<${ROOT}>, "out.json", O_RDONLY) = 3<${ROOT}/out.json>`], { scratch: ['.cache/**'], result: 'out.json' });
    assert.deepEqual([...result.reads], ['.cache/model.bin']);
  });

  test('nothing leaves scratch for .git, where it could come out again unseen', async () => {
    const t = await parse(['100 rename("tmp/t1", ".git/x") = 0', '100 rename(".git/x", "y") = 0'], { scratch: ['tmp/**'] });
    assert.deepEqual(t.refused, { why: 'moved out', path: 'tmp/t1', call: 'rename' });
  });

  test('a scratch glob takes only what it matches, whatever a folder is called', async () => {
    const { scratchOf } = await lib();
    const before = tree('b.txt', 'vendor/x/f', 'third_party/x/f', 'third_party/y', 'tmp/a/b');
    assert.equal(scratchOf(['**/x/**'], before).has('b.txt'), false);
    assert.equal(scratchOf(['**/x/**'], before).has('vendor/x'), true);
    assert.equal(scratchOf(['third_party/x/**'], before).has('third_party'), false);
    assert.equal(scratchOf(['*/*/**'], before).has('b.txt'), false);
    assert.equal(scratchOf(['tmp/*/*'], tree('tmp/a/b')).has('tmp'), false);
    const { buildTask } = await lib();
    assert.equal(scratchOf(buildTask('t', { run: 'x', inputs: ['a'], scratch: ['./out/**'] }).scratch).has('out/a'), true);
    // The result file is scratch whatever a "!" pattern says.
    assert.equal(scratchOf(['reports/**', '!reports/*.json'], before, ['reports/result.json']).has('reports/result.json'), true);
  });

  test('under scratch a name the trace does not account for is no refusal', async () => {
    const t = await parse([exec(`${ROOT}/out/d/t`), `100 chdir("${ROOT}/out/d") = 0`], { scratch: ['out/**'] });
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['out/old']);
  });

  test('a program looked for and not found is a probe', async () => {
    const t = await parse([`100 execve("${ROOT}/bin/true", ["true"], 0x7ffd1 /* 9 vars */) = -1 ENOENT (No such file or directory)`]);
    assert.deepEqual([...t.probes], ['bin/true']);
  });

  test('a link outside the repo is read as the file system shows it after the run', async () => {
    const now = look({ '/elsewhere': { kind: 'd' }, '/elsewhere/l': { kind: 'l', link: `${ROOT}/bin` }, '/elsewhere/alias': { kind: 'l', link: ROOT } });
    const ran = await parse(['100 chdir("/elsewhere/l") = 0', exec('./tool')], { look: now });
    assert.equal(ran.refused, null);
    assert.deepEqual([...ran.reads], ['bin/tool']);
    const direct = await parse([exec('/elsewhere/l/tool')], { look: now });
    assert.deepEqual([...direct.reads], ['bin/tool']);
    const moved = await parse(['100 rename("/elsewhere/alias/src", "/elsewhere/alias/s2") = 0'], { look: now });
    assert.deepEqual(moved.refused, { why: 'renamed', path: 'src', call: 'rename' });

    // A name the task removes after using it cannot be looked at: what it was is not known.
    const gone = await parse([exec('/elsewhere/l/tool'), '100 unlink("/elsewhere/l") = 0'], { look: now });
    assert.deepEqual(gone.refused, { why: 'unfollowed', path: '/elsewhere/l', call: 'unlink' });
    // One the task made itself is known from the trace, and may go.
    const own = await parse(['100 symlink("/repo/bin", "/elsewhere/mine") = 0', exec('/elsewhere/mine/tool'), '100 unlink("/elsewhere/mine") = 0'], { look: now });
    assert.equal(own.refused, null);
    assert.deepEqual([...own.reads], ['bin/tool']);
  });

  test('a name renamed into the repo from outside is looked at where it stands after the run', async () => {
    const moved = `100 rename("/elsewhere/pkg", "${ROOT}/pkg") = 0`;
    const folder = look({ [`${ROOT}/pkg`]: { kind: 'd' }, [`${ROOT}/pkg/l`]: { kind: 'l', link: '../bin/tool' }, [`${ROOT}/pkg/t`]: { kind: 'f' } });
    const ran = await parse([moved, exec(`${ROOT}/pkg/l`), exec(`${ROOT}/pkg/t`)], { look: folder });
    assert.equal(ran.refused, null);
    assert.deepEqual([...ran.reads], ['bin/tool']);
    const link = look({ [`${ROOT}/pkg`]: { kind: 'l', link: 'bin' } });
    const through = await parse([moved, exec(`${ROOT}/pkg/tool`)], { look: link });
    assert.deepEqual([...through.reads], ['bin/tool']);
    // Moved again after use, it is no longer where the look found it.
    const again = await parse([moved, exec(`${ROOT}/pkg/t`), `100 rename("${ROOT}/pkg", "${ROOT}/pkg2") = 0`], { look: folder });
    assert.equal(again.refused?.why, 'unfollowed');
  });

  test('a process in a folder the task renames is in the folder under its new name', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', '100 mkdir("d/x", 0777) = 0', `100 chdir("${ROOT}/d/x") = 0`, '100 rename("../../d/x", "../../x") = 0', exec('../bin/tool')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
    const child = await parse(['100 mkdir("d", 0777) = 0', `100 chdir("${ROOT}/d") = 0`, '100 clone(child_stack=NULL, flags=SIGCHLD) = 200', `200 rename("${ROOT}/d", "${ROOT}/src/e") = 0`, exec('../a.txt')]);
    assert.deepEqual([...child.reads], ['src/a.txt']);
  });

  test('an exec from a thread that is not the first is read', async () => {
    const t = await parse([
      '100 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_THREAD, exit_signal=0, stack=0x7f, stack_size=0x7f}, 88) = 101',
      '101 execve("./bin/tool", ["tool"], 0x24804c50 /* 201 vars */ <pid changed to 100 ...>',
      '100 +++ superseded by execve in pid 101 +++',
      '100 <... execve resumed>)             = 0',
    ]);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test("a rename of the repo's own folder gets no stamp", async () => {
    const t = await parse(['100 rename("../repo", "../repo2") = 0']);
    assert.deepEqual(t.refused, { why: 'renamed', path: '.', call: 'rename' });
  });

  test('a program named on the first line of a script the task runs is run too', async () => {
    // What the kernel runs each file with: the program its "#!" line names, or its loader.
    const runs = (abs) => ({ [`${ROOT}/x.sh`]: `${ROOT}/lnk`, [`${ROOT}/y.sh`]: 'bin/tool', [`${ROOT}/z.sh`]: './y.sh' })[abs] ?? null;
    const made = `100 openat(AT_FDCWD<${ROOT}>, "x.sh", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3<${ROOT}/x.sh>`;
    const t = await parse([made, exec('./x.sh')], { runs });
    assert.deepEqual([...t.reads].sort(), ['lnk', 'src/a.txt']);
    const rel = await parse([made.replaceAll('x.sh', 'y.sh'), exec('./y.sh')], { runs });
    assert.deepEqual([...rel.reads], ['bin/tool']);
    const twice = await parse([made.replaceAll('x.sh', 'y.sh'), made.replaceAll('x.sh', 'z.sh'), exec('./z.sh')], { runs });
    assert.deepEqual([...twice.reads], ['bin/tool']);
  });
});

describe('stamp.mjs: the trace parser, on what a fourth review found', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', 'bin/tool', ['lnk', 'src/a.txt'], ['dir', 'bin'], 'tmp/t1', 'tmp/sub/t2');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const exec = (p, pid = 100) => `${pid} execve("${p}", ["x"], 0x7ffd1 /* 9 vars */) = 0`;
  const open = (p, at = p, pid = 100) => `${pid} openat(AT_FDCWD<${ROOT}>, "${p}", O_RDONLY) = 3<${at.startsWith('/') ? at : `${ROOT}/${at}`}>`;
  const fork = (child, pid = 100) => `${pid} clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD, child_tidptr=0x7f) = ${child}`;
  const ENOENT = '-1 ENOENT (No such file or directory)';
  // What the file system holds after the run, for the names the trace cannot place.
  const look = (now) => (abs) => (abs in now ? now[abs] : null);
  const unfollowed = (t, call) => {
    assert.equal(t.refused?.why, 'unfollowed', JSON.stringify(t.refused));
    if (call) assert.equal(t.refused.call, call);
  };

  test('an exec from a thread that is not the first is read where another line comes before its end', async () => {
    const t = await parse([
      '100 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_THREAD, exit_signal=0, stack=0x7f, stack_size=0x7f}, 88) = 101',
      fork(200),
      '101 execve("./bin/tool", ["tool"], 0x24804c50 /* 201 vars */ <unfinished ...>',
      `200 newfstatat(AT_FDCWD<${ROOT}>, "x", 0x7ffd, 0) = ${ENOENT}`,
      '100 +++ superseded by execve in pid 101 +++',
      '100 <... execve resumed>)             = 0',
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a thread that is in a folder of its own runs a program from there', async () => {
    const t = await parse([
      '100 clone3({flags=CLONE_VM|CLONE_FILES|CLONE_THREAD, exit_signal=0, stack=0x7f, stack_size=0x7f}, 88) = 101',
      `101 chdir("${ROOT}/bin") = 0`,
      '101 execve("./tool", ["tool"], 0x24804c50 /* 201 vars */ <pid changed to 100 ...>',
      '100 +++ superseded by execve in pid 101 +++',
      '100 <... execve resumed>)             = 0',
      '100 execve("./tool", ["tool"], 0x24804c50 /* 201 vars */) = 0',
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a call that overlaps a rename of a link on its path gets no stamp, whichever the trace prints first', async () => {
    const made = [`100 symlink("bin", "${ROOT}/cur") = 0`, fork(200)];
    const execFirst = await parse([...made, '200 execve("cur/tool", ["x"], 0x7ffd1 /* 9 vars */ <unfinished ...>', '100 rename("cur", "old") = 0', '200 <... execve resumed>) = 0']);
    unfollowed(execFirst, 'execve');
    const renameFirst = await parse([...made, '100 rename("cur", "old" <unfinished ...>', exec('cur/tool', 200), '100 <... rename resumed>) = 0']);
    unfollowed(renameFirst, 'execve');
    const removal = await parse([...made, '100 unlink("cur" <unfinished ...>', exec('cur/tool', 200), '100 <... unlink resumed>) = 0']);
    unfollowed(removal, 'execve');
    // With nothing between the two lines, the call is read as one.
    const alone = await parse([...made, '200 execve("cur/tool", ["x"], 0x7ffd1 /* 9 vars */ <unfinished ...>', '200 <... execve resumed>) = 0', '100 rename("cur", "old") = 0']);
    assert.equal(alone.refused, null);
    assert.deepEqual([...alone.reads], ['bin/tool']);
  });

  test('a rename of a plain file that another process opens meanwhile is no refusal', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, "o.tmp", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/o.tmp>`,
      fork(200),
      '100 rename("o.tmp", "o" <unfinished ...>',
      open('o', 'o', 200),
      `200 newfstatat(AT_FDCWD<${ROOT}>, "o.tmp", 0x7ffd, 0) = ${ENOENT}`,
      '100 <... rename resumed>) = 0',
      '100 unlink("/t/lock" <unfinished ...>',
      '200 openat(AT_FDCWD</t>, "/t/lock", O_WRONLY|O_CREAT|O_EXCL, 0600) = 3</t/lock>',
      '100 <... unlink resumed>) = 0',
      '200 unlink("/t/lock") = 0',
    ], { look: look({ '/t': { kind: 'd' } }) });
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], []);
  });

  test('a process that enters a folder while the folder is renamed gets no stamp', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', fork(200), '100 rename("d", "e" <unfinished ...>', `200 chdir("${ROOT}/d") = 0`, '100 <... rename resumed>) = 0']);
    unfollowed(t, 'rename');
  });

  test('a child made in a pid namespace is in the folder its parent was in', async () => {
    const t = await parse([
      `100 chdir("${ROOT}/bin") = 0`,
      "100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, child_tidptr=0x7f5c439f2a10) = 2 /* 300 in strace's PID NS */",
      exec('./tool', 300),
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a process no fork announced is in no known folder until a call says where it is', async () => {
    unfollowed(await parse([`100 chdir("${ROOT}/bin") = 0`, exec('./tool', 300)]), 'execve');
    unfollowed(await parse([`100 chdir("${ROOT}/bin") = 0`, '300 unlink("tool") = 0']), 'unlink');
    const placed = await parse([`100 chdir("${ROOT}/bin") = 0`, `300 newfstatat(AT_FDCWD<${ROOT}/bin>, "tool", {st_mode=S_IFREG|0755}, 0) = 0`, exec('./tool', 300)]);
    assert.equal(placed.refused, null);
    assert.deepEqual([...placed.reads], ['bin/tool']);
    const byPath = await parse([`300 chdir("${ROOT}/bin") = 0`, exec('./tool', 300)]);
    assert.deepEqual([...byPath.reads], ['bin/tool']);
  });

  test('a task that mounts, or changes its root and then uses a path, gets no stamp', async () => {
    const mounted = await parse([`100 mount("none", "${ROOT}/src", "tmpfs", 0, NULL) = 0`, open('src/a.txt')]);
    assert.deepEqual(mounted.refused, { why: 'remounted', path: '.', call: 'mount' });
    assert.equal((await parse(['100 mount("none", "/mnt", "tmpfs", 0, NULL) = -1 EPERM (Operation not permitted)', open('src/a.txt')])).refused, null);
    assert.deepEqual((await parse(['100 setns(3</proc/9/ns/mnt>, CLONE_NEWNS) = 0'])).refused, { why: 'remounted', path: '.', call: 'setns' });
    assert.equal((await parse(['100 setns(3</proc/9/ns/net>, CLONE_NEWNET) = 0'])).refused, null);
    // A process shut in an empty root finds nothing. Only a call of its that passes cannot be read.
    const jail = ['100 clone(child_stack=0x7f, flags=CLONE_VM|CLONE_FS|SIGCHLD) = 200', '200 chroot("/proc/self/fdinfo") = 0', '200 chdir("/") = 0'];
    const shut = await parse([...jail, `100 openat(AT_FDCWD</>, "/etc/passwd", O_RDONLY) = ${ENOENT}`]);
    assert.equal(shut.refused, null);
    assert.deepEqual([...shut.probes], []);
    assert.deepEqual((await parse([...jail, exec('/bin/true')])).refused, { why: 'remounted', path: '.', call: 'chroot' });
    // A stat that passes there reads nothing. A readlink that passes read a link.
    assert.equal((await parse([...jail, '200 newfstatat(AT_FDCWD</>, "/", 0x7ffd, 0) = 0', '200 access("/", F_OK) = 0'])).refused, null);
    assert.deepEqual((await parse([...jail, '200 readlink("/l", 0x7ffd, 4096) = 3'])).refused, { why: 'remounted', path: '.', call: 'chroot' });
    // An open from a folder the process held open before is placed by the descriptor it returns.
    const held = await parse([...jail, '100 openat(11</proc>, "self/fd/", O_RDONLY|O_CLOEXEC|O_DIRECTORY) = 12</proc/100/fd>', `100 openat(9<${ROOT}>, "src/a.txt", O_RDONLY) = 12<${ROOT}/src/a.txt>`]);
    assert.equal(held.refused, null);
    assert.deepEqual([...held.reads], ['src/a.txt']);
    assert.deepEqual((await parse([...jail, '100 openat(AT_FDCWD</>, "x", O_RDONLY) = 3</x>'])).refused, { why: 'remounted', path: '.', call: 'chroot' });
    assert.deepEqual((await parse([...jail, `100 openat(9<${ROOT}>, "/x", O_RDONLY) = 3</x>`])).refused, { why: 'remounted', path: '.', call: 'chroot' });
  });

  test('a process that leaves a folder the task removed, by "..", is in the folder above', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', `100 chdir("${ROOT}/d") = 0`, `100 rmdir("${ROOT}/d") = 0`, '100 chdir("..") = 0', exec('bin/tool')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a link outside the repo that an open names last is looked at', async () => {
    const through = await parse([open('/o/ext', 'src/a.txt')], { look: look({ '/o': { kind: 'd' }, '/o/ext': { kind: 'l', link: `${ROOT}/lnk` } }) });
    assert.equal(through.refused, null);
    assert.deepEqual([...through.reads].sort(), ['lnk', 'src/a.txt']);
    // Gone after the run, the way from it into the repo is not known.
    unfollowed(await parse([open('/o/ext', 'src/a.txt')], { look: look({ '/o': { kind: 'd' } }) }), 'openat');
    // A link the task renamed in, opened by its own name. The reading rests on the link, so it has to stay.
    const moved = ['100 rename("/o/lf", "/repo/newl") = 0', open('newl', '/o/f')];
    const now = look({ [`${ROOT}/newl`]: { kind: 'l', link: '/o/f' } });
    assert.equal((await parse(moved, { look: now })).refused, null);
    unfollowed(await parse([...moved, '100 unlink("newl") = 0'], { look: now }), 'unlink');
    // A file that a link took the place of after the open.
    const later = await parse([open('/t/x', '/t/x')], { look: look({ '/t': { kind: 'd' }, '/t/x': { kind: 'l', link: `${ROOT}/src/a.txt` } }) });
    assert.equal(later.refused, null);
    assert.deepEqual([...later.reads], []);
  });

  test("a path through a process's open files is followed only where a descriptor says where it led", async () => {
    unfollowed(await parse([exec('/proc/self/fd/3/tool')]), 'execve');
    unfollowed(await parse([exec('/dev/fd/3')]), 'execve');
    unfollowed(await parse(['100 rename("/proc/self/fd/3/a.txt", "/proc/self/fd/3/b.txt") = 0']), 'rename');
    unfollowed(await parse([exec('/proc/77/cwd/tool')]), 'execve');
    // An open returns a descriptor, and the path strace prints for it says which file it is.
    const reopened = await parse([open('/proc/self/fd/3', 'src/a.txt'), open('/dev/stdin', 'src/a.txt'), open('/proc/self/fd/4/tool', 'bin/tool')]);
    assert.equal(reopened.refused, null);
    assert.deepEqual([...reopened.reads].sort(), ['bin/tool', 'src/a.txt']);
    // The program a process is running was read when it was run.
    const again = await parse([exec('/proc/self/exe'), '100 readlink("/proc/self/exe", "/usr/bin/x", 4096) = 10']);
    assert.equal(again.refused, null);
    assert.deepEqual([...again.reads], []);
  });

  test('a program run from a descriptor, with no path, is the file the descriptor names', async () => {
    const t = await parse([`100 execveat(3<${ROOT}/bin/tool>, "", ["x"], 0x14968b80 /* 201 vars */, AT_EMPTY_PATH) = 0`]);
    assert.deepEqual([...t.reads], ['bin/tool']);
    const runs = (abs) => (abs === `${ROOT}/x.sh` ? 'bin/tool' : null);
    const script = await parse([`100 openat(AT_FDCWD<${ROOT}>, "x.sh", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3<${ROOT}/x.sh>`, `100 execveat(3<${ROOT}/x.sh>, "", ["x"], 0x1 /* 2 vars */, AT_EMPTY_PATH) = 0`], { runs });
    assert.deepEqual([...script.reads], ['bin/tool']);
  });

  test('a file given a name from its descriptor is a name the task made', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, ".", O_RDWR|O_CLOEXEC|O_TMPFILE, 0600) = 4<${ROOT}/#714>(deleted)`,
      `100 linkat(4<${ROOT}/#714>(deleted), "", AT_FDCWD<${ROOT}>, "made.txt", AT_EMPTY_PATH) = 0`,
      open('made.txt'),
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.writes], ['made.txt']);
    const held = await parse([`100 linkat(4<${ROOT}/src/a.txt>, "", AT_FDCWD<${ROOT}>, "copy", AT_EMPTY_PATH) = 0`]);
    assert.deepEqual(held.refused, { why: 'hard linked', path: 'src/a.txt', call: 'linkat' });
  });

  test('all of a folder the task made outside the repo is known, however its names came to be', async () => {
    const t = await parse([
      '100 mkdir("/w", 0700) = 0',
      '100 mkdir("/w/bin", 0700) = 0',
      '100 openat(AT_FDCWD</x>, "/w/bin/prog", O_WRONLY|O_CREAT|O_TRUNC, 0777) = 3</w/bin/prog>',
      '100 openat(AT_FDCWD</x>, "/w/bin/f.tmp", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3</w/bin/f.tmp>',
      '100 rename("/w/bin/f.tmp", "/w/bin/f") = 0',
      exec('/w/bin/prog'),
      '100 unlink("/w/bin/prog") = 0',
      '100 rename("/w/bin", "/w/bin2") = 0',
    ], { look: look({}) });
    assert.equal(t.refused, null);
  });

  test('a name the task makes is known from then on, whatever looked for it before', async () => {
    const t = await parse([
      `100 newfstatat(AT_FDCWD<${ROOT}>, "/o/w/build/x.o", 0x7ffd, 0) = ${ENOENT}`,
      '100 mkdir("/o/w", 0777) = 0',
      '100 mkdir("/o/w/build", 0777) = 0',
      '100 rename("/o/w/build", "/o/w/final") = 0',
      '100 rename("/o/w", "/o/w2") = 0',
    ], { look: look({ '/o': { kind: 'd' } }) });
    assert.equal(t.refused, null);
  });

  test('a folder outside the repo that the task removes may be made again', async () => {
    const t = await parse([
      '100 chdir("/o/D") = 0',
      `100 chdir("${ROOT}") = 0`,
      '100 rmdir("/o/D") = 0',
      '100 mkdir("/o/T", 0777) = 0',
      '100 rename("/o/T", "/o/D") = 0',
    ], { look: look({ '/o': { kind: 'd' }, '/o/D': { kind: 'd' } }) });
    assert.equal(t.refused, null);
    // A removal that shows the name was no folder is not known for what it was.
    unfollowed(await parse(['100 chdir("/o/D") = 0', '100 unlink("/o/D") = 0'], { look: look({ '/o': { kind: 'd' } }) }), 'unlink');
    // A look that found a link where rmdir then removed a folder looked at something else.
    unfollowed(await parse([exec('/o/D/tool'), '100 rmdir("/o/D") = 0'], { look: look({ '/o': { kind: 'd' }, '/o/D': { kind: 'l', link: `${ROOT}/bin` } }) }), 'rmdir');
  });

  test('a name outside the repo that the task renames after use is looked at where it ends up', async () => {
    const used = ['100 chdir("/o/sp/pkg/sub") = 0', `100 chdir("${ROOT}") = 0`, '100 rename("/o/sp/pkg", "/o/sp/~kg") = 0'];
    const base = { '/o': { kind: 'd' }, '/o/sp': { kind: 'd' } };
    // Removed as folders, they were folders.
    const removed = await parse([...used, '100 rmdir("/o/sp/~kg/sub") = 0', '100 rmdir("/o/sp/~kg") = 0'], { look: look(base) });
    assert.equal(removed.refused, null);
    // Still there, as folders.
    const kept = await parse(used, { look: look({ ...base, '/o/sp/~kg': { kind: 'd' }, '/o/sp/~kg/sub': { kind: 'd' } }) });
    assert.equal(kept.refused, null);
    // Still there, and a link: the path led somewhere the reading did not follow.
    const link = await parse(used, { look: look({ ...base, '/o/sp/~kg': { kind: 'd' }, '/o/sp/~kg/sub': { kind: 'l', link: `${ROOT}/bin` } }) });
    assert.deepEqual(link.refused, { why: 'unfollowed', path: '/o/sp/pkg', call: 'rename' });
    // Removed as a file or a link, it is not known which it was.
    unfollowed(await parse([...used, '100 unlink("/o/sp/~kg/sub") = 0'], { look: look(base) }), 'unlink');
    // Swapped with another name, each is looked at under the name it ends with.
    const swapped = await parse(['100 chdir("/o/a") = 0', '100 renameat2(AT_FDCWD</o/a>, "/o/a", AT_FDCWD</o/a>, "/o/b", RENAME_EXCHANGE) = 0'], { look: look({ '/o': { kind: 'd' }, '/o/a': { kind: 'd' }, '/o/b': { kind: 'l', link: ROOT } }) });
    assert.deepEqual(swapped.refused, { why: 'unfollowed', path: '/o/a', call: 'renameat2' });
  });

  test('a rename onto a name is held against it only where a call that passed needed the name', async () => {
    const now = look({ '/o': { kind: 'd' }, '/o/n': { kind: 'd' } });
    const probed = await parse([`100 newfstatat(AT_FDCWD<${ROOT}>, "/o/n/x", 0x7ffd, 0) = ${ENOENT}`, '100 mkdir("/o/m", 0777) = 0', '100 rename("/o/m", "/o/n") = 0'], { look: now });
    assert.equal(probed.refused, null);
    unfollowed(await parse(['100 chdir("/o/n") = 0', '100 mkdir("/o/m", 0777) = 0', '100 rename("/o/m", "/o/n") = 0'], { look: now }), 'rename');
  });

  test('a name under /proc or /sys is not looked at, and one under /dev is', async () => {
    const asked = [];
    const t = await parse([exec('/proc/9/x'), '100 unlink("/proc/9/x") = 0', `100 openat(AT_FDCWD<${ROOT}>, "/sys/x/y", O_RDONLY) = ${ENOENT}`, exec('/dev/shm/tool')], { look: (abs) => (asked.push(abs), abs === '/dev/shm/tool' ? { kind: 'f' } : { kind: 'd' }) });
    assert.equal(t.refused, null);
    assert.deepEqual(asked, ['/dev', '/dev/shm', '/dev/shm/tool']);
  });

  test('the two names RENAME_EXCHANGE swaps each carry what was at the other', async () => {
    const swap = `100 renameat2(AT_FDCWD<${ROOT}>, "a", AT_FDCWD<${ROOT}>, "b", RENAME_EXCHANGE) = 0`;
    const links = await parse([`100 symlink("bin", "${ROOT}/a") = 0`, `100 symlink("src", "${ROOT}/b") = 0`, swap, exec('a/a.txt'), exec('b/tool')]);
    assert.equal(links.refused, null);
    assert.deepEqual([...links.reads].sort(), ['bin/tool', 'src/a.txt']);
    assert.deepEqual([...links.writes].sort(), ['a', 'b']);
    // A process in one of two swapped folders is in it under its new name.
    const made = ['100 mkdir("a", 0777) = 0', '100 mkdir("b", 0777) = 0', `100 symlink("../bin", "${ROOT}/b/l") = 0`, `100 symlink("../src", "${ROOT}/b/m") = 0`];
    const inB = `100 renameat2(AT_FDCWD<${ROOT}/b>, "${ROOT}/a", AT_FDCWD<${ROOT}/b>, "${ROOT}/b", RENAME_EXCHANGE) = 0`;
    const folders = await parse([...made, `100 chdir("${ROOT}/b") = 0`, inB, exec('../a/l/tool'), exec('m/a.txt')]);
    assert.equal(folders.refused, null);
    assert.deepEqual([...folders.reads].sort(), ['bin/tool', 'src/a.txt']);
  });

  test('a process in a folder under one the task renames is under its new name', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', '100 mkdir("d/x", 0777) = 0', `100 symlink("../bin", "${ROOT}/d/l") = 0`, `100 chdir("${ROOT}/d/x") = 0`, fork(200), `200 rename("${ROOT}/d", "${ROOT}/e") = 0`, exec('../l/tool')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a scratch folder the task removes or renames and makes again as a file is read as a file', async () => {
    const scratch = ['tmp/**'];
    const file = [`100 openat(AT_FDCWD<${ROOT}>, "tmp/sub", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/tmp/sub>`, open('tmp/sub')];
    const renamed = await parse(['100 rename("tmp/sub", "tmp/s2") = 0', ...file], { scratch });
    assert.deepEqual([...renamed.reads].sort(), ['tmp/sub/t2', 'tmp/t1']);
    const removed = await parse(['100 unlink("tmp/sub/t2") = 0', '100 rmdir("tmp/sub") = 0', ...file], { scratch });
    assert.deepEqual([...removed.reads].sort(), ['tmp/sub/t2', 'tmp/t1']);
  });

  test('a folder whose name is gone is still the folder a process is in', async () => {
    const t = await parse(['100 mkdir("d", 0777) = 0', `100 chdir("${ROOT}/d") = 0`, `100 newfstatat(AT_FDCWD<${ROOT}/d (deleted)>, "x", 0x7ffd, 0) = ${ENOENT}`, `100 access("y", F_OK) = ${ENOENT}`]);
    assert.deepEqual([...t.probes].sort(), ['d/x', 'd/y']);
  });

  test('a file whose name is gone when strace looks is the file the path named', async () => {
    const t = await parse([`100 openat(AT_FDCWD<${ROOT}>, "n", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3<${ROOT}/n>`, `100 openat(AT_FDCWD<${ROOT}>, "n", O_RDONLY) = 4<${ROOT}/n (deleted)>`]);
    assert.equal(t.refused, null);
  });

  test('a folder looked for and not found is a probe', async () => {
    const t = await parse([`100 chdir("nope") = ${ENOENT}`, '100 chdir("src/a.txt") = -1 ENOTDIR (Not a directory)']);
    assert.deepEqual([...t.probes], ['nope']);
  });

  test('a hard link made through a link is a link to the file only where the call follows it', async () => {
    const link = (flags) => `100 linkat(AT_FDCWD<${ROOT}>, "lnk", AT_FDCWD<${ROOT}>, "copy", ${flags}) = 0`;
    assert.deepEqual((await parse([link('AT_SYMLINK_FOLLOW')])).refused, { why: 'hard linked', path: 'src/a.txt', call: 'linkat' });
    assert.deepEqual((await parse([link('0')])).refused, { why: 'hard linked', path: 'lnk', call: 'linkat' });
  });

  test('a name made with mknod is a name the task made', async () => {
    const t = await parse(['100 mknod("fifo", S_IFIFO|0666) = 0', open('fifo'), `100 mknodat(AT_FDCWD<${ROOT}>, "f2", S_IFIFO|0666) = 0`, open('f2')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.writes].sort(), ['f2', 'fifo']);
  });

  test('a trace is read line by line, from anything that gives its lines', async () => {
    const { parseTrace } = await lib();
    const lines = function* () {
      yield exec('bin/tool');
      yield open('src/a.txt');
    };
    assert.deepEqual([...parseTrace(lines(), ROOT, BEFORE).reads].sort(), ['bin/tool', 'src/a.txt']);
  });

  test('the lines of a trace file are read whole, across the pieces the file is read in', async () => {
    const { linesOf } = await lib();
    const dir = tempDir('stamped-lines-');
    const long = 'é'.repeat(700_000);
    const text = ['first', long, '', 'ünï', 'last'].join('\n');
    writeFileSync(join(dir, 'trace.log'), `${text}\n`);
    assert.deepEqual([...linesOf(join(dir, 'trace.log'))], text.split('\n'));
    writeFileSync(join(dir, 'open.log'), 'no newline at the end');
    assert.deepEqual([...linesOf(join(dir, 'open.log'))], ['no newline at the end']);
  });

  // Four times the trace takes about four times the steps to read where the time keeps step
  // with its length: 4.08 times here. Where each rename looks at every process there is, it
  // takes 4.99 times. The count is of steps, not of time, so a busy machine does not fail it,
  // and the same trace gives the same count each time.
  const fourTimes = (read) => countSteps(() => read(4000)).steps / countSteps(() => read(1000)).steps;

  test('the steps to read a trace keep step with its length where many processes rename', async () => {
    const { parseTrace } = await lib();
    const trace = (n) => {
      const out = ['100 mkdir("/w", 0777) = 0'];
      for (let i = 0; i < n; i++) {
        const pid = 1000 + i;
        out.push(fork(pid), `${pid} mkdir("/w/d${i}", 0777) = 0`, `${pid} chdir("/w/d${i}") = 0`, `${pid} rename("/w/d${i}", "/w/e${i}") = 0`, `${1000 + (i >> 1)} access("nothing-here", F_OK) = ${ENOENT}`);
      }
      return out.join('\n');
    };
    const texts = new Map([1000, 4000].map((n) => [n, trace(n)]));
    // A reading that ended early would take few steps, so each must reach its end with nothing refused.
    const ratio = fourTimes((n) => assert.equal(parseTrace(texts.get(n), ROOT, BEFORE).refused, null));
    assert.ok(ratio < 4.4, `four times the trace took ${ratio.toFixed(2)} times the steps to read`);
  });

  test('the count of steps finds a reading whose time grows with the square of its length', () => {
    const squares = {
      'a lookup in an array': (n) => {
        const seen = [];
        for (let i = 0; i < n; i++) if (!seen.includes(i)) seen.push(i);
      },
      'a queue drained from its front': (n) => {
        const queue = Array.from({ length: n }, (_, i) => i);
        while (queue.length) queue.shift();
      },
      'a search of a string that grows': (n) => {
        let text = '';
        for (let i = 0; i < n; i++) if (!text.includes(`<${i}>`)) text += `<${i}>`;
      },
      'a regular expression over a string that grows': (n) => {
        let text = '';
        for (let i = 0; i < n; i++) if (!/z/.test((text += 'x'))) text += 'y';
      },
      'a generator run again for each value': (n) => {
        function* upTo(k) {
          for (let i = 0; i < k; i++) yield i;
        }
        for (let i = 0; i < n; i++) for (const j of upTo(i)) if (j < 0) break;
      },
      'a walk over the characters of a string that grows': (n) => {
        let text = '';
        for (let i = 0; i < n; i++) for (const c of (text += 'x')) if (c === 'z') break;
      },
    };
    for (const [name, square] of Object.entries(squares)) {
      assert.ok(fourTimes(square) > 10, `${name} took ${fourTimes(square).toFixed(2)} times the steps`);
    }
    const lines = {
      'a lookup in a Set': (n) => {
        const seen = new Set();
        for (let i = 0; i < n; i++) if (!seen.has(i)) seen.add(i);
      },
      'a split, a match and a replace by a regular expression': (n) => {
        const text = 'line\n'.repeat(n);
        text.split(/\r?\n/);
        [...text.matchAll(/^line/gm)];
        text.replace(/line/g, 'x');
      },
      'a global regular expression run to the end of a string': (n) => {
        const text = 'line\n'.repeat(n);
        const re = /line/g;
        while (re.exec(text));
      },
    };
    for (const [name, line] of Object.entries(lines)) {
      assert.ok(fourTimes(line) < 4.4, `${name} took ${fourTimes(line).toFixed(2)} times the steps`);
    }
    assert.equal(countSteps(() => 0).steps, 0, 'a read that does nothing takes no steps');
  });


  test('the program a file is run with is its "#!" program, or the loader it asks for', async () => {
    const { runsWith } = await lib();
    const dir = tempDir('stamped-runs-');
    const file = (name, bytes) => {
      writeFileSync(join(dir, name), bytes);
      return join(dir, name);
    };
    assert.equal(runsWith(file('s.sh', '#! /bin/sh -e\necho\n')), '/bin/sh');
    assert.equal(runsWith(file('plain.txt', 'no program here\n')), null);
    assert.equal(runsWith(join(dir, 'absent')), null);
    // A 64-bit little-endian ELF header, with one program header that names a loader.
    const elf = Buffer.alloc(64 + 56 * 2 + 32);
    elf.write('\x7fELF\x02\x01\x01', 0, 'latin1');
    elf.writeBigUInt64LE(64n, 32);
    elf.writeUInt16LE(56, 54);
    elf.writeUInt16LE(2, 56);
    elf.writeUInt32LE(1, 64);
    elf.writeUInt32LE(3, 64 + 56);
    elf.writeBigUInt64LE(176n, 64 + 56 + 8);
    elf.writeBigUInt64LE(12n, 64 + 56 + 32);
    elf.write('/lib/ld.so\0', 176, 'latin1');
    assert.equal(runsWith(file('prog', elf)), '/lib/ld.so');
    elf.writeUInt32LE(1, 64 + 56);
    assert.equal(runsWith(file('static', elf)), null);
  });

  test('a file that only gained a name is settled by the names the task read, where each is still there', async () => {
    const { scanTree, changedSince, settleLinked } = await lib();
    const dir = realpathSync(tempDir('stamped-settle-'));
    writeFileSync(join(dir, 'f'), 'f\n');
    const before = scanTree(dir);
    linkSync(join(dir, 'f'), join(dir, 'a2'));
    const differs = changedSince(dir, before);
    assert.deepEqual(differs, [{ path: 'f', what: 'linked' }]);
    const read = { reads: new Set(), aliases: ['a2'], aliasLost: false };
    assert.deepEqual(settleLinked(dir, before, differs, read), []);
    assert.deepEqual([...read.reads], ['f']);
    const gone = { reads: new Set(), aliases: ['a2', 'gone'], aliasLost: false };
    assert.deepEqual(settleLinked(dir, before, differs, gone), differs);
    assert.deepEqual([...gone.reads], []);
    assert.deepEqual(settleLinked(dir, before, differs, { reads: new Set(), aliases: ['a2'], aliasLost: true }), differs);
  });
});

describe('stamp.mjs: the trace parser, on what a fifth review found', () => {
  const ROOT = '/repo';
  const BEFORE = tree('src/a.txt', 'bin/tool', ['lnk', 'src/a.txt'], ['dir', 'bin'], ['src/l', 'a.txt'], 'tmp/t1', ['tmp/tl', 't1'], 'tmp/sub/t2', 'out/o1');
  const parse = async (lines, options) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, options);
  const exec = (p, pid = 100) => `${pid} execve("${p}", ["x"], 0x7ffd1 /* 9 vars */) = 0`;
  const open = (p, at = p, pid = 100) => `${pid} openat(AT_FDCWD<${ROOT}>, "${p}", O_RDONLY) = 3<${at.startsWith('/') ? at : `${ROOT}/${at}`}>`;
  const fork = (child, pid = 100) => `${pid} clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD, child_tidptr=0x7f) = ${child}`;
  const thread = (child, pid = 100) => `${pid} clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_THREAD, exit_signal=0, stack=0x7f, stack_size=0x7f}, 88) = ${child}`;
  const ENOENT = '-1 ENOENT (No such file or directory)';
  const look = (now) => (abs) => (abs in now ? now[abs] : null);
  const unfollowed = (t, call) => {
    assert.equal(t.refused?.why, 'unfollowed', JSON.stringify(t.refused));
    if (call) assert.equal(t.refused.call, call);
  };

  test('a call from the folder a process is in, while a thread of it changes folder, cannot be placed', async () => {
    const moving = [thread(101), '101 chdir("/elsewhere" <unfinished ...>'];
    const done = '101 <... chdir resumed>)              = 0';
    unfollowed(await parse([...moving, '100 readlink("lnk", "src/a.txt", 256) = 9', done]), 'readlink');
    // A call that says which folder it starts from is placed by that.
    const said = await parse([...moving, open('src/a.txt'), done]);
    assert.equal(said.refused, null);
    assert.deepEqual([...said.reads], ['src/a.txt']);
    // Once the move is over, the folder is known again.
    const after = await parse([...moving, done, `100 chdir("${ROOT}") = 0`, exec('bin/tool')]);
    assert.deepEqual([...after.reads], ['bin/tool']);
    const fd = [thread(101), `101 fchdir(5</elsewhere> <unfinished ...>`, '100 readlink("lnk", "src/a.txt", 256) = 9', '101 <... fchdir resumed>)             = 0'];
    unfollowed(await parse(fd), 'readlink');
  });

  test('a child forked while a thread of its parent changes folder is in no known folder', async () => {
    const begun = '100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD <unfinished ...>';
    const born = '100 <... clone resumed>, child_tidptr=0x7f) = 200';
    const during = [thread(101), '101 chdir("/elsewhere" <unfinished ...>', begun, '101 <... chdir resumed>)              = 0', born];
    unfollowed(await parse([...during, exec('bin/tool', 200)]), 'execve');
    const around = [thread(101), begun, '101 chdir("/elsewhere") = 0', born];
    unfollowed(await parse([...around, exec('bin/tool', 200)]), 'execve');
    // A call of the child's that says its folder places it.
    const placed = await parse([...around, open('src/a.txt', 'src/a.txt', 200), exec('bin/tool', 200)]);
    assert.equal(placed.refused, null);
    assert.deepEqual([...placed.reads].sort(), ['bin/tool', 'src/a.txt']);
    // A child that changed folder itself is where it went.
    const moved = await parse([thread(101), begun, `200 chdir("${ROOT}/bin") = 0`, '101 chdir("/elsewhere") = 0', born, exec('./tool', 200)]);
    assert.deepEqual([...moved.reads], ['bin/tool']);
  });

  test('a name a call rests on cannot be removed or replaced while the call is still open in the trace', async () => {
    const begun = [fork(200), '200 execve("/o/prog", ["x"], 0x7ffd1 /* 9 vars */ <unfinished ...>'];
    const done = '200 <... execve resumed>)             = 0';
    unfollowed(await parse([...begun, '100 unlink("/o/prog") = 0', done], { look: look({ '/o': { kind: 'd' } }) }), 'unlink');
    unfollowed(await parse([...begun, '100 rename("/o/plain", "/o/prog") = 0', done], { look: look({ '/o': { kind: 'd' }, '/o/prog': { kind: 'f' } }) }), 'rename');
    const failing = [fork(200), `200 access("/o/d/x", F_OK <unfinished ...>`, '100 unlink("/o/d") = 0', `200 <... access resumed>)              = ${ENOENT}`];
    unfollowed(await parse(failing, { look: look({ '/o': { kind: 'd' } }) }), 'unlink');
    // An open says for itself which file it reached.
    const opened = [fork(200), `200 openat(AT_FDCWD<${ROOT}>, "/o/f", O_RDONLY <unfinished ...>`, '100 unlink("/o/f") = 0', '200 <... openat resumed>)              = 3</o/f>'];
    assert.equal((await parse(opened, { look: look({ '/o': { kind: 'd' } }) })).refused, null);
  });

  test('a thread that takes a folder of its own leaves the others where they were', async () => {
    const t = await parse([thread(101), '101 unshare(CLONE_FS) = 0', '101 chdir("/elsewhere") = 0', exec('bin/tool')]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
    const ns = await parse([thread(101), '101 unshare(CLONE_NEWNS|CLONE_NEWUSER) = 0', '101 chdir("/elsewhere") = 0', exec('bin/tool')]);
    assert.deepEqual([...ns.reads], ['bin/tool']);
    const other = await parse([thread(101), '101 unshare(CLONE_FILES) = 0', `101 chdir("${ROOT}/bin") = 0`, exec('./tool')]);
    assert.deepEqual([...other.reads], ['bin/tool']);
    assert.ok((await lib()).STRACE.join(' ').includes(',unshare,'));
  });

  test('a name under /dev or /sys is a name like any outside the repo', async () => {
    const made = await parse([`100 symlink("${ROOT}/bin", "/dev/shm/l") = 0`, exec('/dev/shm/l/tool')]);
    assert.deepEqual([...made.reads], ['bin/tool']);
    const there = { look: look({ '/dev': { kind: 'd' }, '/dev/shm': { kind: 'd' }, '/dev/shm/x': { kind: 'l', link: `${ROOT}/dir` } }) };
    assert.deepEqual([...(await parse([exec('/dev/shm/x/tool')], there)).reads].sort(), ['bin/tool', 'dir']);
    const { parseTrace } = await lib();
    const inShm = parseTrace(['100 execve("./run", ["x"], 0x7ffd1 /* 9 vars */) = 0'].join('\n'), '/dev/shm/r', tree('bin/tool', ['run', 'bin/tool']));
    assert.equal(inShm.refused, null);
    assert.deepEqual([...inShm.reads].sort(), ['bin/tool', 'run']);
  });

  test('a call that passes and whose path strace could not read gets no stamp', async () => {
    const cases = {
      'an open': '100 openat(AT_FDCWD, 0x7fa28c112c90, O_RDONLY|O_CLOEXEC) = 3',
      'an open from a folder with no path': '100 openat(3, "s.txt", O_RDONLY|O_CLOEXEC) = 4',
      'an exec': '100 execve(0x7fa28c112c90, 0x7ffd1, 0x7ffd2) = 0',
      'an exec of an open file with no path': '100 execveat(3, "", ["x"], 0x7ffd1 /* 9 vars */, AT_EMPTY_PATH) = 0',
      'a removal': '100 unlink(0x7fa28c112c90) = 0',
      'a rename': '100 rename(0x7fa28c112c90, 0x7fa28c112d00) = 0',
      'a new folder': '100 mkdir(0x7fa28c112c90, 0777) = 0',
      'a change of folder': '100 chdir(0x7fa28c112c90) = 0',
    };
    for (const [name, line] of Object.entries(cases)) assert.equal((await parse([line])).refused?.why, 'unfollowed', name);
    // After a change to a folder strace gives no path for, the process is in no known folder.
    unfollowed(await parse(['100 fchdir(3) = 0', exec('bin/tool')]), 'execve');
    const fine = ['100 openat(AT_FDCWD, 0x7fa28c112c90, O_RDONLY) = -1 EACCES (Permission denied)', '100 newfstatat(AT_FDCWD, 0x7fa28c112c90, 0x7ffd, 0) = 0', '100 openat(3, "/etc/hosts", O_RDONLY) = 4</etc/hosts>'];
    assert.equal((await parse(fine)).refused, null);
  });

  test('a child the task makes with no trace on it gets no stamp', async () => {
    const t = await parse(['100 clone(child_stack=NULL, flags=CLONE_UNTRACED|SIGCHLD) = 200']);
    assert.deepEqual(t.refused, { why: 'unfollowed', path: '.', call: 'clone' });
    assert.equal((await parse(['100 clone(child_stack=NULL, flags=CLONE_UNTRACED|SIGCHLD) = -1 EPERM (Operation not permitted)'])).refused, null);
  });

  test('a folder the task made with " (deleted)" at the end of its name is that folder', async () => {
    const t = await parse([
      '100 mkdir("X (deleted)", 0777) = 0',
      '100 mkdir("X", 0777) = 0',
      '100 mkdir("X/l", 0777) = 0',
      `100 symlink("../bin", "${ROOT}/X (deleted)/l") = 0`,
      `100 chdir("${ROOT}/X (deleted)") = 0`,
      `100 openat(AT_FDCWD<${ROOT}/X (deleted)>, ".", O_RDONLY|O_DIRECTORY) = 3<${ROOT}/X (deleted)>`,
      exec('l/tool'),
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a file opened by its handle is a read, and a tree taken out of its place gets no stamp', async () => {
    const handle = await parse([`100 open_by_handle_at(3</>, {handle_bytes=12, handle_type=1, f_handle=0x1234}, O_RDONLY) = 4<${ROOT}/src/a.txt>`]);
    assert.deepEqual([...handle.reads], ['src/a.txt']);
    const cloned = await parse([`100 open_tree(AT_FDCWD<${ROOT}>, "src", OPEN_TREE_CLONE|OPEN_TREE_CLOEXEC) = 3</>`]);
    assert.deepEqual(cloned.refused, { why: 'remounted', path: '.', call: 'open_tree' });
    const plain = await parse([`100 open_tree(AT_FDCWD<${ROOT}>, "src", OPEN_TREE_CLOEXEC) = 3<${ROOT}/src>`, `100 openat(3<${ROOT}/src>, "a.txt", O_RDONLY) = 4<${ROOT}/src/a.txt>`]);
    assert.equal(plain.refused, null);
    assert.deepEqual([...plain.reads], ['src/a.txt']);
    for (const line of ['100 fsmount(3, FSMOUNT_CLOEXEC, 0) = 4', `100 move_mount(4, "", AT_FDCWD<${ROOT}>, "src", MOVE_MOUNT_F_EMPTY_PATH) = 0`, '100 pivot_root(".", ".") = 0', '100 umount2("/mnt", MNT_DETACH) = 0', '100 mount_setattr(-1, "/mnt", AT_RECURSIVE, {attr_set=MOUNT_ATTR_RDONLY}, 32) = 0']) {
      assert.equal((await parse([line])).refused?.why, 'remounted', line);
    }
    const traced = (await lib()).STRACE.join(' ');
    for (const call of ['setns', 'open_by_handle_at', 'fsmount', 'mount_setattr']) assert.ok(traced.includes(`,${call}`), call);
  });

  test('the root of a process that changed its root is not the root', async () => {
    const t = await parse([fork(200), `200 chroot("${ROOT}/bin") = 0`, exec('/proc/200/root/tool')]);
    unfollowed(t, 'execve');
    const same = await parse([fork(200), exec('/proc/200/root/repo/bin/tool')]);
    assert.deepEqual([...same.reads], ['bin/tool']);
  });

  test('a name that leaves scratch for outside the repo is still read as scratch, and cannot come back in outside it', async () => {
    const scratch = ['tmp/**'];
    const away = '100 rename("tmp/t1", "/o/t1") = 0';
    const glob = ['tmp/sub/t2', 'tmp/t1', 'tmp/tl'];
    assert.equal((await parse([away], { scratch })).refused, null);
    assert.deepEqual([...(await parse([away, open('/o/t1')], { scratch })).reads].sort(), glob);
    assert.deepEqual([...(await parse([away, exec('/o/t1')], { scratch })).reads].sort(), glob);
    assert.equal((await parse([away, '100 rename("/o/t1", "tmp/back") = 0'], { scratch })).refused, null);
    assert.deepEqual((await parse([away, '100 rename("/o/t1", "src/new") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/t1', call: 'rename' });
    assert.deepEqual((await parse([away, '100 link("/o/t1", "src/new") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/t1', call: 'link' });
    assert.deepEqual((await parse([away, '100 rename("/o/t1", "/o/t2") = 0', '100 rename("/o/t2", "src/new") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/t1', call: 'rename' });
    // A folder that leaves takes what it holds with it.
    const folder = '100 rename("tmp/sub", "/o/sub") = 0';
    assert.deepEqual([...(await parse([folder, open('/o/sub/t2')], { scratch })).reads].sort(), glob);
    assert.deepEqual((await parse([folder, '100 rename("/o/sub/t2", "src/x") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/sub', call: 'rename' });
    assert.deepEqual((await parse([folder, '100 rename("/o/sub", "/o/s2") = 0', '100 link("/o/s2/t2", "n") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/sub', call: 'link' });
    // A hard link out of scratch is held to the same.
    const linked = '100 link("tmp/t1", "/o/h") = 0';
    assert.deepEqual([...(await parse([linked, open('/o/h')], { scratch })).reads].sort(), glob);
    assert.deepEqual((await parse([linked, '100 rename("/o/h", "n") = 0'], { scratch })).refused, { why: 'moved out', path: 'tmp/t1', call: 'rename' });
    // A link under scratch that leaves is still followed.
    const tl = await parse(['100 rename("tmp/tl", "/o/tl") = 0', '100 readlink("/o/tl", "t1", 256) = 2'], { scratch });
    assert.deepEqual([...tl.reads].sort(), glob);
  });

  test('a process that ends in the middle of a call does not hold up the reading', async () => {
    const { parseTrace } = await lib();
    // strace says a process ended, or the process goes on to another call: either way the
    // call it was in will not return.
    for (const ended of ['101 +++ exited with 0 +++', `101 openat(AT_FDCWD<${ROOT}>, "/etc/f2", O_RDONLY) = 4</etc/f2>`, `101 newfstatat(AT_FDCWD<${ROOT}>, "f3", 0x7ffd, 0) = ${ENOENT}`]) {
      let pulled = 0;
      const lines = function* () {
        const all = [thread(101), `101 openat(AT_FDCWD<${ROOT}>, "fifo", O_RDONLY <unfinished ...>`, ended, '100 unlink("src/a.txt") = 0', open('bin/tool'), open('bin/tool'), open('bin/tool')];
        for (const line of all) {
          pulled++;
          yield line;
        }
      };
      const t = parseTrace(lines(), ROOT, BEFORE);
      assert.deepEqual(t.refused, { why: 'removed', path: 'src/a.txt', call: 'unlink' });
      assert.equal(pulled, 4, ended);
    }
    assert.ok(!(await lib()).STRACE.includes('-qq'));
  });

  test('two calls that change names and overlap in the trace cannot be ordered', async () => {
    const begun = [fork(200), '100 rename("/o/a", "/o/b" <unfinished ...>'];
    const done = '100 <... rename resumed>)              = 0';
    unfollowed(await parse([...begun, '200 unlink("/o/b") = 0', done]), 'unlink');
    unfollowed(await parse([...begun, '200 mkdir("/o/b/x", 0777) = 0', done]), 'mkdir');
    unfollowed(await parse([...begun, exec('/o/b', 200), done]), 'execve');
    unfollowed(await parse([...begun, `200 chdir("/o/b") = 0`, done]), 'chdir');
    // An open says where it led, and once the rename is over the name is as any other.
    assert.equal((await parse([...begun, `200 openat(AT_FDCWD<${ROOT}>, "/o/b", O_RDONLY) = 3</o/b>`, done])).refused, null);
    assert.equal((await parse([...begun, done, exec('/o/b', 200), '200 unlink("/o/b") = 0'], { look: look({ '/o': { kind: 'd' } }) })).refused?.call, 'unlink');
    assert.equal((await parse([...begun, done, '200 mkdir("/o/b/x", 0777) = 0'])).refused, null);
  });

  test('a call still open when the folder it starts from is renamed is read from where the folder went', async () => {
    const t = await parse([
      '100 mkdir("d", 0777) = 0',
      `100 symlink("../bin", "${ROOT}/d/l") = 0`,
      `100 chdir("${ROOT}/d") = 0`,
      fork(200),
      `100 openat(AT_FDCWD<${ROOT}/d>, "l/tool", O_RDONLY <unfinished ...>`,
      `200 rename("${ROOT}/d", "${ROOT}/e") = 0`,
      `100 <... openat resumed>)              = 3<${ROOT}/bin/tool>`,
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads], ['bin/tool']);
  });

  test('a readlink is a read of the link, of the links on the way, and of scratch', async () => {
    const through = await parse(['100 readlink("dir/../src/l", "a.txt", 256) = 5']);
    assert.deepEqual([...through.reads].sort(), ['dir', 'src/l']);
    const scratch = await parse(['100 readlink("tmp/tl", "t1", 256) = 2'], { scratch: ['tmp/**'] });
    assert.deepEqual([...scratch.reads].sort(), ['tmp/sub/t2', 'tmp/t1', 'tmp/tl']);
    // It rests on the outside names it passed.
    const rests = await parse(['100 readlink("/o/d/l", "x", 256) = 1', '100 unlink("/o/d") = 0'], { look: look({ '/o': { kind: 'd' } }) });
    unfollowed(rests, 'unlink');
  });

  test('an open of a folder through a link is a read of the link, and a file made through one is not', async () => {
    const folder = await parse([`100 openat(AT_FDCWD<${ROOT}>, "dir", O_RDONLY|O_DIRECTORY) = 3<${ROOT}/bin>`]);
    assert.deepEqual([...folder.reads], ['dir']);
    const made = await parse([`100 openat(AT_FDCWD<${ROOT}>, "dir/new", O_RDWR|O_CREAT|O_EXCL, 0644) = 3<${ROOT}/bin/new>`]);
    assert.deepEqual([...made.reads], []);
    assert.deepEqual([...made.writes], ['bin/new']);
  });

  test('each half of a swap carries what a call rested on, what was written and what scratch it joins', async () => {
    const swap = (a, b) => `100 renameat2(AT_FDCWD<${ROOT}>, "${a}", AT_FDCWD<${ROOT}>, "${b}", RENAME_EXCHANGE) = 0`;
    const rested = await parse([exec('/o/b'), swap('/o/a', '/o/b')], { look: look({ '/o': { kind: 'd' }, '/o/a': { kind: 'l', link: 'x' }, '/o/b': { kind: 'f' } }) });
    assert.deepEqual(rested.refused, { why: 'unfollowed', path: '/o/b', call: 'renameat2' });
    const scratch = ['tmp/**', 'out/**'];
    const swapped = await parse([swap('tmp/t1', 'out/o1'), open('tmp/t1')], { scratch });
    assert.equal(swapped.refused, null);
    assert.deepEqual([...swapped.writes].sort(), ['out/o1', 'tmp/t1']);
    assert.deepEqual([...swapped.reads].sort(), ['out/o1', 'tmp/sub/t2', 'tmp/t1', 'tmp/tl']);
  });

  test('which outside names a call rests on', async () => {
    const there = { look: look({ '/o': { kind: 'd' }, '/o/l': { kind: 'l', link: 'd' }, '/o/d': { kind: 'd' }, '/o/interp': { kind: 'f' } }) };
    // A path through one of a process's open files that was not there cannot be placed.
    unfollowed(await parse([`100 access("/proc/self/fd/3/x", F_OK) = ${ENOENT}`]), 'access');
    // A call that found nothing rests on the names it passed, and not on the last.
    unfollowed(await parse([`100 access("/o/gone/x", F_OK) = ${ENOENT}`, '100 unlink("/o/gone") = 0'], there), 'unlink');
    const last = [`100 access("/o/f", F_OK) = ${ENOENT}`, `100 openat(AT_FDCWD<${ROOT}>, "/o/f", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3</o/f>`, '100 unlink("/o/f") = 0'];
    assert.equal((await parse(last, there)).refused, null);
    // An open rests on the links it crossed, and not on the file it reached.
    assert.equal((await parse([open('/o/l/f', '/o/d/f'), '100 unlink("/o/d/f") = 0'], there)).refused, null);
    unfollowed(await parse([open('/o/l/f', '/o/d/f'), '100 unlink("/o/l") = 0'], there), 'unlink');
    assert.equal((await parse([open('/o/d/f'), '100 unlink("/o/d/f") = 0'], there)).refused, null);
    // A name a call makes is known from then on, whatever was looked for there before.
    const remade = [`100 access("/o/n/x", F_OK) = ${ENOENT}`, '100 symlink("t", "/o/n") = 0', '100 unlink("/o/n") = 0'];
    assert.equal((await parse(remade, there)).refused, null);
    // An exec rests on the program the kernel ran the file with.
    const runs = (abs) => (abs === '/o/script' ? '/o/interp' : null);
    unfollowed(await parse([exec('/o/script'), '100 unlink("/o/interp") = 0'], { ...there, runs }), 'unlink');
    // A process no fork made, looking for a name from the folder it is in, cannot be placed.
    unfollowed(await parse([open('src/a.txt'), `300 access("x", F_OK) = ${ENOENT}`]), 'access');
  });

  test('a file the task made outside the repo with a plain open is known once it moves in', async () => {
    const t = await parse([`100 openat(AT_FDCWD<${ROOT}>, "/o/new", O_WRONLY|O_CREAT|O_TRUNC, 0755) = 3</o/new>`, `100 rename("/o/new", "${ROOT}/in") = 0`, exec('in')]);
    assert.equal(t.refused, null);
  });

  test('nothing under .git is a read or a write, and a path that ends there is not held to the descriptor', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, ".git/index.lock", O_WRONLY|O_CREAT|O_EXCL, 0666) = 3<${ROOT}/.git/index.lock>`,
      `100 openat(AT_FDCWD<${ROOT}>, ".git/HEAD", O_RDONLY) = 3<${ROOT}/.git/refs/x>`,
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.writes], []);
    assert.deepEqual([...t.reads], []);
  });

  test('a rename onto the repo or a folder above it gets no stamp', async () => {
    assert.deepEqual((await parse([`100 rename("/o/x", "${ROOT}") = 0`])).refused, { why: 'renamed', path: '.', call: 'rename' });
  });

  test('a file named as a property every object has is undeclared like any other', async () => {
    const { checkCoverage, buildTask } = await lib();
    const trace = { reads: new Set(['constructor', 'valueOf', 'src/a.txt']), probes: new Set(['toString']) };
    const c = checkCoverage(buildTask('t', { run: 'x', inputs: ['src/a.txt'] }), { 'src/a.txt': 'h' }, trace);
    assert.deepEqual(c.undeclared, ['constructor', 'valueOf']);
    assert.deepEqual(c.probes, ['toString']);
  });
});

describe('stamp.mjs: the trace parser, on what a review of a copy found', () => {
  const ROOT = '/repo';
  const BEFORE = tree('a.txt', 'f(x) = -1.txt', 'g(y) = -2/in.txt', 'tmp/t1', 'tmp/sub/t2');
  const parse = async (lines) => (await lib()).parseTrace(lines.join('\n'), ROOT, BEFORE, { scratch: ['tmp/**'] });

  test('a path that holds ") = -1" is read as any other', async () => {
    const t = await parse([
      `100 openat(AT_FDCWD<${ROOT}>, "f(x) = -1.txt", O_RDONLY) = 3<${ROOT}/f(x) = -1.txt>`,
      `100 chdir("g(y) = -2") = 0`,
      `100 openat(AT_FDCWD<${ROOT}/g(y) = -2>, "in.txt", O_RDONLY) = 3<${ROOT}/g(y) = -2/in.txt>`,
    ]);
    assert.equal(t.refused, null);
    assert.deepEqual([...t.reads].sort(), ['f(x) = -1.txt', 'g(y) = -2/in.txt']);
    // Printed in two parts, the call is read the same way.
    const split = await parse([`100 openat(AT_FDCWD<${ROOT}>, "f(x) = -1.txt", O_RDONLY <unfinished ...>`, `100 <... openat resumed>) = 3<${ROOT}/f(x) = -1.txt>`]);
    assert.deepEqual([...split.reads], ['f(x) = -1.txt']);
  });

  test('a scratch folder the task removed and made again, opened with no O_DIRECTORY, is no read', async () => {
    const remade = [`100 unlinkat(AT_FDCWD<${ROOT}>, "tmp/t1", 0) = 0`, `100 unlinkat(AT_FDCWD<${ROOT}>, "tmp/sub/t2", 0) = 0`, `100 rmdir("tmp/sub") = 0`, `100 rmdir("tmp") = 0`, `100 mkdir("tmp", 0777) = 0`];
    const opened = `100 openat(AT_FDCWD<${ROOT}>, "tmp", O_RDONLY|O_CLOEXEC) = 3<${ROOT}/tmp>`;
    assert.deepEqual([...(await parse([...remade, opened])).reads], []);
    // Moved within scratch, it is still a folder.
    const moved = await parse([`100 rename("tmp/sub", "tmp/moved") = 0`, `100 openat(AT_FDCWD<${ROOT}>, "tmp/moved", O_RDONLY) = 3<${ROOT}/tmp/moved>`]);
    assert.deepEqual([...moved.reads], []);
    // A file made where the folder was is read as scratch.
    const file = await parse([...remade, `100 rmdir("tmp") = 0`, `100 openat(AT_FDCWD<${ROOT}>, "tmp", O_WRONLY|O_CREAT, 0666) = 3<${ROOT}/tmp>`, opened]);
    assert.deepEqual([...file.reads].sort(), ['tmp/sub/t2', 'tmp/t1']);
  });
});

describe('stamp.mjs: the tree before a run, and what differs after it', () => {
  const repoWith = () => {
    const root = realpathSync(makeRepo({ t: PASS }, { 'keep.txt': 'k\n', '.gitignore': 'tmp/\n', 'tmp/t1': 't\n' }));
    symlinkSync('src/a.txt', join(root, 'lnk'));
    mkdirSync(join(root, 'empty'));
    return root;
  };
  // Long enough for the file system's clock to move, so a change shows in a file's times.
  const tick = () => spawnSync('sleep', ['0.02']);

  test('scanTree lists every file, folder and link but .git and .stamps, ignored ones too', async () => {
    const { scanTree } = await lib();
    const root = repoWith();
    mkdirSync(join(root, '.stamps'));
    writeFileSync(join(root, '.stamps/t.json'), '{}');
    const t = scanTree(root);
    assert.deepEqual([...t.keys()].sort(), ['.gitignore', 'empty', 'keep.txt', 'lnk', 'src', 'src/a.txt', 'src/b.txt', 'stamp.config.json', 'tmp', 'tmp/t1']);
    assert.equal(t.get('src').kind, 'd');
    assert.equal(t.get('src/a.txt').kind, 'f');
    assert.deepEqual([t.get('lnk').kind, t.get('lnk').link], ['l', 'src/a.txt']);
  });

  test('scanTree keeps the links under .git and .stamps, and nothing else there', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    symlinkSync('../src', join(root, '.git/lnk'));
    mkdirSync(join(root, '.stamps'));
    symlinkSync('../keep.txt', join(root, '.stamps/l'));
    const t = scanTree(root);
    assert.deepEqual([...t.keys()].filter((k) => k.startsWith('.git/') || k.startsWith('.stamps/')).sort(), ['.git/lnk', '.stamps/l']);
    assert.deepEqual([t.get('.git/lnk').kind, t.get('.git/lnk').link], ['l', '../src']);
    rmSync(join(root, '.git/lnk'));
    assert.deepEqual(changedSince(root, t), []);
  });

  test('a file whose other name comes or goes differs as "linked", and one with a single name as "changed"', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const store = realpathSync(tempDir('store-'));
    spawnSync('ln', [join(root, 'src/a.txt'), join(store, 'a')]);
    const before = scanTree(root);
    tick();
    spawnSync('ln', [join(store, 'a'), join(store, 'b')]);
    chmodSync(join(root, 'src/b.txt'), 0o600);
    chmodSync(join(root, 'src/b.txt'), 0o644);
    assert.deepEqual(changedSince(root, before).map((c) => `${c.what} ${c.path}`).sort(), ['changed src/b.txt', 'linked src/a.txt']);
    rmSync(join(store, 'b'));
    rmSync(join(store, 'a'));
    assert.deepEqual(changedSince(root, before).filter((c) => c.path === 'src/a.txt').map((c) => c.what), ['linked']);
  });

  test('a folder from before the run whose mode changed differs as "changed"', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const before = scanTree(root);
    chmodSync(join(root, 'src'), 0o700);
    assert.deepEqual(changedSince(root, before), [{ path: 'src', what: 'changed' }]);
  });

  test('a folder from before the run whose owner changed differs as "changed"', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const before = scanTree(root);
    // Taken from the other side, as a chown needs a right a test may not have.
    before.get('src').gid += 1n;
    assert.deepEqual(changedSince(root, before), [{ path: 'src', what: 'changed' }]);
  });

  test('a second name outside the repo is matched only to the file from before the run that it is', async () => {
    const { scanTree, sameFiles } = await lib();
    const root = repoWith();
    const store = realpathSync(tempDir('store-'));
    linkSync(join(root, 'src/a.txt'), join(store, 'a'));
    linkSync(join(root, 'tmp/t1'), join(store, 't'));
    const fresh = () => scanTree(root);
    const paths = [join(store, 'a'), join(store, 't'), join(store, 'gone')];
    assert.deepEqual([...sameFiles(root, fresh(), paths)].sort(), ['src/a.txt', 'tmp/t1']);
    // A file scratch holds is left out.
    assert.deepEqual([...sameFiles(root, fresh(), paths, (rel) => rel.startsWith('tmp'))], ['src/a.txt']);
    // An inode number freed in the run and given to a new file: born at another time, or, where
    // the file system keeps no birth time, with no name in the repo left holding it.
    const reborn = fresh();
    reborn.get('src/a.txt').btime = 1n;
    assert.deepEqual([...sameFiles(root, reborn, [join(store, 'a')])], []);
    const timeless = fresh();
    timeless.get('src/a.txt').btime = 0n;
    assert.deepEqual([...sameFiles(root, timeless, [join(store, 'a')])], ['src/a.txt']);
    rmSync(join(root, 'src/a.txt'));
    assert.deepEqual([...sameFiles(root, timeless, [join(store, 'a')])], []);
  });

  test('nothing differs after a run that only reads and makes new names', async () => {
    const { scanTree, changedSince } = await lib();
    const root = repoWith();
    const before = scanTree(root);
    readFileSync(join(root, 'src/a.txt'));
    writeFileSync(join(root, 'src/new.txt'), 'n');
    mkdirSync(join(root, 'empty/sub'));
    assert.deepEqual(changedSince(root, before), []);
  });

  test('a file written, removed, replaced, hard linked or given new times differs, and so does a link or a folder', async () => {
    const { scanTree, changedSince } = await lib();
    const changes = {
      'a file appended to': (root) => writeFileSync(join(root, 'src/a.txt'), 'more', { flag: 'a' }),
      'a file written with the same bytes': (root) => writeFileSync(join(root, 'src/a.txt'), 'a\n'),
      'a file removed': (root) => rmSync(join(root, 'src/a.txt')),
      'a file removed and made again': (root) => {
        rmSync(join(root, 'src/a.txt'));
        writeFileSync(join(root, 'src/a.txt'), 'a\n');
      },
      'a file moved away and back': (root) => {
        renameSync(join(root, 'src/a.txt'), join(root, 'x'));
        renameSync(join(root, 'x'), join(root, 'src/a.txt'));
      },
      'a file hard linked': (root) => spawnSync('ln', [join(root, 'src/a.txt'), join(root, 'hl')]),
    };
    for (const [name, change] of Object.entries(changes)) {
      const root = repoWith();
      const before = scanTree(root);
      tick();
      change(root);
      assert.deepEqual(changedSince(root, before).map((c) => c.path), ['src/a.txt'], name);
    }

    const root = repoWith();
    const before = scanTree(root);
    tick();
    rmSync(join(root, 'lnk'));
    symlinkSync('src/b.txt', join(root, 'lnk'));
    rmSync(join(root, 'empty'), { recursive: true });
    writeFileSync(join(root, 'empty'), 'now a file');
    assert.deepEqual(changedSince(root, before).map((c) => c.path).sort(), ['empty', 'lnk']);
  });

  test('a file whose name is not UTF-8 is in the tree, under the name strace would print for it', async () => {
    const { scanTree, changedSince, unescapeStrace } = await lib();
    const root = repoWith();
    const raw = Buffer.concat([Buffer.from(`${root}/src/lat`), Buffer.from([0xe9]), Buffer.from('n.txt')]);
    writeFileSync(raw, 'l');
    const before = scanTree(root);
    const name = unescapeStrace('src/lat\\351n.txt');
    assert.equal(before.get(name)?.kind, 'f', [...before.keys()].join(' '));
    assert.deepEqual(changedSince(root, before), []);
    tick();
    writeFileSync(raw, 'more', { flag: 'a' });
    assert.deepEqual(changedSince(root, before).map((c) => c.path), [name]);
  });

  // Root lists any folder, so this case needs another user.
  test('a folder that cannot be listed is named, so that a run can refuse to trace', { skip: process.getuid?.() === 0 ? 'root lists every folder' : false }, async () => {
    const { scanTree } = await lib();
    const root = repoWith();
    mkdirSync(join(root, 'closed'));
    writeFileSync(join(root, 'closed/x'), 'x');
    chmodSync(join(root, 'closed'), 0o300);
    try {
      const unlisted = [];
      scanTree(root, unlisted);
      assert.deepEqual(unlisted, ['closed']);
    } finally {
      chmodSync(join(root, 'closed'), 0o700);
    }
    // A folder that can be listed and not searched hides what its names are.
    chmodSync(join(root, 'closed'), 0o400);
    try {
      const unlisted = [];
      scanTree(root, unlisted);
      assert.deepEqual(unlisted, ['closed']);
    } finally {
      chmodSync(join(root, 'closed'), 0o700);
    }
  });

  test('what an exempt path holds may differ', async () => {
    const { scanTree, changedSince, matcher } = await lib();
    const root = repoWith();
    const before = scanTree(root);
    tick();
    writeFileSync(join(root, 'tmp/t1'), 'again');
    assert.deepEqual(changedSince(root, before).map((c) => c.path), ['tmp/t1']);
    assert.deepEqual(changedSince(root, before, matcher(['tmp/**'])), []);
  });
});

describe('stamp.mjs: the coverage check', () => {
  // The tasks as loadTasks builds them, through the helper it uses.
  const raw = { run: 'x', inputs: ['src/**', 'package-lock.json'], covered: ['node_modules/**'] };
  const build = async (t = raw) => (await lib()).buildTask('t', t);
  const files = { 'src/a.txt': 'h', 'src/b.txt': 'h', 'package-lock.json': 'h' };
  const trace = (reads, probes = []) => ({ reads: new Set(reads), writes: new Set(), probes: new Set(probes), external: 0 });

  test('a read outside inputs and covered blocks the stamp', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(await build(), files, trace(['src/a.txt', 'node_modules/dep/index.js', 'lib/helper.js']));
    assert.deepEqual(cov.undeclared, ['lib/helper.js']);
    assert.equal(blocksStamp(cov, { strict: false }), true);
  });

  test('a read of a covered file does not', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(await build(), files, trace(['src/a.txt', 'node_modules/dep/index.js']));
    assert.deepEqual(cov.undeclared, []);
    assert.equal(blocksStamp(cov, { strict: false }), false);
  });

  test('a probe outside both is reported, and blocks the stamp only under --strict', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(await build(), files, trace(['src/a.txt'], ['.toolrc', 'src/maybe.txt', 'node_modules/x/package.json']));
    assert.deepEqual(cov.probes, ['.toolrc'], 'a probe a glob would match is no hole: creating that file changes the hash');
    assert.equal(blocksStamp(cov, { strict: false }), false);
    assert.equal(blocksStamp(cov, { strict: true }), true);
  });

  test('an input that was never read is reported and does not block', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(await build(), files, trace(['src/a.txt']));
    assert.deepEqual(cov.unused.sort(), ['package-lock.json', 'src/b.txt']);
    assert.equal(blocksStamp(cov, { strict: true }), false);
  });

  const built = () => build({ ...raw, outputs: ['out/**', '!out/keep.txt'], scratch: ['tmp/**'], result: './report/result.json' });

  test('a new file git sees, outside outputs, scratch and the result, blocks the stamp', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(await built(), files, trace(['src/a.txt']), { made: ['out/a.js', 'gen/x.js', 'out/keep.txt'] });
    assert.deepEqual(cov.unlisted, ['gen/x.js', 'out/keep.txt']);
    assert.equal(blocksStamp(cov, { strict: false }), true);
    assert.deepEqual(checkCoverage(await build(), files, trace(['src/a.txt']), { made: ['gen/x.js'] }).unlisted, ['gen/x.js'], 'with nothing declared too');
  });

  test('a new output, a new file under scratch and the result file do not', async () => {
    const { checkCoverage, blocksStamp } = await lib();
    const cov = checkCoverage(await built(), files, trace(['src/a.txt']), { made: ['out/a.js', 'out/sub/b.js', 'tmp/x', 'report/result.json'] });
    assert.deepEqual(cov.unlisted, []);
    assert.equal(blocksStamp(cov, { strict: true }), false);
  });
});
