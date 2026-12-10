import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// SKILL.md builds its index with a shell command that finds the repo root
// from the skill's own folder. This file sits beside the skill and goes
// wherever it is copied, so a repo's copy stays tested. It needs Node and
// bash, and nothing else.

const SKILL = join(dirname(fileURLToPath(import.meta.url)), 'SKILL.md');

/** The command in the skill's `` !`…` `` line, as the skill writes it. */
function indexCommand() {
  const lines = readFileSync(SKILL, 'utf-8').split('\n').filter((l) => l.startsWith('!`') && l.endsWith('`'));
  assert.equal(lines.length, 1, 'SKILL.md has one !`…` command line');
  return lines[0].slice(2, -1);
}

/** A repo at a path with a space, holding the skill and two constraint files. */
function makeRepo() {
  const repo = join(mkdtempSync(join(tmpdir(), 'constraints-')), 'My Code', 'repo');
  const files = {
    'docs/constraints/README.md': 'Relevance: the format, not a constraint\n',
    'docs/constraints/api.md': '# API\n\nRelevance: any change under src/api/\n',
    'docs/constraints/data.md': '# Data\n\nRelevance: a migration or schema change\n',
    '.claude/skills/constraints/SKILL.md': readFileSync(SKILL, 'utf-8'),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  return repo;
}

test('the index command prints one line per constraint file and leaves the working directory alone', () => {
  const repo = makeRepo();
  const start = mkdtempSync(join(tmpdir(), 'elsewhere-'));
  const script = `pwd\n${indexCommand()}\npwd\n`;
  const r = spawnSync('bash', ['-c', script], {
    cwd: start,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', CLAUDE_SKILL_DIR: join(repo, '.claude', 'skills', 'constraints') },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  const lines = r.stdout.trimEnd().split('\n');
  const before = lines.shift();
  const after = lines.pop();
  assert.equal(after, before, 'the shell is in the same folder after the command');
  assert.deepEqual(lines.sort(), [
    'docs/constraints/api.md:Relevance: any change under src/api/',
    'docs/constraints/data.md:Relevance: a migration or schema change',
  ]);
});

test('the index command says the catalogue is unreadable when it finds no constraint files', () => {
  const start = mkdtempSync(join(tmpdir(), 'elsewhere-'));
  const r = spawnSync('bash', ['-c', indexCommand()], {
    cwd: start,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', CLAUDE_SKILL_DIR: join(start, 'no such', 'a', 'b') },
  });
  assert.match(r.stdout, /catalogue empty or unreadable/);
});
