# skills

Skills to copy into a repo. Each one describes a way of working: how to write a pull request description, how to cut filler from prose, how to keep a slow test's result, or a slow build's output, in git.

A repo copies the skills it wants into its own `.claude/skills/`, fits them, and keeps a credit that pins the commit it copied. A copy loads nothing from here at run time. There is no plugin to install and no hook to run, so a fork or a clone has every skill the repo uses.

**Status: starting.** `vendor-skills`, `unslop`, `pr-description`, `fetch-ticket`, `stamped-tasks`, `writing-for-agents`, `constraints` and `pre-push` are here. [What moves here](#what-moves-here) lists the skills that follow.

## What belongs here

- A skill that describes a way of working, and reads the same in any repo, belongs here.
- A hook, or anything else that has to run in a session, is a plugin. Those are in [t-d-d/claude-plugins](https://github.com/t-d-d/claude-plugins).
- A skill that one tool owns stays with that tool. The checklist [governor](https://github.com/t-d-d/gh-governor)'s review reads is governor's.

## Layout

- `skills/<name>/SKILL.md` is the skill. A script the skill runs sits beside it, with its test. So does a `README.md`, where the skill has one. `skills/unslop/` and `skills/writing-for-agents/` are copies of other authors' skills, each with a `credits` block.
- `.claude/skills/` is what this repo's own sessions run by name. A skill whose "Running it here" this repo fills has a wrapper there: the skill's name and description, a command that prints the skill's text from `skills/` as it loads, then this repo's own closing section. `unslop` and `vendor-skills` are links to their folders. Either way the repo holds one text of each skill. `.claude/skills/pr-review/` is a copy of governor's example checklist, which governor's review reads.
- `.claude-plugin/marketplace.json` has one entry, for `vendor-skills`, so a person can install that one skill on their claude.ai account. The entry points at the skill's folder here, so there is one copy of it.

## Copying a skill

The [`vendor-skills`](skills/vendor-skills/SKILL.md) skill holds the procedures. A session follows them by hand. None is scripted.

- **Copy a skill:** copy its folder, credit it in the front matter with the commit it came from, and fit it to the repo with as few changes as the repo needs.
- **Edit a copy:** a change any repo would want goes upstream. A copy whose comment above `credits:` names another procedure is edited by that procedure.
- **Update a copy:** read the entries added to the skill's change log since the pin, apply each oldest first, and move the pin. Leave a copy whose comment names another procedure.
- **Send a change upstream:** raise an issue on the upstream repo with the diff.
- **Keep copies current:** run "Update a copy" over every copy on a weekly schedule.

A session with the skill installed runs it by name. To install it on a claude.ai account, add this repo as a marketplace under Customize, then Plugins. In Claude Code on a machine:

```bash
/plugin install vendor-skills --marketplace t-d-d/skills
```

A session without it reads the file.

## Writing a skill for this repo

- Keep everything a repo must change in one closing section, "Running it here". Name no repo, tool or service outside it.
- A skill may have a `README.md` beside it: what it needs, what a repo changes when fitting it, and any line for the repo's `CLAUDE.md`. A session reads it before copying, and does not copy it.
- A skill that has had a change a copy must act on keeps a change log: a `## Changes` section, the last in its `README.md`. It holds one entry per change, newest first. An entry is a `### YYYY-MM-DD: <short name>` heading, dated the day the change merged, or the day of the last push where the session cannot know that. Where the change raised a version number of the skill's own, the heading ends ` (format N)`. Under the heading come three paragraphs in this order, each opening with its bold lead-in once: `**What changed.**` in a sentence or two, `**What a copy does.**` as a numbered list of steps or "Nothing.", and `**What to expect.**` on update, or "Nothing.". A renamed flag, key, field or printed word goes in a table with the columns "Old" and "New". A pull request that changes a skill in a way a copy would notice adds its entry. A test, or a refactor that changes no behaviour, adds none.
- Code ships with its test in the same folder. It needs nothing beyond its runtime, and the skill names the one command that runs the test.
- A skill that came from another author keeps its credits and its licence.
- The repo will be public. No file names a private repo or holds an account id.
- A repo with a copy may be public and scan its files for another repo's issue numbers. No file under `skills/` holds a `#` and four or more digits, or an issue or pull request path with as many.
- [`writing-for-agents`](skills/writing-for-agents/SKILL.md) is the guide to the wording.

## What moves here

- `github-tooling`, once the copies in the repos that have them are compared.
- The skills of governor's example loops, one at a time. A loop's folder in governor keeps its config entry and its README, which links the skill here at a pinned commit.

After a skill has moved:

- Each repo's copy is credited to this repo. A copy that credits the skill's old home is pinned again here.
- `common-skills` and `stamped-tests` leave the plugin marketplace. Their release tags stay.

## How this repo is run

- [Governor](https://github.com/t-d-d/gh-governor) serves it, so a change raised as an issue is built and reviewed here.
- A session runs the `pre-push` skill before every push. A sub-agent with a fresh context reviews the diff before the push.
- Governor reviews each pull request against `.claude/skills/pr-review/SKILL.md`, from its description and the names of its changed files, and waits for the `test` check. It merges two kinds: a change that simplifies the code and changes no behaviour, and a correction of a behaviour nobody chose that names a test that failed on the old one. A pull request that changes a path on `prReview.humanOnly` in `.github/governor.json` waits for the owner. That list covers every file at the root and under `.github/`, `.claude/` and `test/`, and the text, assets and licences under `skills/`, so governor merges only a change to the scripts under `skills/` and their tests. The owner merges every other pull request.
- `npm test` checks that no file names a private repo or holds an account id, that no file under `skills/` reads as an issue number to a copy's scan, that each skill is a folder a repo can copy, that the marketplace names folders that exist, that each wrapper and link under `.claude/skills/` reaches its skill, and that each skill's change log has the shape vendor-skills reads. It also runs each skill's own tests.
- Governor will gain an example loop, `skill-update`, which runs "Update a copy" on a schedule.
