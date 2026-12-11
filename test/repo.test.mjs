// What every file in this repo must hold to: the repo is public, each skill
// is a folder another repo can copy, the marketplace names real folders, and
// this repo's own sessions run its skills by name from one text of each.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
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

const isLink = (path) => lstatSync(join(ROOT, path), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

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
    // A link's text is the path it points at. What it points at in the repo is scanned under its own path.
    const text = (path) => (isLink(path) ? readlinkSync(join(ROOT, path)) : existsSync(join(ROOT, path)) ? read(path) : null);
    assert.deepEqual(files.flatMap((path) => (text(path) === null ? [] : publicFindings(path, text(path)))), []);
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

// This repo's sessions run its skills by name from .claude/skills/. A skill
// whose closing section this repo fills is a wrapper: its own name and
// description, a command that prints the skill's text up to that section
// through a link in its folder, then this repo's section. A skill with no
// such section is a link to its folder. Either way the repo holds one text.
const WRAPPED = ['pre-push', 'pr-description', 'fetch-ticket'];
const LINKED = ['unslop', 'vendor-skills'];
const LOCAL = join(ROOT, '.claude', 'skills');

// The command keeps no `..` in its path: Claude Code refuses to run one
// that has, and the skill then fails to load.
export const wrapperCommand =
  "sed -n '/^## Running it here$/q; /^# /,$p' \"${CLAUDE_SKILL_DIR}/source.md\"";

const frontField = (text, field) => {
  const front = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
  return front.match(new RegExp(`^${field}:\\s*(.+)$`, 'm'))?.[1].trim().replace(/^"(.*)"$/, '$1');
};

/** What is wrong with a wrapper, given its text and the text of the skill it wraps. */
export function wrapperFindings(name, wrapper, skill) {
  const found = [];
  if (frontField(wrapper, 'name') !== name) found.push(`${name}: the wrapper's name is not ${name}`);
  if (frontField(wrapper, 'description') !== frontField(skill, 'description')) found.push(`${name}: the wrapper's description differs from its skill's`);
  if (frontField(wrapper, 'allowed-tools') !== 'Bash(sed -n:*)') found.push(`${name}: the wrapper does not allow its command`);
  if (!wrapper.split('\n').includes(`!\`${wrapperCommand}\``)) found.push(`${name}: the wrapper has no line running the command`);
  if (!/^## Running it here$/m.test(wrapper)) found.push(`${name}: the wrapper has no Running it here`);
  return found;
}

/** What is wrong with a link in .claude/skills/, given where it should point. */
function linkFindings(path, target) {
  if (!isLink(path)) return [`${path}: is not a link`];
  const found = [];
  if (readlinkSync(join(ROOT, path)) !== target) found.push(`${path}: points at ${readlinkSync(join(ROOT, path))}, not ${target}`);
  if (!existsSync(join(ROOT, path))) found.push(`${path}: its target is missing`);
  return found;
}

describe('a session here runs the repo\'s skills by name, from one text of each', () => {
  const skill = '---\nname: a\ndescription: "Do a."\n---\n\n# A\n\nStep.\n\n## Running it here\n\n- Template.\n';
  const wrapper = (description) =>
    `---\nname: a\ndescription: "${description}"\nallowed-tools: Bash(sed -n:*)\n---\n\n!\`${wrapperCommand}\`\n\n## Running it here\n\n- Ours.\n`;

  test('the check fails on a wrapper whose description differs from its skill\'s, or that lacks its command', () => {
    assert.deepEqual(wrapperFindings('a', wrapper('Do a.'), skill), []);
    assert.notDeepEqual(wrapperFindings('a', wrapper('Do b.'), skill), []);
    assert.notDeepEqual(wrapperFindings('a', wrapper('Do a.').replace(/^!.*$/m, ''), skill), []);
    assert.notDeepEqual(wrapperFindings('a', wrapper('Do a.').replace('allowed-tools: Bash(sed -n:*)\n', ''), skill), []);
  });

  for (const name of WRAPPED) {
    test(`the command prints ${name} from its first heading up to, and not including, its Running it here`, () => {
      const run = spawnSync('sh', ['-c', wrapperCommand], { encoding: 'utf8', env: { ...process.env, CLAUDE_SKILL_DIR: join(LOCAL, name) } });
      assert.equal(run.status, 0, run.stderr);
      const text = read(`skills/${name}/SKILL.md`);
      assert.equal(run.stdout, text.slice(text.indexOf('\n# ') + 1, text.indexOf('\n## Running it here\n') + 1));
    });
  }

  for (const name of WRAPPED) {
    test(`${name} is a wrapper whose link reaches its skill`, () => {
      const path = `.claude/skills/${name}/SKILL.md`;
      assert.ok(existsSync(join(ROOT, path)), `${path} exists`);
      assert.deepEqual(wrapperFindings(name, read(path), read(`skills/${name}/SKILL.md`)), []);
      assert.deepEqual(linkFindings(`.claude/skills/${name}/source.md`, `../../../skills/${name}/SKILL.md`), []);
    });
  }

  for (const name of LINKED) {
    test(`${name} is a link to its folder`, () => {
      assert.deepEqual(linkFindings(`.claude/skills/${name}`, `../../skills/${name}`), []);
      assert.ok(existsSync(join(LOCAL, name, 'SKILL.md')));
    });
  }

  test('every skill in .claude/skills/ holds a SKILL.md that passes the folder check', () => {
    for (const folder of readdirSync(LOCAL)) {
      assert.ok(existsSync(join(LOCAL, folder, 'SKILL.md')), `.claude/skills/${folder} is a folder with a SKILL.md`);
      assert.deepEqual(skillFindings(folder, readFileSync(join(LOCAL, folder, 'SKILL.md'), 'utf8')), []);
    }
  });
});
