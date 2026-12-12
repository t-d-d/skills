import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { lib } from './stamp.helpers.mjs';

// plan and verdict: what run does with a task, and what check and list say about it. Each row
// gives a task, its state and the command's context, and the answer. The task, state and
// context are the parts the functions read: a task's "local", "ci" and "untraceable", the
// stamp's runner, trace and "untraceable", whether its outputs are vouched for, the runner
// named, and the flags.

const task = (over = {}) => ({ local: 'require', ci: 'confirm', untraceable: false, ...over });
const defer = (over = {}) => task({ local: 'defer', ...over });
const st = (state, stamp = {}, vouched = true) => ({ state, stamp: state === 'missing' ? null : { runner: 'local', traced: true, ...stamp }, vouched });
const ctx = (over = {}) => ({ runner: 'local', named: false, force: false, canTrace: true, ...over });
const ci = (over = {}) => ctx({ runner: 'ci', ...over });

const RUN = { run: { trace: true, confirm: false } };
const CONFIRM = { run: { trace: true, confirm: true } };

describe('plan: what run does with a task', async () => {
  const { plan } = await lib();
  // [row of the table, task, state, context, answer]
  const rows = [
    ['missing, local runner, defer, vouched, not named: DEFERRED', defer(), st('missing'), ctx(), { skip: 'DEFERRED' }],
    ['stale, local runner, defer, vouched, not named: DEFERRED', defer(), st('stale', { traced: false }), ctx(), { skip: 'DEFERRED' }],
    ['missing, defer, an output not vouched for: run', defer(), st('missing', {}, false), ctx(), RUN],
    ['stale, defer, named: run', defer(), st('stale'), ctx({ named: true }), RUN],
    ['missing, defer, a runner named: run', defer(), st('missing'), ci(), RUN],
    ['stale, require: run', task(), st('stale'), ctx(), RUN],
    ['missing, cannot trace: run untraced', task(), st('missing'), ctx({ canTrace: false }), { run: { trace: false, confirm: false } }],
    ['missing, untraceable: run untraced', task({ untraceable: true }), st('missing'), ctx(), { run: { trace: false, confirm: false } }],
    ['altered, defer, not named: run', defer(), st('altered'), ctx(), RUN],
    ['altered, a runner named, another runner wrote it: run, keep outputs', task(), st('altered'), ci(), RUN],
    ['fresh, local runner, defer, not named, force: DEFERRED', defer(), st('fresh'), ctx({ force: true }), { skip: 'DEFERRED' }],
    ['fresh, local runner, defer, not named, untraced and can trace: DEFERRED', defer(), st('fresh', { traced: false }), ctx(), { skip: 'DEFERRED' }],
    ['fresh, local runner, defer, not named, traced: fresh', defer(), st('fresh'), ctx(), { skip: 'fresh' }],
    ['fresh, not foreign, traced: fresh', task(), st('fresh'), ctx(), { skip: 'fresh' }],
    ['fresh, not foreign, untraced and cannot trace: fresh', task(), st('fresh', { traced: false }), ctx({ canTrace: false }), { skip: 'fresh' }],
    ['fresh, not foreign, untraceable and untraced: fresh', task({ untraceable: true }), st('fresh', { traced: false }), ctx(), { skip: 'fresh' }],
    ['fresh, a runner named, its own stamp: fresh', task(), st('fresh', { runner: 'ci' }), ci(), { skip: 'fresh' }],
    ['fresh, not foreign, untraced and can trace: run', task(), st('fresh', { traced: false }), ctx(), RUN],
    ['fresh, not foreign, force: run', task(), st('fresh'), ctx({ force: true }), RUN],
    ['fresh, defer, named, untraced: run', defer(), st('fresh', { traced: false }), ctx({ named: true }), RUN],
    ['fresh, foreign, ci trust, traced: trust', task({ ci: 'trust' }), st('fresh'), ci(), { skip: 'trust' }],
    ['fresh, foreign, ci trust, untraced and cannot trace: trust', task({ ci: 'trust' }), st('fresh', { traced: false }), ci({ canTrace: false }), { skip: 'trust' }],
    ['fresh, foreign, ci trust, untraced and can trace: run, confirm', task({ ci: 'trust' }), st('fresh', { traced: false }), ci(), CONFIRM],
    ['fresh, foreign, ci trust, force: run, confirm', task({ ci: 'trust' }), st('fresh'), ci({ force: true }), CONFIRM],
    ['fresh, foreign, ci confirm: run, confirm', task(), st('fresh'), ci(), CONFIRM],
    ['fresh, foreign, ci confirm, defer: run, confirm', defer(), st('fresh'), ci(), CONFIRM],
    ['fresh, foreign, ci rebuild: run, keep outputs', task({ ci: 'rebuild' }), st('fresh'), ci(), RUN],
  ];
  for (const [name, t, s, c, want] of rows) test(name, () => assert.deepEqual(plan(t, s, c), want));
});

describe('verdict: what check and list say about a task', async () => {
  const { verdict } = await lib();
  const vctx = (over = {}) => ({ runner: 'local', requireTraced: false, requireRunner: null, ...over });
  const rows = [
    ['fresh and traced', task(), st('fresh'), vctx({ requireTraced: true }), { code: 'fresh', ok: true }],
    ['fresh and untraced, no flag', task(), st('fresh', { traced: false }), vctx(), { code: 'fresh', ok: true }],
    ['fresh and untraced, --require-traced: UNTRACED', task(), st('fresh', { traced: false }), vctx({ requireTraced: true }), { code: 'UNTRACED', ok: false }],
    ['fresh, untraceable and untraced, --require-traced', task({ untraceable: true }), st('fresh', { traced: false, untraceable: true }), vctx({ requireTraced: true }), { code: 'fresh', ok: true }],
    ['fresh, untraceable, a stamp that does not say so, --require-traced: UNTRACED', task({ untraceable: true }), st('fresh', { traced: false }), vctx({ requireTraced: true }), { code: 'UNTRACED', ok: false }],
    ['fresh, defer, untraced, no runner named, --require-traced: DEFERRED', defer(), st('fresh', { traced: false }), vctx({ requireTraced: true }), { code: 'DEFERRED', ok: true }],
    ['fresh, defer, untraced, a runner named, --require-traced: UNTRACED', defer(), st('fresh', { traced: false }), vctx({ runner: 'ci', requireTraced: true }), { code: 'UNTRACED', ok: false }],
    ['fresh, defer, untraced, no flag', defer(), st('fresh', { traced: false }), vctx(), { code: 'fresh', ok: true }],
    ['fresh, --require-runner, that runner wrote it: fresh', task(), st('fresh', { runner: 'ci' }), vctx({ requireRunner: 'ci' }), { code: 'fresh', ok: true }],
    ['fresh, --require-runner, another runner wrote it: UNTRUSTED', task(), st('fresh'), vctx({ requireRunner: 'ci' }), { code: 'UNTRUSTED', ok: false }],
    ['fresh, --require-runner, ci trust, another runner wrote it: fresh', task({ ci: 'trust' }), st('fresh'), vctx({ requireRunner: 'ci' }), { code: 'fresh', ok: true }],
    ['fresh, untraced and another runner, --require-traced: UNTRACED first', task(), st('fresh', { traced: false }), vctx({ requireTraced: true, requireRunner: 'ci' }), { code: 'UNTRACED', ok: false }],
    ['fresh, defer, untraced, another runner, no runner named, --require-traced: UNTRUSTED', defer(), st('fresh', { traced: false }), vctx({ requireTraced: true, requireRunner: 'ci' }), { code: 'UNTRUSTED', ok: false }],
    ['unreadable', defer(), { state: 'unreadable', stamp: null }, vctx(), { code: 'UNREADABLE', ok: false }],
    ['altered, defer', defer(), st('altered'), vctx(), { code: 'ALTERED', ok: false }],
    ['missing, defer, vouched, no runner named: DEFERRED', defer(), st('missing'), vctx(), { code: 'DEFERRED', ok: true }],
    ['stale, defer, vouched, no runner named: DEFERRED', defer(), st('stale'), vctx(), { code: 'DEFERRED', ok: true }],
    ['stale, defer, an output not vouched for: UNVOUCHED', defer(), st('stale', {}, false), vctx(), { code: 'UNVOUCHED', ok: false }],
    ['missing, defer, a runner named: MISSING', defer(), st('missing'), vctx({ runner: 'ci' }), { code: 'MISSING', ok: false }],
    ['stale, require: STALE', task(), st('stale'), vctx(), { code: 'STALE', ok: false }],
    ['missing, require: MISSING', task(), st('missing'), vctx(), { code: 'MISSING', ok: false }],
  ];
  for (const [name, t, s, c, want] of rows) test(name, () => assert.deepEqual(verdict(t, s, c), want));
});
