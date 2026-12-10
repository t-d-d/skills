// What every file in this repo must hold to: the repo is public, each skill
// is a folder another repo can copy, and the marketplace names real folders.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

// The private repo some of these skills were first written in. Its name is
// put together here so this file does not fail its own check.
const PRIVATE_NAME = new RegExp(['pod', 'stow'].join(''), 'i');

// Twelve digits standing alone are an AWS account id, bare or inside an ARN.
// AWS's documented example ids are allowed.
const ACCOUNT_ID = /(?<!\d)\d{12}(?!\d)/g;
const EXAMPLE_IDS = new Set(['123456789012', '111122223333', '444455556666']);

export function publicFindings(path, text) {
  const found = [];
  if (PRIVATE_NAME.test(path) || PRIVATE_NAME.test(text)) found.push(`${path}: names the private repo`);
  for (const id of text.match(ACCOUNT_ID) ?? []) {
    if (!EXAMPLE_IDS.has(id)) found.push(`${path}: holds an account id, ${id}`);
  }
  return found;
}

// A repo with a copy may be public and scan its files for references to
// another repo's issues: a `#` and four or more digits, or an issue or pull
// request path with as many. A copy stays the same as the file here, so no
// file under skills/ holds one. A `#` and digits followed by a letter, such
// as a hex colour, is not a reference.
const ISSUE_LIKE = /#\d{4,}(?![0-9A-Za-z])|\/(?:issues|pull)\/\d{4,}(?!\d)/g;

export function copyFindings(path, text) {
  return (text.match(ISSUE_LIKE) ?? []).map((found) => `${path}: reads as an issue number to a copy's scan, ${found}`);
}

const PINNED = /^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[0-9a-f]{40}\/.+/;

/** What is wrong with a skill's SKILL.md, given the folder it sits in. */
export function skillFindings(folder, text) {
  const front = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!front) return [`${folder}: SKILL.md has no front matter`];
  const found = [];
  const name = front[1].match(/^name:\s*(.+)$/m)?.[1].trim();
  if (name !== folder) found.push(`${folder}: its name is ${name}, not the folder's`);
  if (!/^description:\s*\S/m.test(front[1])) found.push(`${folder}: it has no description`);
  for (const [, url] of front[1].matchAll(/^\s+url:\s*"?([^"\n]+)"?\s*$/gm)) {
    if (!PINNED.test(url)) found.push(`${folder}: a credit is not pinned to a commit, ${url}`);
  }
  return found;
}

function repoFiles() {
  const listed = spawnSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  return [...new Set(listed.stdout.split('\0').filter(Boolean))];
}

const skillFolders = () => readdirSync(join(ROOT, 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

describe('the repo is public', () => {
  test('the check fails on the private repo name, in any case, and on an account id', () => {
    const name = ['Pod', 'Stow'].join('');
    const id = ['2109876', '54321'].join('');
    assert.notDeepEqual(publicFindings('README.md', `see ${name.toUpperCase()}`), []);
    assert.notDeepEqual(publicFindings(`skills/${name.toLowerCase()}/SKILL.md`, ''), []);
    assert.notDeepEqual(publicFindings('x.md', `arn:aws:iam::${id}:role/x`), []);
  });

  test('it passes AWS example ids and longer runs of digits', () => {
    assert.deepEqual(publicFindings('x.md', 'arn:aws:iam::123456789012:role/x'), []);
    assert.deepEqual(publicFindings('x.md', 'epoch ms 1761696000000'), []);
  });

  test('no file in the repo fails it', () => {
    const files = repoFiles();
    assert.ok(files.length > 0);
    assert.deepEqual(files.flatMap((path) => (existsSync(join(ROOT, path)) ? publicFindings(path, read(path)) : [])), []);
  });
});

describe('each skill is a folder a repo can copy', () => {
  test('the check fails on a missing front matter, a name that is not the folder, a missing description and an unpinned credit', () => {
    assert.notDeepEqual(skillFindings('a', '# A\n'), []);
    assert.notDeepEqual(skillFindings('a', '---\nname: b\ndescription: x\n---\n'), []);
    assert.notDeepEqual(skillFindings('a', '---\nname: a\n---\n'), []);
    const credit = (url) => `---\nname: a\ndescription: x\nmetadata:\n  credits:\n    - skill: a\n      url: "${url}"\n---\n`;
    assert.notDeepEqual(skillFindings('a', credit('https://github.com/o/r/blob/main/skills/a/SKILL.md')), []);
    assert.deepEqual(skillFindings('a', credit(`https://github.com/o/r/blob/${'0'.repeat(40)}/skills/a/SKILL.md`)), []);
  });

  test('every folder under skills/ holds a SKILL.md that passes it', () => {
    const folders = skillFolders();
    assert.ok(folders.length > 0);
    for (const folder of folders) {
      const path = `skills/${folder}/SKILL.md`;
      assert.ok(existsSync(join(ROOT, path)), `${path} exists`);
      assert.deepEqual(skillFindings(folder, read(path)), []);
    }
  });
});

describe('a copied file passes a public repo\'s scan for issue numbers', () => {
  test('the check fails on a hash and four digits and on an issue or pull request path, and passes a hex colour and a short number', () => {
    const number = ['71', '90'].join('');
    assert.notDeepEqual(copyFindings('skills/a/x.mjs', `tmp/#${number}>(deleted)`), []);
    assert.notDeepEqual(copyFindings('skills/a/SKILL.md', `see o/r/issues/${number}`), []);
    assert.notDeepEqual(copyFindings('skills/a/SKILL.md', `see o/r/pull/${number}.`), []);
    assert.deepEqual(copyFindings('skills/a/x.css', `color: #${number}ab; border: #0a0`), []);
    assert.deepEqual(copyFindings('skills/a/SKILL.md', 'Closes #719, and see issues/12'), []);
  });

  test('no file under skills/ fails it', () => {
    const files = repoFiles().filter((path) => path.startsWith('skills/') && existsSync(join(ROOT, path)));
    assert.ok(files.length > 0);
    assert.deepEqual(files.flatMap((path) => copyFindings(path, read(path))), []);
  });
});

describe('the marketplace installs skills from their own folders', () => {
  test('each entry takes the repo as its source and names skill folders that exist', () => {
    const { plugins } = JSON.parse(read('.claude-plugin/marketplace.json'));
    assert.ok(plugins.length > 0);
    for (const plugin of plugins) {
      assert.equal(plugin.source, './', `${plugin.name}: the source is the repo, so there is no second copy`);
      assert.equal(plugin.strict, false, `${plugin.name}: the entry is the manifest`);
      assert.ok(plugin.skills.length > 0, `${plugin.name}: names a skill`);
      for (const skill of plugin.skills) assert.ok(existsSync(join(ROOT, skill, 'SKILL.md')), `${plugin.name}: ${skill}/SKILL.md exists`);
    }
  });
});
