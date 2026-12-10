# skills

Skills to copy into a repo. Each one describes a way of working: how to write a pull request description, how to cut filler from prose, how to keep a slow test's result in git.

A repo copies the skills it wants into its own `.claude/skills/`, fits them, and keeps a credit that pins the commit it copied. Nothing loads a skill at run time. There is no plugin to install and no hook to run, so a fork or a clone has every skill the repo uses.

**Status: design.** No skill has moved here yet. [What moves here](#what-moves-here) lists the first ones.

## What belongs here

- A skill that describes a way of working, and reads the same in any repo, belongs here.
- A hook, or anything else that has to run in a session, is a plugin. Those are in [t-d-d/claude-plugins](https://github.com/t-d-d/claude-plugins).
- A skill that one tool owns stays with that tool. The checklist [governor](https://github.com/t-d-d/gh-governor)'s review reads is governor's.

## Layout

- `skills/<name>/SKILL.md` is the skill. A script the skill runs sits beside it, with its test.
- `.claude-plugin/marketplace.json` has one entry, for `vendor-skills`, so a person can install that one skill on their claude.ai account. The entry points at the skill's folder here, so there is one copy of it.

## Copying a skill

The `vendor-skills` skill holds the four procedures below. A session follows them by hand. None is scripted.

### Credit the copy

A copy names what it was copied from, pinned to a commit, in its front matter:

```yaml
metadata:
  credits:
    - skill: unslop
      url: "https://github.com/t-d-d/skills/blob/<commit>/skills/unslop/SKILL.md"
```

- The credit in `SKILL.md` covers the whole folder.
- Keep the credits already in the file, and add yours above them. A skill that came here from another author then shows both in every copy, nearest first.
- A `LICENSE` file beside a skill goes with the copy.

### Fit it to the repo

Change as little as the repo needs, so a diff against a later upstream version stays easy to read.

- Rewrite in place only what upstream leaves for the repo, such as a "Running it here" section.
- Put anything the repo adds in a section of its own, at the end.
- Leave upstream's wording, order and line wrapping alone, even where you would write it differently. Send an improvement upstream instead.
- Where the skill has a script, add its test to the repo's test command, and leave the folder out of the repo's lint and type checks.
- List each change from upstream in the pull request.

### Update a copy

1. Find the copies: each has a `credits` block.
2. Follow the first credit only. In a clone of that repo, `git diff <commit> main -- <path>` shows what changed since the pin. Where it shows nothing, leave the copy.
3. Apply the changes to the copy, and keep the lines the repo changed.
4. Move the pin to the commit you updated to.
5. Open a pull request that lists each copy, the changes it took, and any it left out and why.

Any local change the run finds outside the repo's own sections is a change to send upstream.

### Send a change upstream

Change the copy, and see it work in the repo. Then raise an issue on the upstream repo with the diff and what it fixed. A session does not push to another repo. When the change has merged upstream, move the copy's pin to that commit.

A session that edits a copy needs to know this. Add one line to the repo's `CLAUDE.md` when it takes its first skill:

```
Before editing a skill that has a `credits` block, run the `vendor-skills` skill.
```

## Writing a skill for this repo

- Keep everything a repo must change in one closing section, "Running it here". Name no repo, tool or service outside it.
- Code ships with its test in the same folder. It needs nothing beyond its runtime, and the skill names the one command that runs the test.
- A skill that came from another author keeps its credits and its licence.
- The repo will be public. No file names a private repo or holds an account id.
- `writing-for-agents` is the guide to the wording.

## What moves here

First:

- `vendor-skills`, new.
- `unslop` and `pr-description`, from the `common-skills` plugin in t-d-d/claude-plugins.
- `stamped-tests`, from its plugin in t-d-d/claude-plugins, with its script and the script's tests. Its composite action is dropped: a workflow runs the repo's own copy of the script.
- `fetch-ticket`, from governor's examples.
- `writing-for-agents`, copied from [mattpocock/skills](https://github.com/mattpocock/skills).

Later:

- `constraints`, `pre-push` and `github-tooling`, once the copies in the repos that have them are compared.
- The skills of governor's example loops, one at a time. A loop's folder in governor keeps its config entry and its README, which links the skill here at a pinned commit.

After a skill has moved:

- Each repo's copy is credited to this repo. A copy that credits the skill's old home is pinned again here.
- `common-skills` and `stamped-tests` leave the plugin marketplace. Their release tags stay.

## How this repo is run

- Governor will serve it, so a change raised as an issue is built and reviewed here.
- Governor will gain an example loop, `skill-update`, which runs "Update a copy" on a schedule.
