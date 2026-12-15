import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { lib } from './stamp.helpers.mjs';

// judgeRun and render: what run makes of a task it ran, and the lines it prints. Each case
// builds the facts of a run by hand: what gathering the run found. BLOCKED stops the task
// before it runs, and so do UNLISTED, LINKED and a helper that refused to start (REFUSED).
// After a run, the first of these that applies decides the outcome: FAILED, REFUSED (a
// refused read), UNSTABLE, CHANGED, DIFFERS (an output differs from the last commit, for run
// --write), NO OUTPUT, NO RESULT, else STAMPED.
// judgeRefusals: which of the refusals the reader found count, and how each is told.

const { judgeRun, render, buildTask, judgeRefusals, FORMAT } = await lib();

const task = (over = {}) => buildTask('t', { run: 'make', inputs: ['src/**'], outputs: ['out/**'], ...over });
const H = (c) => c.repeat(64);
const snap = (over = {}) => ({
  inputHash: H('a'),
  files: { 'src/a.txt': H('1') },
  tools: {},
  toolsFailed: [],
  outputs: { 'out/a.txt': H('2') },
  outputHash: H('o'),
  results: {},
  resultHash: null,
  ...over,
});
const none = (over = {}) => ({ reads: [], unplaced: [], writes: [], notes: [], ...over });
const ctx = (over = {}) => ({
  name: 't',
  task: task(),
  today: '2026-12-12',
  before: { snap: snap(), stamp: null },
  ...over,
});
// A run that passed enforced and stamps, unless a case says otherwise.
const facts = (over = {}) => ({
  exit: 0,
  seconds: 2.4,
  refusals: none(),
  after: snap(),
  differs: [],
  enforced: true,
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

  test('LINKED: an undeclared file has a second name', () => {
    assert.equal(code({ linked: ['lib/h.txt'] }), 'LINKED');
  });

  test('REFUSED: the helper refused to start the task', () => {
    assert.equal(code({ exit: 125, seconds: 0, refusedToStart: 'descriptor 0 reads the undeclared repo file s.txt' }), 'REFUSED');
  });

  test('FAILED: the task exited non-zero', () => {
    assert.equal(code({ exit: 3, seconds: 1 }), 'FAILED');
  });

  test('REFUSED: the kernel refused a read, though the task passed', () => {
    assert.equal(code(facts({ refusals: none({ reads: ['secret.txt'] }) })), 'REFUSED');
    assert.equal(code(facts({ refusals: none({ unplaced: ['x.txt (open)'] }) })), 'REFUSED');
  });

  test('UNSTABLE: its inputs changed during the run', () => {
    assert.equal(code(facts({ after: snap({ inputHash: H('b') }) })), 'UNSTABLE');
  });

  test('CHANGED: what was there before differs after', () => {
    assert.equal(code(facts({ differs: [{ what: 'changed', path: 'src/a.txt' }] })), 'CHANGED');
  });

  test('DIFFERS: an output differs from the last commit', () => {
    const r = judgeRun(facts({ offCommit: ['out/a.txt'] }), ctx());
    assert.equal(r.code, 'DIFFERS');
    assert.equal(r.stamp, null);
    assert.equal(code(facts({ offCommit: [] })), 'STAMPED');
    assert.equal(code(facts({ offCommit: null })), 'STAMPED', 'a plain run, or no commit yet, compares nothing');
  });

  test('NO OUTPUT: it declares outputs and git sees none', () => {
    assert.equal(code(facts({ after: snap({ outputs: {}, outputHash: H('e') }) })), 'NO OUTPUT');
  });

  test('NO RESULT: it declares results and git sees none it wrote', () => {
    const t = task({ results: ['rep/**'] });
    assert.equal(code(facts({ after: snap({ results: {}, resultHash: H('e') }) }), ctx({ task: t })), 'NO RESULT');
    assert.deepEqual(render(judgeRun(facts({ after: snap({ results: {}, resultHash: H('e') }) }), ctx({ task: t }))), [
      `NO RESULT t: the task passed, and wrote no file its "results" match that git sees. A file the repo's .gitignore files ignore cannot be a result. No stamp written.`,
    ]);
  });

  test('STAMPED: the stamp it writes', () => {
    const r = judgeRun(facts(), ctx());
    assert.equal(r.code, 'STAMPED');
    assert.deepEqual(r.stamp, {
      task: 't',
      format: FORMAT,
      inputHash: H('a'),
      enforced: true,
      passedAt: '2026-12-12',
      seconds: 2,
      run: 'make',
      tools: {},
      definition: task().definition,
      files: { 'src/a.txt': H('1').slice(0, 12) },
      outputHash: H('o'),
      outputs: { 'out/a.txt': H('2').slice(0, 12) },
    });
  });

  test('STAMPED: a refused write alone does not block the stamp', () => {
    assert.equal(code(facts({ refusals: none({ writes: ['lambda/__pycache__'] }) })), 'STAMPED');
  });

  test('STAMPED: an unenforced run of a task without outputs', () => {
    const t = task({ outputs: undefined });
    const r = judgeRun(facts({ refusals: null, enforced: false, after: snap({ outputs: {}, outputHash: null }) }), ctx({ task: t }));
    assert.equal(r.code, 'STAMPED');
    assert.equal(r.stamp.enforced, false);
    assert.equal(Object.hasOwn(r.stamp, 'untraceable'), false);
    assert.equal(Object.hasOwn(r.stamp, 'outputHash'), false);
  });

  test('every outcome but STAMPED writes no stamp', () => {
    assert.equal(judgeRun({ exit: 1, seconds: 0 }, ctx()).stamp, null);
    assert.equal(judgeRun(facts({ refusals: none({ reads: ['x'] }) }), ctx()).stamp, null);
  });
});

describe('judgeRun: where two outcomes apply, the earlier one wins', () => {
  test('BLOCKED over FAILED', () => {
    assert.equal(code({ blocked: [['gen', 'src/a.txt']], exit: 1, seconds: 0 }), 'BLOCKED');
  });

  test('UNLISTED over FAILED', () => {
    assert.equal(code({ unlisted: ['x'], exit: 1, seconds: 0 }), 'UNLISTED');
  });

  test('a helper that refused to start over FAILED', () => {
    assert.equal(code({ exit: 125, seconds: 0, refusedToStart: 'why' }), 'REFUSED');
  });

  test('FAILED over a refused read, which prints after it', () => {
    const r = judgeRun({ exit: 1, seconds: 0, refusals: none({ reads: ['secret.txt'] }) }, ctx());
    assert.equal(r.code, 'FAILED');
    const lines = render(r);
    assert.equal(lines[0], 'FAILED   t  (exit 1). No stamp written.');
    assert.match(lines.join('\n'), /^REFUSED  t: the task read files[^\n]*\n\s+refused reads \(1\):\n\s+secret\.txt$/m);
  });

  test('a refused read over UNSTABLE', () => {
    assert.equal(code(facts({ refusals: none({ reads: ['x'] }), after: snap({ inputHash: H('b') }) })), 'REFUSED');
  });

  test('UNSTABLE over CHANGED', () => {
    const r = judgeRun(facts({ after: snap({ inputHash: H('b') }), differs: [{ what: 'changed', path: 'src/a.txt' }] }), ctx());
    assert.equal(r.code, 'UNSTABLE');
  });

  test('CHANGED over DIFFERS', () => {
    assert.equal(code(facts({ differs: [{ what: 'changed', path: 'x' }], offCommit: ['out/a.txt'] })), 'CHANGED');
  });

  test('DIFFERS over NO OUTPUT', () => {
    assert.equal(code(facts({ offCommit: ['out/a.txt'], after: snap({ outputs: {}, outputHash: H('e') }) })), 'DIFFERS');
  });
});

describe('render: the lines run prints', () => {
  test('STAMPED, as the CLI tests expect it', () => {
    const lines = render(judgeRun(facts(), ctx()));
    assert.deepEqual(lines, ['STAMPED  t  (1 files, 1 outputs, enforced, 2s)']);
    assert.match(lines.join('\n'), /STAMPED\s+t\s+\(1 files/);
  });

  test('STAMPED, unenforced, with results: the stamp holds their hashes, and the line counts them', () => {
    const t = task({ outputs: undefined, results: ['rep/**'] });
    const r = judgeRun(facts({ refusals: null, enforced: false, after: snap({ outputs: {}, outputHash: null, results: { 'rep/a.json': H('3') }, resultHash: H('r') }) }), ctx({ task: t }));
    assert.equal(r.stamp.resultHash, H('r'));
    assert.deepEqual(r.stamp.results, { 'rep/a.json': H('3').slice(0, 12) });
    assert.ok(!Object.hasOwn(r.stamp, 'outputHash'));
    assert.deepEqual(render(r), ['STAMPED  t  (1 files, 1 results, unenforced, 2s)']);
  });

  test('STAMPED with a refused write: the note, the list, then the line', () => {
    const r = judgeRun(facts({ refusals: none({ writes: ['lambda/__pycache__'] }) }), ctx());
    assert.deepEqual(render(r), [
      'note: t: the kernel refused these writes, and the task went on. A "scratch" glob that names them would allow them.',
      '    refused writes (1):',
      '      lambda/__pycache__',
      'STAMPED  t  (1 files, 1 outputs, enforced, 2s)',
    ]);
    assert.equal(r.notes.length, 3, 'the notes print before the stamp is written');
  });

  test('REFUSED for a refused read: the reader\'s lines, with the discover hint', () => {
    const lines = render(judgeRun(facts({ refusals: none({ reads: ['secret.txt'] }) }), ctx()));
    assert.equal(lines[0], 'REFUSED  t: the task read files its globs do not declare, and the kernel refused them. No stamp written.');
    assert.match(lines.join('\n'), /"stamp discover t"/);
  });

  test('REFUSED for a helper that refused to start names the reason', () => {
    assert.deepEqual(render(judgeRun({ exit: 125, seconds: 0, refusedToStart: 'descriptor 0 reads the undeclared repo file s.txt; run the task with it elsewhere' }, ctx())), [
      'REFUSED  t: descriptor 0 reads the undeclared repo file s.txt; run the task with it elsewhere. Not run, and no stamp written.',
    ]);
  });

  test('DIFFERS names the task, says what to do, and lists the paths', () => {
    assert.deepEqual(render(judgeRun(facts({ offCommit: ['out/a.txt'] }), ctx())), [
      'DIFFERS  t  (no stamp written)',
      '    the outputs differ from what a checkout of the last commit writes. Commit what the task writes and run again. If they still differ, the task does not write the same bytes on each machine, or .gitattributes changes them on checkout.',
      '    outputs (1):',
      '      out/a.txt',
    ]);
  });

  test('LINKED names the files', () => {
    assert.deepEqual(render(judgeRun({ linked: ['lib/h.txt'] }, ctx())), [
      'LINKED   t: these files have a second name, which the task could read unseen. Declare them, or remove the other name. Not run, and no stamp written.',
      '    files (1):',
      '      lib/h.txt',
    ]);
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

describe('judgeRefusals: what counts, and how a refused write is told', () => {
  const ROOT = '/work/repo';
  const policy = (rules) => ({ root: ROOT, rules: [{ path: '/', rights: ['READ_DIR'] }, ...rules] });
  const refusals = (over = {}) => ({ reads: [], writes: [], outside: [], outsideFolders: [], unplaced: [], ...over });
  const judge = (t, rules, r, exists = () => false) => judgeRefusals('t', t, policy(rules), refusals(r), exists);

  test('a refused read of a file the policy lets the task read is dropped: its modes denied it, as a mode of 000 does', () => {
    const r = judge(task(), [{ path: 'src/a.txt', rights: ['READ_FILE', 'EXECUTE'] }, { path: 'lib', rights: ['READ_FILE', 'READ_DIR'] }], { reads: ['src/a.txt', 'lib/x.js', 'secret.txt'] });
    assert.deepEqual(r.reads, ['secret.txt']);
  });

  test('a refused write under a folder the task may write in is dropped: a rename across file systems, which a program then copies', () => {
    const r = judge(task({ scratch: ['tmp/**'] }), [{ path: 'tmp', rights: ['ALL'] }], { writes: ['tmp/x', 'src/new'], outside: ['/dev/shm/x'] });
    assert.deepEqual(r.writes, ['src/new']);
    assert.deepEqual(r.notes, []);
  });

  test('a refused write under .git or .stamps is told apart, with no advice to add a scratch glob', () => {
    const r = judge(task(), [{ path: '.git', rights: ['READ_FILE', 'EXECUTE', 'READ_DIR'] }], { writes: ['.git/index.lock', '.stamps/t.json'] });
    assert.deepEqual(r.writes, []);
    assert.deepEqual(r.notes, [
      'note: t: an enforced task may not write under .git or .stamps, and the kernel refused these writes there.',
      '    refused writes (2):',
      '      .git/index.lock',
      '      .stamps/t.json',
    ]);
  });

  test('a refused removal of a folder a P/** glob names says to empty it with find', () => {
    const r = judge(task({ outputs: ['dist/**'] }), [{ path: 'dist', rights: ['ALL'] }], { writes: ['dist'] });
    assert.deepEqual(r.writes, []);
    assert.deepEqual(r.notes, ['t: the task tried to remove or rename the folder dist, which its "outputs" names. An enforced task may empty such a folder and may not remove it. Change "rm -rf dist" to "find dist -mindepth 1 -delete".']);
  });

  test('a refused removal or replacement of a results file says to put it in a folder the task owns', () => {
    const r = judge(task({ outputs: undefined, results: ['result.json'] }), [{ path: 'result.json', rights: ['ALL_FILE'] }], { writes: ['result.json'] });
    assert.deepEqual(r.writes, []);
    assert.match(r.notes[0], /^t: the task tried to remove or replace result\.json, which its "results" names\. .*"results": \["out\/\*\*"\] in place of "results": \["out\/result\.json"\]\.$/);
  });

  test('a refused removal of a folder "results" names says to empty it with find', () => {
    const r = judge(task({ outputs: undefined, results: ['rep/**'] }), [{ path: 'rep', rights: ['ALL'] }], { writes: ['rep'] });
    assert.deepEqual(r.notes, ['t: the task tried to remove or rename the folder rep, which its "results" names. An enforced task may empty such a folder and may not remove it. Change "rm -rf rep" to "find rep -mindepth 1 -delete".']);
  });

  test('a new folder directly in a folder above the repo gives the mkdir -p line, and a new file names the limit', () => {
    const r = judge(task(), [], { outside: ['/work/cache', '/work/new.txt', '/work/there', '/etc/x/y'], outsideFolders: ['/work/cache'] }, (p) => p === '/work/there');
    assert.deepEqual(r.notes, [
      't: the task tried to make the folder /work/cache, directly in a folder above the repo, where an enforced task may not make a new entry. Run "mkdir -p /work/cache" before "stamp run".',
      't: the task tried to make /work/new.txt, directly in a folder above the repo, where an enforced task may not make a new entry. Have it write under $TMPDIR, or in a folder made before "stamp run".',
    ]);
  });
});
