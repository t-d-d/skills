import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { lib, workflowText, write, makeRepo, stamp, stampOf, hasStamp, committedOf, localStore, runToStamps, runUnenforced, enforceNeeds, PASS } from './stamp.helpers.mjs';

// stamp.mjs: a stamp in .stamps signed with STAMP_KEY. With a key, run --write signs each stamp
// it writes there, and a stamp there that is unsigned or does not verify is never fresh. With
// no key, a signature is ignored. A stamp this machine remembers is never signed.

const KEY = 'k3y-for-the-signing-tests-5f2a9c';
const withKey = { STAMP_KEY: KEY };

/** Writes `stamp` to .stamps/<task>.json, with JSON.stringify's `space`. */
const putCommitted = (repo, task, s, space = 2) => write(repo, `.stamps/${task}.json`, `${JSON.stringify(s, null, space)}\n`);

/** Leaves .stamps as run --write with `key` would, on any machine: runToStamps, then each stamp signed. */
async function runToSigned(repo, tasks, key = KEY) {
  const { signStamp } = await lib();
  runToStamps(repo);
  for (const task of tasks) {
    const s = committedOf(repo, task);
    putCommitted(repo, task, { ...s, signature: signStamp(s, task, key) });
  }
}

describe('stamp.mjs: signed stamps', async () => {
  const { skip } = await enforceNeeds();

  test('with a key, run --write writes a stamp with a signature, and check with the key prints fresh', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    const r = stamp(repo, ['run', '--write'], withKey);
    assert.equal(r.status, 0, r.out);
    assert.match(committedOf(repo, 't').signature, /^[0-9a-f]{64}$/);
    const c = stamp(repo, ['check'], withKey);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /^fresh\s+t\b/m);
  });

  test('a signed stamp with any other field edited, so that it would still be fresh, is UNSIGNED with the key', async () => {
    const repo = makeRepo({ t: PASS });
    await runToSigned(repo, ['t']);
    assert.equal(stamp(repo, ['check'], withKey).status, 0);
    for (const over of [{ result: 'edited' }, { passedAt: '2000-01-01' }, { seconds: 999 }, { files: { 'src/a.txt': 'feedfacecafe' } }]) {
      const s = committedOf(repo, 't');
      putCommitted(repo, 't', { ...s, ...over });
      assert.equal(stamp(repo, ['check']).status, 0, `with no key, ${JSON.stringify(over)} reads fresh`);
      const c = stamp(repo, ['check'], withKey);
      assert.equal(c.status, 1, c.out);
      assert.match(c.out, /^UNSIGNED t\s+\(.*not signed by this repo's key/m);
      putCommitted(repo, 't', s);
    }
  });

  test('a stamp written with no key is UNSIGNED with a key, and run --write with the key runs the task and signs it', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    assert.equal(stamp(repo, ['run', '--write']).status, 0);
    assert.equal(committedOf(repo, 't').signature, undefined);
    const c = stamp(repo, ['check'], withKey);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /^UNSIGNED t\b/m);
    const r = stamp(repo, ['run', '--write'], withKey);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^RUN\s+t:/m);
    assert.match(committedOf(repo, 't').signature, /^[0-9a-f]{64}$/);
    assert.equal(stamp(repo, ['check'], withKey).status, 0);
  });

  test('an unsigned stamp is UNSIGNED for check, list and audit, a plain run runs its task, and outputs prints nothing for it', () => {
    const repo = makeRepo({ t: { ...PASS, outputs: ['src/b.txt'] } });
    runToStamps(repo);
    assert.match(stamp(repo, ['check'], withKey).out, /^UNSIGNED t\b/m);
    assert.match(stamp(repo, ['list'], withKey).out, /^unsigned t\b/m);
    const a = stamp(repo, ['audit'], withKey);
    assert.equal(a.status, 1, a.out);
    assert.match(a.out, /^UNSIGNED t\s+\(not audited: .*not signed by this repo's key/m);
    assert.equal(stamp(repo, ['outputs'], withKey).out, '');
    assert.equal(stamp(repo, ['outputs']).out, 'src/b.txt\n');
    const r = runUnenforced(repo, [], withKey);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^RUN\s+t:/m);
  });

  test('with a key, an unsigned stamp that would be fresh and a fresh local stamp: check prints fresh (here), a plain run does not run the task, and run --write runs it and signs', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    runToStamps(repo);
    assert.equal(runUnenforced(repo, ['--force']).status, 0);
    assert.ok(hasStamp(repo, 't'));
    const c = stamp(repo, ['check'], withKey);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /^fresh \(here\) t\b/m);
    const r = runUnenforced(repo, [], withKey);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /^RUN/m);
    const w = stamp(repo, ['run', '--write'], withKey);
    assert.equal(w.status, 0, w.out);
    assert.match(w.out, /^RUN\s+t:/m);
    assert.match(committedOf(repo, 't').signature, /^[0-9a-f]{64}$/);
  });

  test('a stamp signed with another key is UNSIGNED', async () => {
    const repo = makeRepo({ t: PASS });
    await runToSigned(repo, ['t'], 'another-key');
    const c = stamp(repo, ['check'], withKey);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /^UNSIGNED t\b/m);
    assert.equal(stamp(repo, ['check'], { STAMP_KEY: 'another-key' }).status, 0);
  });

  test('a signed stamp rewritten with other whitespace and key order still verifies', async () => {
    const repo = makeRepo({ t: PASS });
    await runToSigned(repo, ['t']);
    const reorder = (v) => (v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)]))
      : v);
    const s = committedOf(repo, 't');
    write(repo, '.stamps/t.json', JSON.stringify(reorder(s)));
    assert.notEqual(Object.keys(committedOf(repo, 't'))[0], Object.keys(s)[0]);
    const c = stamp(repo, ['check'], withKey);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /^fresh\s+t\b/m);
  });

  test("two tasks with the same config entry: the first's signed stamp, copied to the second's file, is not fresh with the key", async () => {
    const repo = makeRepo({ a: PASS, b: PASS });
    await runToSigned(repo, ['a']);
    write(repo, '.stamps/b.json', readFileSync(join(repo, '.stamps', 'a.json'), 'utf-8'));
    assert.match(stamp(repo, ['check', 'b']).out, /^fresh\s+b\b/m, 'with no key the copy reads fresh');
    const c = stamp(repo, ['check', 'b'], withKey);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /^UNSIGNED b\b/m);
  });

  test('with no key, a signed stamp is fresh, and so is one whose signature is wrong', async () => {
    const repo = makeRepo({ t: PASS });
    await runToSigned(repo, ['t']);
    assert.match(stamp(repo, ['check']).out, /^fresh\s+t\b/m);
    putCommitted(repo, 't', { ...committedOf(repo, 't'), signature: 'not a signature' });
    const c = stamp(repo, ['check']);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /^fresh\s+t\b/m);
  });

  test('STAMP_KEY="" behaves as no key', async () => {
    const repo = makeRepo({ t: PASS });
    runToStamps(repo);
    const c = stamp(repo, ['check'], { STAMP_KEY: '' });
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /^fresh\s+t\b/m);
    putCommitted(repo, 't', { ...committedOf(repo, 't'), signature: 'wrong' });
    assert.equal(stamp(repo, ['check'], { STAMP_KEY: '' }).status, 0);
  });

  test('a plain run with a key writes a local stamp with no signature, and check with the key prints fresh (here)', () => {
    const repo = makeRepo({ t: PASS });
    const r = runUnenforced(repo, [], withKey);
    assert.equal(r.status, 0, r.out);
    assert.equal(stampOf(repo, 't').signature, undefined);
    const c = stamp(repo, ['check'], withKey);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /^fresh \(here\) t\b/m);
  });

  test('run --write with a key and a fresh enforced local stamp writes a signed stamp without running the task', { skip }, () => {
    const repo = makeRepo({ t: PASS });
    assert.equal(stamp(repo, ['run']).status, 0);
    assert.equal(stampOf(repo, 't').enforced, true);
    const r = stamp(repo, ['run', '--write'], withKey);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^COPIED\s+t\b/m);
    assert.doesNotMatch(r.out, /^RUN/m);
    assert.match(committedOf(repo, 't').signature, /^[0-9a-f]{64}$/);
    assert.equal(stampOf(repo, 't').signature, undefined, 'the local stamp stays unsigned');
    assert.equal(stamp(repo, ['check'], withKey).status, 0);
  });

  test('with a key, neither a task nor a tools command has STAMP_KEY in its environment', () => {
    const repo = makeRepo({ t: { run: 'test -z "$STAMP_KEY"', inputs: ['src/**'], tools: ['test -z "$STAMP_KEY" && echo none'], env: ['STAMP_KEY'] } });
    const r = runUnenforced(repo, [], withKey);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^STAMPED\s+t\b/m);
    assert.equal(stampOf(repo, 't').tools['test -z "$STAMP_KEY" && echo none'], 'none');
  });

  test('with a key, discover runs the task without STAMP_KEY in its environment', { skip }, () => {
    const repo = makeRepo({ t: { run: 'test -z "$STAMP_KEY"', inputs: ['src/**'] } });
    const r = stamp(repo, ['discover', 't'], withKey);
    assert.equal(r.status, 0, r.out);
  });

  test("with a key, the key's value is in no output and no stamp", { skip }, () => {
    const repo = makeRepo({ t: { ...PASS, results: ['out.txt'], run: 'echo "${STAMP_KEY:-none}" > out.txt' } });
    const outs = [
      stamp(repo, ['check'], withKey),
      stamp(repo, ['run'], withKey),
      stamp(repo, ['list'], withKey),
      stamp(repo, ['run', '--write'], withKey),
      stamp(repo, ['run', '--write', '--force'], withKey),
      stamp(repo, ['check'], withKey),
      stamp(repo, ['audit'], withKey),
      stamp(repo, ['list'], withKey),
    ];
    for (const r of outs) assert.ok(!r.out.includes(KEY), r.out);
    assert.match(outs[6].out, /^agree\s+t\b/m, outs[6].out);
    const files = [
      ...readdirSync(join(repo, '.stamps')).map((f) => join(repo, '.stamps', f)),
      ...readdirSync(localStore(repo), { recursive: true }).map((f) => join(localStore(repo), f)).filter((f) => statSync(f).isFile()),
    ];
    assert.ok(files.length >= 2);
    for (const f of files) assert.ok(!readFileSync(f, 'utf-8').includes(KEY), f);
    assert.equal(readFileSync(join(repo, 'out.txt'), 'utf-8'), 'none\n', 'the task ran without the key, and run --write kept what it wrote');
  });

  test('a stale stamp with no signature prints STALE, not UNSIGNED', () => {
    const repo = makeRepo({ t: PASS });
    runToStamps(repo);
    write(repo, 'src/a.txt', 'changed\n');
    const c = stamp(repo, ['check'], withKey);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /^STALE\s+t\b/m);
    assert.doesNotMatch(c.out, /UNSIGNED/);
    assert.ok(!hasStamp(repo, 't'));
  });

  test('signStamp covers the name and every field, and not the order of keys or the signature field', async () => {
    const { signStamp, FORMAT } = await lib();
    const s = { task: 't', format: FORMAT, inputHash: 'abc', files: { 'a': '1', 'b': '2' } };
    const sig = signStamp(s, 't', KEY);
    assert.match(sig, /^[0-9a-f]{64}$/);
    assert.equal(signStamp({ files: { b: '2', a: '1' }, inputHash: 'abc', format: FORMAT, task: 't' }, 't', KEY), sig);
    assert.equal(signStamp({ ...s, signature: 'x' }, 't', KEY), sig);
    assert.notEqual(signStamp(s, 'u', KEY), sig);
    assert.notEqual(signStamp(s, 't', 'other'), sig);
    assert.notEqual(signStamp({ ...s, inputHash: 'abd' }, 't', KEY), sig);
    assert.notEqual(signStamp({ ...s, extra: null }, 't', KEY), sig);
  });

  test('the example workflow gives STAMP_KEY to each step that runs the script in the stamp, gate and audit jobs, and none to fork', () => {
    const jobs = {};
    let job = null;
    const lines = workflowText().split('\n');
    for (const l of lines.slice(lines.indexOf('jobs:') + 1)) {
      const m = l.match(/^  ([\w-]+):$/);
      if (m) jobs[(job = m[1])] = [[]];
      else if (job && /^      - /.test(l)) jobs[job].push([l]);
      else if (job) jobs[job].at(-1).push(l);
    }
    assert.deepEqual(Object.keys(jobs), ['stamp', 'fork', 'gate', 'audit']);
    for (const [name, steps] of Object.entries(jobs)) {
      const running = steps.map((st) => st.join('\n')).filter((st) => /node "\$STAMP"/.test(st));
      assert.ok(running.length > 0, name);
      for (const st of running) {
        const keyed = /^\s+env:\n(?:\s+#.*\n|\s+\w+: .*\n)*?\s+STAMP_KEY: \$\{\{ secrets\.STAMP_KEY \}\}$/m.test(st);
        assert.equal(keyed, name !== 'fork', `${name}: ${st}`);
      }
    }
  });
});
