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

   The first credit names what this copy was copied from, and covers the whole folder. Any below it say where that came from: leave them as they are. Where the upstream file already has a comment above `credits:`, this one replaces it. The comment is for a session that opens the copy to edit it, so the repo's `CLAUDE.md` needs no line about copies.
4. **Fit it to the repo.** Make each change the README lists. Change as little as the repo needs, so a diff against a later upstream version stays easy to read.
   - Rewrite in place only what upstream leaves for the repo, such as a "Running it here" section.
   - Put anything the repo adds in a section of its own, at the end.
   - Leave upstream's wording, order and line wrapping alone, even where you would write it differently.
   - Where the skill has a script, add its test to the repo's test command, and leave the folder out of the repo's lint and type checks.
5. **Open a pull request** that names the skill, links the upstream file, and lists each change from upstream.
6. **Schedule updates.** Where the repo has no schedule for "Keep copies current", set one up in the same pull request, or say in the pull request why not.

## Edit a copy

First read the comment above the copy's `credits:`. Where it names another procedure, that procedure owns the copy: read it, and not this skill. A copy whose comment points at this skill, or names no procedure, is this skill's.

A change that only this repo wants goes in the repo's own sections. A change any repo would want is a change to the skill: make it in the copy, see it work, then send it upstream as below.

## Update a copy

1. **Find the copies.** Each `SKILL.md` under `.claude/skills/` with a `credits` block is one. Where the comment above its `credits:` names another procedure, the copy is that procedure's: leave it, and list it as left in the pull request, or in the report where there is none. A copy whose comment points at this skill, or names no procedure, is this skill's.
2. **Read what changed upstream.** Follow the first credit only. Its URL gives the folder's path at the pin. Where that folder is gone at HEAD, read the end of this step first. In a clone of its repo, with history, `git diff <commit> HEAD -- <folder>` shows what changed since the pin. Where it shows nothing, leave the copy. How to read the skill's `README.md` depends on its change log:
   - Where the upstream skill's `README.md` has a `## Changes` section, `git diff <commit> HEAD -- <folder>/README.md` shows the entries added since the pin. Apply each entry's "What a copy does", oldest first.
   - Where that diff adds the `## Changes` heading itself, the copy was pinned before the skill kept a log, and the diff shows every entry, including any for changes the copy already holds. An entry's date cannot tell them apart: it may be the day of its last push rather than its merge, so an entry for a change merged after the pin can carry an earlier date. For each entry, look for its change, judged from its "What changed", in the commits since the pin. `git log -p <commit>..HEAD -- <folder> ':!<folder>/README.md'` shows them by ancestry, whatever their dates, and leaves out the README, whose diff holds every entry's text. Take an entry whose change is there, and skip one whose change is not.
   - Where the upstream skill has no `## Changes`, read the README's diff for anything it asks of the repo. Skills from other repos may keep no log.

   Where the folder is gone, `git log -M --diff-filter=R --name-status <commit>..HEAD` lists the renames since the pin, and shows where it moved. `git log --follow` does not: it traces a path that exists back to its old names, not a gone one forward. Where it moved within the repo, the commands above show the old folder deleted and miss what changed after the move, so read every path the folder had since the pin, not only the credit's. Compare the folder at the pin with the folder now: `git diff <commit>:<old folder> HEAD:<new folder>`, and the same for `README.md`. List the commits over every path: `git log -p <commit>..HEAD -- <old folder> <new folder> ':!<old folder>/README.md' ':!<new folder>/README.md'`, with any path between them added the same way. Where it moved to another repo, first take what changed up to its last commit in the old one. Then pin the copy to the commit that added it there, and update from that.
3. **Apply the changes to the copy.** Keep the lines the repo changed: a diff of upstream at `<commit>` against the copy shows them. Where both changed the same lines, merge them and say how in the pull request.
4. **Send up what the repo changed outside its own sections.** Do not drop it.
   - Before raising an issue, look for an open one that already carries the change, upstream and in this repo. Where one does, add nothing. Where upstream closed one without taking the change, raise none and list the change in the report.
   - A run with nobody watching raises an issue upstream only on a repo of the owner its prompt names for sending changes. It lists any other copy's change in its pull request, or where it raises none, in an issue in this repo, for a person to send.
   - Where the session cannot write to an upstream it may send to, raise the issue in this repo instead, with the text for upstream ready to paste, and say so in the report.
5. **Run the skill's test**, if it has one.
6. **Move the pin** to the commit you updated to. Where the folder moved, change the path in the credit's URL to where it is now, or the next update finds the folder gone again.
7. **Open one pull request for all the copies**, titled `Update vendored skills`, and none where no copy changed. Where one with that title is still open from an earlier update, raise no second one: update its branch where the repo's rules let this session push to it, and otherwise comment on it with what its branch does not already hold, and nothing where it holds everything. It lists each copy, the changes it took, and any it left out and why. For each copy it names the change log entries it applied, by heading.

## Keep copies current

A repo with copies runs "Update a copy" over every copy on a schedule. Weekly is enough. The schedule holds this prompt. It points at this skill rather than repeating it, so a change to the procedure needs no change to the schedule:

> This session is unattended. Follow "Update a copy" in the `vendor-skills` skill for every copy. Run the skill where this session has it, and otherwise read it at https://github.com/t-d-d/skills/blob/main/skills/vendor-skills/SKILL.md. Send a copy's change upstream only where its first credit is a `<owner>` repo, and list any other change for the owner. Push and raise the pull request without asking. Where no copy changed and nothing needs sending upstream, raise none and say so.

A repo puts in place of `<owner>` the GitHub owner whose repos its runs may raise issues on, usually its own.

Any scheduler that starts sessions for the repo will do. [gh-governor](https://github.com/t-d-d/gh-governor) is one: a periodic in the repo's `.github/governor.json` with a day limit of 7.

```json
"periodics": {
  "sessions": {
    "Skills sync": {
      "prompt": "<the prompt above>",
      "when": { "days": 7 }
    }
  }
}
```

A repo without governor uses a scheduled task or a scheduled workflow with the same prompt.

## Send a change upstream

1. **See it work in this repo first.**
2. **Raise an issue on the repo the first credit names**, or where a run has nobody watching, only where step 4 of "Update a copy" lets it. Say what the change fixes, and give the diff of the copy against upstream at its pin, without the repo's own sections. Where the upstream skill keeps a `## Changes` section and a copy would notice the change, give the entry's three parts, so the pull request upstream can add it. Open a pull request there instead only where this repo's rules let a session push to another repo.
3. **When it has merged upstream, update the copy.** The pin moves, and the local difference goes.
