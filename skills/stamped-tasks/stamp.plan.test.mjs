import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { lib } from './stamp.helpers.mjs';

// plan and verdict: what run does with a task, and what check and list say about it. Each row
// gives a task's state and the command's context, and the answer. The state is the parts the
// functions read: the state of the stamp in .stamps and whether it is enforced, and the state of
// the stamp this machine remembers and whether it is enforced.

// A state: the stamp in .stamps, then the local one, each as [state, enforced].
const st = ([state, enforced = true], [local, localEnforced = true] = ['missing']) => ({
  state,
  stamp: state === 'missing' || state === 'unreadable' ? null : { enforced },
  local: { state: local, stamp: local === 'missing' ? null : { enforced: localEnforced } },
});
const ctx = (over = {}) => ({ write: false, force: false, canEnforce: true, ...over });

const RUN = { run: { enforce: true } };
const FRESH = { skip: 'fresh' };
const COPY = { copy: true };

describe('plan: what run does with a task', async () => {
  const { plan } = await lib();
  // [row of the table, state, context, answer]
  const rows = [
    ['plain, fresh and enforced in .stamps: fresh', st(['fresh']), ctx(), FRESH],
    ['plain, fresh and unenforced in .stamps, none here: run', st(['fresh', false]), ctx(), RUN],
    ['plain, missing in .stamps, fresh here: fresh', st(['missing'], ['fresh']), ctx(), FRESH],
    ['plain, stale in .stamps, fresh and unenforced here: fresh', st(['stale'], ['fresh', false]), ctx(), FRESH],
    ['plain, altered in .stamps, fresh here: fresh', st(['altered'], ['fresh']), ctx(), FRESH],
    ['plain, missing in both: run', st(['missing']), ctx(), RUN],
    ['plain, stale in both: run', st(['stale'], ['stale']), ctx(), RUN],
    ['plain, unreadable in .stamps, none here: run', st(['unreadable']), ctx(), RUN],
    ['plain, missing, cannot enforce: run unenforced', st(['missing']), ctx({ canEnforce: false }), { run: { enforce: false } }],
    ['plain, fresh in .stamps, force: run', st(['fresh']), ctx({ force: true }), RUN],
    ['plain, fresh here, force: run', st(['missing'], ['fresh']), ctx({ force: true }), RUN],
    ['write, fresh and enforced in .stamps: fresh', st(['fresh']), ctx({ write: true }), FRESH],
    ['write, fresh and enforced in .stamps, force: run', st(['fresh']), ctx({ write: true, force: true }), RUN],
    ['write, fresh and unenforced in .stamps, none here: run', st(['fresh', false]), ctx({ write: true }), RUN],
    ['write, missing in .stamps, fresh and enforced here: copy', st(['missing'], ['fresh']), ctx({ write: true }), COPY],
    ['write, fresh and unenforced in .stamps, fresh and enforced here: copy', st(['fresh', false], ['fresh']), ctx({ write: true }), COPY],
    ['write, stale in .stamps, fresh and unenforced here: run', st(['stale'], ['fresh', false]), ctx({ write: true }), RUN],
    ['write, missing in .stamps, stale here: run', st(['missing'], ['stale']), ctx({ write: true }), RUN],
    ['write, missing in .stamps, fresh and enforced here, force: run', st(['missing'], ['fresh']), ctx({ write: true, force: true }), RUN],
  ];
  for (const [name, s, c, want] of rows) test(name, () => assert.deepEqual(plan(s, c), want));
});

describe('verdict: what check and list say about a task', async () => {
  const { verdict } = await lib();
  const rows = [
    ['fresh and enforced in .stamps', st(['fresh']), { code: 'fresh', ok: true }],
    ['fresh and enforced in .stamps, and fresh here', st(['fresh'], ['fresh']), { code: 'fresh', ok: true }],
    ['fresh and unenforced in .stamps, none here: UNENFORCED', st(['fresh', false]), { code: 'UNENFORCED', ok: false }],
    ['fresh and unenforced in .stamps, fresh here: fresh (here)', st(['fresh', false], ['fresh']), { code: 'fresh (here)', ok: true }],
    ['missing in .stamps, fresh and unenforced here: fresh (here)', st(['missing'], ['fresh', false]), { code: 'fresh (here)', ok: true }],
    ['stale in .stamps, fresh here: fresh (here)', st(['stale'], ['fresh']), { code: 'fresh (here)', ok: true }],
    ['unreadable in .stamps, none here: UNREADABLE', st(['unreadable']), { code: 'UNREADABLE', ok: false }],
    ['unreadable in .stamps, fresh here: UNREADABLE', st(['unreadable'], ['fresh']), { code: 'UNREADABLE', ok: false }],
    ['stale in .stamps, altered here: ALTERED', st(['stale'], ['altered']), { code: 'ALTERED', ok: false }],
    ['altered in .stamps, stale here: ALTERED', st(['altered'], ['stale']), { code: 'ALTERED', ok: false }],
    ['stale in both: STALE', st(['stale'], ['stale']), { code: 'STALE', ok: false }],
    ['missing in both: MISSING', st(['missing']), { code: 'MISSING', ok: false }],
    ['missing in .stamps, altered here: ALTERED', st(['missing'], ['altered']), { code: 'ALTERED', ok: false }],
  ];
  for (const [name, s, want] of rows) {
    test(name, () => {
      const { shown, ...got } = verdict(s);
      assert.deepEqual(got, want);
    });
  }

  test('the stamp that says why is the one in .stamps, or the local one where .stamps has none', () => {
    const missing = st(['missing'], ['stale']);
    assert.equal(verdict(missing).shown, missing.local);
    assert.equal(verdict(missing).code, 'STALE');
    const stale = st(['stale'], ['stale']);
    assert.equal(verdict(stale).shown, stale);
    const altered = st(['stale'], ['altered']);
    assert.equal(verdict(altered).shown, altered.local);
    const here = st(['stale'], ['fresh']);
    assert.equal(verdict(here).shown, here.local);
  });
});
