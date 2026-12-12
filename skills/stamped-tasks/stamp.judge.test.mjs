import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { lib } from './stamp.helpers.mjs';

// judgeRun and render: what run makes of a task it ran, and the lines it prints. Each case
// builds the facts of a run by hand: what gathering the run found. BLOCKED stops the task
// before it runs, and wins over any other. After a run, the first of these that applies
// decides the outcome: UNLISTED, FAILED, UNTRACED, refused (UNFOLLOWED or CHANGED), UNSTABLE,
// CHANGED (differs), UNCOVERED, DIFFERS (only when confirming), NO OUTPUT, else STAMPED.

const { judgeRun, render, buildTask, FORMAT } = await lib();

const task = (over = {}) => buildTask('t', { run: 'make', inputs: ['src/**'], outputs: ['out/**'], ...over });
const H = (c) => c.repeat(64);
const snap = (over = {}) => ({
  inputHash: H('a'),
  files: { 'src/a.txt': H('1') },
  tools: {},
  toolsFailed: [],
  outputs: { 'out/a.txt': H('2') },
  outputHash: H('o'),
  ...over,
});
const trace = (reads = ['src/a.txt'], probes = []) => ({ reads: new Set(reads), probes: new Set(probes) });
const ctx = (over = {}) => ({
  name: 't',
  task: task(),
  strict: false,
  confirm: false,
  runner: 'local',
  today: '2026-12-12',
  before: { snap: snap(), stamp: null },
  ...over,
});
// A run that passed under a trace and stamps, unless a case says otherwise.
const facts = (over = {}) => ({
  exit: 0,
  seconds: 2.4,
  after: snap(),
  differs: [],
  trace: trace(),
  made: [],
  unwritten: [],
  result: null,
  lost: null,
  ...over,
});
const code = (f, c = ctx()) => judgeRun(f, c).code;

describe('judgeRun: one case per outcome, in order', () => {
  test('BLOCKED: its inputs hold outputs of a task that got no stamp', () => {
    const r = judgeRun({ blocked: [['gen', 'src/a.txt']] }, ctx());
    assert.equal(r.code, 'BLOCKED');
    assert.equal(r.stamp, null);
  });

  test('UNLISTED: a folder could not be listed', () => {
    assert.equal(code({ unlisted: ['src/locked'] }), 'UNLISTED');
  });

  test('FAILED: the task exited non-zero', () => {
    assert.equal(code({ exit: 3, seconds: 1 }), 'FAILED');
  });

  test('UNTRACED: the trace could not be read', () => {
    assert.equal(code({ exit: 0, seconds: 1, untraced: 'ENOENT' }), 'UNTRACED');
  });

  test('UNFOLLOWED: the task changed what its paths lead to', () => {
    assert.equal(code({ exit: 0, seconds: 1, refused: { why: 'remounted', path: null, call: 'mount' } }), 'UNFOLLOWED');
  });

  test('UNFOLLOWED: the trace does not show where a path leads', () => {
    assert.equal(code({ exit: 0, seconds: 1, refused: { why: 'unfollowed', path: 'x', call: 'open' } }), 'UNFOLLOWED');
  });

  test('CHANGED (refused): the task removed a file that was there before', () => {
    assert.equal(code({ exit: 0, seconds: 1, refused: { why: 'removed', path: 'src/a.txt', call: 'unlink' } }), 'CHANGED');
  });

  test('UNSTABLE: its inputs changed during the run', () => {
    assert.equal(code(facts({ after: snap({ inputHash: H('b') }) })), 'UNSTABLE');
  });

  test('CHANGED: what was there before differs after, with no call that shows it', () => {
    assert.equal(code(facts({ differs: [{ what: 'changed', path: 'src/a.txt' }] })), 'CHANGED');
  });

  test('UNCOVERED: it read a file no glob declares', () => {
    assert.equal(code(facts({ trace: trace(['src/a.txt', 'secret.cfg']) })), 'UNCOVERED');
  });

  test('UNCOVERED: it made a file no glob names', () => {
    assert.equal(code(facts({ made: ['gen/a.txt'] })), 'UNCOVERED');
  });

  test('UNCOVERED: a probe blocks the stamp only under --strict', () => {
    assert.equal(code(facts({ trace: trace(['src/a.txt'], ['nope.cfg']) })), 'STAMPED');
    assert.equal(code(facts({ trace: trace(['src/a.txt'], ['nope.cfg']) }), ctx({ strict: true })), 'UNCOVERED');
  });

  test('DIFFERS: confirming, its outputs differ from the stamped ones', () => {
    const before = { snap: snap(), stamp: { runner: 'ci', outputHash: H('p'), outputs: { 'out/a.txt': H('3').slice(0, 12) } } };
    assert.equal(code(facts(), ctx({ confirm: true, before })), 'DIFFERS');
    assert.equal(code(facts(), ctx({ confirm: false, before })), 'STAMPED');
  });

  test('NO OUTPUT: it declares outputs and git sees none', () => {
    assert.equal(code(facts({ after: snap({ outputs: {}, outputHash: H('e') }) })), 'NO OUTPUT');
  });

  test('STAMPED: the stamp it writes', () => {
    const r = judgeRun(facts({ result: { ok: true } }), ctx());
    assert.equal(r.code, 'STAMPED');
    assert.deepEqual(r.stamp, {
      task: 't',
      format: FORMAT,
      inputHash: H('a'),
      traced: true,
      runner: 'local',
      passedAt: '2026-12-12',
      seconds: 2,
      run: 'make',
      tools: {},
      definition: task().definition,
      result: { ok: true },
      files: { 'src/a.txt': H('1').slice(0, 12) },
      outputHash: H('o'),
      outputs: { 'out/a.txt': H('2').slice(0, 12) },
    });
  });

  test('STAMPED: an untraced run of a task without outputs, marked untraceable', () => {
    const t = task({ outputs: undefined, untraceable: true });
    const r = judgeRun(facts({ trace: null, after: snap({ outputs: {}, outputHash: null }) }), ctx({ task: t, runner: 'ci' }));
    assert.equal(r.code, 'STAMPED');
    assert.equal(r.stamp.traced, false);
    assert.equal(r.stamp.untraceable, true);
    assert.equal(r.stamp.runner, 'ci');
    assert.equal(Object.hasOwn(r.stamp, 'outputHash'), false);
  });

  test('every outcome but STAMPED writes no stamp', () => {
    assert.equal(judgeRun({ exit: 1, seconds: 0 }, ctx()).stamp, null);
    assert.equal(judgeRun(facts({ made: ['gen/a.txt'] }), ctx()).stamp, null);
  });
});

describe('judgeRun: where two outcomes apply, the earlier one wins', () => {
  test('BLOCKED over FAILED', () => {
    assert.equal(code({ blocked: [['gen', 'src/a.txt']], exit: 1, seconds: 0 }), 'BLOCKED');
  });

  test('UNLISTED over FAILED', () => {
    assert.equal(code({ unlisted: ['x'], exit: 1, seconds: 0 }), 'UNLISTED');
  });

  test('FAILED over UNTRACED', () => {
    assert.equal(code({ exit: 1, seconds: 0, untraced: 'ENOENT' }), 'FAILED');
  });

  test('UNTRACED over refused', () => {
    assert.equal(code({ exit: 0, seconds: 0, untraced: 'ENOENT', refused: { why: 'removed', path: 'a', call: 'unlink' } }), 'UNTRACED');
  });

  test('refused over UNSTABLE', () => {
    assert.equal(code(facts({ refused: { why: 'removed', path: 'a', call: 'unlink' }, after: snap({ inputHash: H('b') }) })), 'CHANGED');
  });

  test('UNSTABLE over CHANGED', () => {
    const r = judgeRun(facts({ after: snap({ inputHash: H('b') }), differs: [{ what: 'changed', path: 'src/a.txt' }] }), ctx());
    assert.equal(r.code, 'UNSTABLE');
  });

  test('CHANGED over UNCOVERED', () => {
    assert.equal(code(facts({ differs: [{ what: 'changed', path: 'x' }], made: ['gen/a.txt'] })), 'CHANGED');
  });

  test('UNCOVERED over DIFFERS', () => {
    const before = { snap: snap(), stamp: { runner: 'ci', outputHash: H('p'), outputs: {} } };
    assert.equal(code(facts({ made: ['gen/a.txt'] }), ctx({ confirm: true, before })), 'UNCOVERED');
  });

  test('DIFFERS over NO OUTPUT', () => {
    const before = { snap: snap(), stamp: { runner: 'ci', outputHash: H('p'), outputs: {} } };
    assert.equal(code(facts({ after: snap({ outputs: {}, outputHash: H('e') }) }), ctx({ confirm: true, before })), 'DIFFERS');
  });

  test('an untraced run is never UNCOVERED', () => {
    assert.equal(code(facts({ trace: null, made: ['gen/a.txt'] })), 'STAMPED');
  });
});

describe('render: the lines run prints', () => {
  test('STAMPED, as the CLI tests expect it', () => {
    const lines = render(judgeRun(facts(), ctx()));
    assert.deepEqual(lines, ['STAMPED  t  (1 files, 1 outputs, traced, 2s)']);
    assert.match(lines.join('\n'), /STAMPED\s+t\s+\(1 files/);
  });

  test('STAMPED, untraced, with a result it did not write', () => {
    const t = task({ outputs: undefined, untraceable: true, result: 'r.json' });
    const r = judgeRun(facts({ trace: null, after: snap({ outputs: {}, outputHash: null }), lost: 'the run did not write it' }), ctx({ task: t }));
    assert.deepEqual(render(r), [
      'STAMPED  t  (1 files, untraced, as its config says it cannot be traced, 2s)',
      'note: t names "r.json" as its "result", and the run did not write it. The stamp holds null.',
    ]);
  });

  test('UNCOVERED, as the CLI tests expect it: the list, then the line', () => {
    const lines = render(judgeRun(facts({ made: ['gen/a.txt'] }), ctx()));
    assert.deepEqual(lines, [
      '    MADE BUT NOT DECLARED: add to "outputs" where the repo commits them, or to "scratch", or have git ignore them (1):',
      '      gen/a.txt',
      'UNCOVERED t: the task passed, and its globs do not cover what it read and made. No stamp written.',
    ]);
    assert.match(lines.join('\n'), /MADE BUT NOT DECLARED[^\n]*\n\s+gen\/a\.txt\n/);
    assert.match(lines.join('\n'), /^UNCOVERED t/m);
  });

  test('a list longer than its limit is cut', () => {
    const made = Array.from({ length: 17 }, (_, i) => `gen/${String(i).padStart(2, '0')}`);
    const lines = render(judgeRun(facts({ made }), ctx()));
    assert.equal(lines.length, 1 + 15 + 1 + 1);
    assert.equal(lines[16], '      ... and 2 more');
  });

  test('BLOCKED names the tasks and the inputs', () => {
    assert.deepEqual(render(judgeRun({ blocked: [['gen', 'src/a.txt'], ['gen', 'src/b.txt']] }, ctx())), [
      'BLOCKED  t: its inputs hold outputs of gen, which got no stamp in this run. Not run, and no stamp written.',
      '    inputs (2):',
      '      src/a.txt',
      '      src/b.txt',
    ]);
  });

  test('FAILED gives the exit code', () => {
    assert.deepEqual(render(judgeRun({ exit: 3, seconds: 1 }, ctx())), ['FAILED   t  (exit 3). No stamp written.']);
  });
});
