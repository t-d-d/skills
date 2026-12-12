---
name: vendor-skills
description: Copy a skill from another repo into this one, update a copy, or send a change to a copy upstream. Use when adding a skill from an upstream repo, when asked to update vendored skills, and before editing any skill whose front matter has a `credits` block.
---

# Vendored skills

A vendored skill is a copy in this repo's `.claude/skills/<name>/`, credited to the commit it was copied from. A session follows these procedures by hand.

## Copy a skill

1. **Read the skill's `README.md`**, if it has one. It says what the skill needs and what a repo changes.
2. **Copy the skill's folder** to `.claude/skills/<name>/`, with any script, test and `LICENSE` in it, and without its `README.md`.
3. **Credit it** in the front matter of `SKILL.md`, above any credits already there. `git ls-remote <repo url> HEAD` prints the commit.

   ```yaml
   metadata:
     # A copy. Before editing it, read https://github.com/t-d-d/skills/blob/main/skills/vendor-skills/SKILL.md
     credits:
       - skill: <name>
         url: "https://github.com/<owner>/<repo>/blob/<commit>/<path>/SKILL.md"
   ```

   The first credit names what this copy was copied from, and covers the whole folder. Any below it say where that came from: leave them as they are. The comment is for a session that opens the copy to edit it, so the repo's `CLAUDE.md` needs no line about copies.
4. **Fit it to the repo.** Make each change the README lists. Change as little as the repo needs, so a diff against a later upstream version stays easy to read.
   - Rewrite in place only what upstream leaves for the repo, such as a "Running it here" section.
   - Put anything the repo adds in a section of its own, at the end.
   - Leave upstream's wording, order and line wrapping alone, even where you would write it differently.
   - Where the skill has a script, add its test to the repo's test command, and leave the folder out of the repo's lint and type checks.
5. **Open a pull request** that names the skill, links the upstream file, and lists each change from upstream.

## Edit a copy

A change that only this repo wants goes in the repo's own sections. A change any repo would want is a change to the skill: make it in the copy, see it work, then send it upstream as below.

## Update a copy

1. **Find the copies.** Each `SKILL.md` under `.claude/skills/` with a `credits` block is one.
2. **Read what changed upstream.** Follow the first credit only. In a clone of its repo, with history, `git diff <commit> HEAD -- <folder>` shows what changed since the pin. Where it shows nothing, leave the copy. How to read the skill's `README.md` depends on its change log:
   - Where the upstream skill's `README.md` has a `## Changes` section, `git diff <commit> HEAD -- <folder>/README.md` shows the entries added since the pin. Apply each entry's "What a copy does", oldest first.
   - Where that diff adds the `## Changes` heading itself, the copy was pinned before the skill kept a log, and the diff shows every entry. Take only the entries dated on or after the pinned commit's date (`git show -s --format=%cs <commit>`). Of those dated that same day, skip any whose change the copy already holds, judged from its "What changed".
   - Where the upstream skill has no `## Changes`, read the README's diff for anything it asks of the repo. Skills from other repos may keep no log.

   Where the folder is gone, `git log --follow` finds where it moved. Where it moved to another repo, first take what changed up to its last commit in the old one. Then pin the copy to the commit that added it there, and update from that.
3. **Apply the changes to the copy.** Keep the lines the repo changed: a diff of upstream at `<commit>` against the copy shows them. Where both changed the same lines, merge them and say how in the pull request.
4. **Send up what the repo changed outside its own sections.** Do not drop it.
5. **Run the skill's test**, if it has one.
6. **Move the pin** to the commit you updated to.
7. **Open a pull request** that lists each copy, the changes it took, and any it left out and why. For each copy it names the change log entries it applied, by heading.

## Send a change upstream

1. **See it work in this repo first.**
2. **Raise an issue on the repo the first credit names.** Say what the change fixes, and give the diff of the copy against upstream at its pin, without the repo's own sections. Where the upstream skill keeps a `## Changes` section and a copy would notice the change, give the entry's three parts, so the pull request upstream can add it. Open a pull request there instead only where this repo's rules let a session push to another repo.
3. **When it has merged upstream, update the copy.** The pin moves, and the local difference goes.
