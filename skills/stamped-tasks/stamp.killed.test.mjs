import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPT, enforceNeeds, localStore, makeRepo, stamp, tempDir } from './stamp.helpers.mjs';

// A run --write stopped at any point, as the stamp workflow's run step stops it at its timeout,
// leaves .stamps and the results such that the commit step after it commits no stamp that
// does not match the tree. Each case kills stamp.mjs with SIGKILL at one file call, through a
// module loaded before the script that wraps that call.

const { skip } = await enforceNeeds();
const body = (repo, f) => readFileSync(join(repo, f), 'utf-8');
// A task whose scores differ on each run, as a model's would.
const EVAL = { run: 'mkdir -p rep && date +%s%N > rep/score.txt', inputs: ['src/**'], results: ['rep/**'] };

/** Runs stamp.mjs in `repo` with `hook`, a module's source, loaded first. */
function stampWith(repo, hook, args) {
  const file = join(tempDir('stamp-hook-'), 'hook.mjs');
  writeFileSync(file, hook);
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(file).href, SCRIPT, ...args], {
    cwd: repo,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: repo },
  });
  return { status: r.status, signal: r.signal, out: `${r.stdout}${r.stderr}` };
}

// Kills the process halfway through writing a stamp, wherever it writes it.
const MID_WRITE = `
import fs from 'node:fs';
const real = fs.writeFileSync;
fs.writeFileSync = function (file, data, ...rest) {
  if (typeof data === 'string' && data.includes('"inputHash"')) {
    real.call(this, file, data.slice(0, data.length >> 1), ...rest);
    process.kill(process.pid, 'SIGKILL');
  }
  return real.call(this, file, data, ...rest);
};
`;

// Kills the process as soon as a file call has put a whole file in .stamps.
const AFTER_STAMP = `
import fs from 'node:fs';
const inStamps = (p) => String(p).includes('/.stamps/');
for (const [call, dest] of [['writeFileSync', 0], ['renameSync', 1], ['copyFileSync', 1]]) {
  const real = fs[call];
  fs[call] = function (...args) {
    const r = real.apply(this, args);
    if (inStamps(args[dest])) process.kill(process.pid, 'SIGKILL');
    return r;
  };
}
`;

describe('stamp.mjs: a run --write killed partway', () => {
  test('killed while writing a stamp, it leaves no stamp in .stamps that is empty or partly written, and no other file there', { skip }, () => {
    const repo = makeRepo({ t: EVAL }, { 'rep/score.txt': 'committed\n' });
    const r = stampWith(repo, MID_WRITE, ['run', '--write']);
    assert.equal(r.signal, 'SIGKILL', r.out);
    const files = existsSync(join(repo, '.stamps')) ? readdirSync(join(repo, '.stamps')) : [];
    for (const f of files) {
      assert.equal(f, 't.json', `.stamps holds ${f}, which the commit step would commit`);
      assert.doesNotThrow(() => JSON.parse(body(repo, '.stamps/t.json')), 'the stamp in .stamps is partly written');
    }
    const c = stamp(repo, ['check']);
    assert.doesNotMatch(c.out, /UNREADABLE/, c.out);
    assert.deepEqual(readdirSync(localStore(repo)).filter((f) => f.startsWith('.writing-')), [], 'the half-written file is left in the git folder');
  });

  test('killed after it moved a task\'s copies out of reach and before the stamp, it leaves the task with no stamp, and the next command drops the copies', { skip }, () => {
    const repo = makeRepo({ t: EVAL }, { 'rep/score.txt': 'committed\n' });
    const hook = `
import fs from 'node:fs';
const real = fs.renameSync;
fs.renameSync = function (from, to) {
  real.call(this, from, to);
  if (String(to).includes('/spent/')) process.kill(process.pid, 'SIGKILL');
};
`;
    const r = stampWith(repo, hook, ['run', '--write']);
    assert.equal(r.signal, 'SIGKILL', r.out);
    assert.ok(!existsSync(join(repo, '.stamps', 't.json')));
    const o = stamp(repo, ['outputs', '--results']);
    assert.equal(o.out, '', 'a task with no stamp has no results to commit');
    assert.ok(!existsSync(join(localStore(repo), 'spent', 't')), 'the spent copies are left');
    assert.match(stamp(repo, ['check']).out, /MISSING\s+t/);
  });

  test('killed once a task\'s stamp is in .stamps, it leaves no copy that outputs --results puts back over the new results', { skip }, () => {
    const repo = makeRepo({ t: EVAL }, { 'rep/score.txt': 'committed\n' });
    const r = stampWith(repo, AFTER_STAMP, ['run', '--write']);
    assert.equal(r.signal, 'SIGKILL', r.out);
    assert.ok(existsSync(join(repo, '.stamps', 't.json')), r.out);
    const ran = body(repo, 'rep/score.txt');
    assert.notEqual(ran, 'committed\n');
    // As the workflow's commit step runs it.
    const o = stamp(repo, ['outputs', '--results']);
    assert.equal(o.status, 0, o.out);
    assert.equal(o.out, 'rep/score.txt\n');
    assert.equal(body(repo, 'rep/score.txt'), ran, 'the results the stamp vouches for were put back over');
    assert.ok(!existsSync(join(localStore(repo), 'before', 't')));
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 0, c.out);
  });

  test('killed once a stamp it copies from this machine is in .stamps, it leaves no copy that outputs --results puts back', { skip }, () => {
    const repo = makeRepo({ t: EVAL }, { 'rep/score.txt': 'committed\n' });
    assert.equal(stamp(repo, ['run']).status, 0);
    const r = stampWith(repo, AFTER_STAMP, ['run', '--write']);
    assert.equal(r.signal, 'SIGKILL', r.out);
    assert.ok(existsSync(join(repo, '.stamps', 't.json')), r.out);
    const ran = body(repo, 'rep/score.txt');
    assert.notEqual(ran, 'committed\n');
    const o = stamp(repo, ['outputs', '--results']);
    assert.equal(o.out, 'rep/score.txt\n', o.out);
    assert.equal(body(repo, 'rep/score.txt'), ran, 'the results the stamp vouches for were put back over');
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 0, c.out);
  });
});
