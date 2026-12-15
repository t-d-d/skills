# Working in this repo

Skills that other repos copy into their own `.claude/skills/`. [README.md](README.md) says what belongs here, how a copy is made and kept, and the rules for writing a skill.

- Given an issue number, run the `fetch-ticket` skill first. That skill checks the issue's blockers.
- Before every push, run the `pre-push` skill. It runs `npm test`, has the diff reviewed, and ends by raising the pull request. CI runs `npm test` on every pull request. It needs Node 22 and git, and installs nothing. A second job, `stamped-tasks`, installs strace and checks that the `stamped-tasks` suite gets a stamp as an enforced stamped task.
- Tests first. For a change to a script, write the failing test, watch it fail for the reason you expect, then write the code. Never weaken or delete a test to get `npm test` green.
- Never push to main. One branch per issue. Do not merge your own pull request.
- A skill follows README.md's "Writing a skill for this repo". A script in a skill comes with its test in the same folder, and `npm test` runs it.
- A skill with a `credits` block came from another author. Before editing one, read `skills/vendor-skills/SKILL.md`. This repo keeps its copies in two places: in folders under `skills/`, and in folders under `.claude/skills/` that are not links. "Update a copy" in that skill looks only under `.claude/skills/`, so when you follow it here, look in both and skip the links. "Copy a skill" there puts a new copy in `.claude/skills/<name>/`. When you follow it here, put a copy this repo passes on to other repos under `skills/<name>/` instead, fitting it to this repo through a link or wrapper in `.claude/skills/<name>/` rather than in place, and keep `.claude/skills/<name>/` for a copy that only sessions here use.
- A change here reaches a repo's copy only when that repo updates. Where a copy would notice the change, the pull request adds an entry to the skill's `## Changes` in its `README.md`, and says in the pull request what a repo with a copy has to change.
- Anything only the owner can do is not yours: a secret, a repository setting, the repo's visibility. Say what is needed and stop.
- A session here runs this repo's skills by name from `.claude/skills/`. A skill whose "Running it here" this repo fills has a wrapper there, which loads the text from `skills/` and adds this repo's section. `unslop` and `vendor-skills` are links to their folders. Edit a skill under `skills/`, and its wrapper only for this repo's "Running it here".
- When your pull request has merged or closed, or you are done and have none, make the last line of your reply `Signing off.` or `Signing off: <reason>`. Do not sign off while the owner is working with you.

## Scope

- Work you find in passing is your ticket's work if the pull request would be wrong or incomplete without it. Do it here and list it under Drift. The same fault in another place counts, so look for every place before you push.
- Anything else becomes an issue, with a pull request of its own.

## Review

Governor reviews this repo's pull requests against `.claude/skills/pr-review/SKILL.md`, with merge on. It concludes `success` only for two kinds of pull request, and governor merges those: one whose description shows that it simplifies the code and changes no behaviour, and one that corrects a behaviour nobody chose, gives nothing up and names a test that failed on the old behaviour. Any other pull request that meets the checklist is `neutral`, and the owner merges it. A pull request that changes a path on `prReview.humanOnly` in `.github/governor.json` waits for the owner whatever its description says. When the review concludes `failure`, fix your pull request description.

Governor's review reads the description, the names of the changed files and the tickets, and no diff. The code review is step 3 of `pre-push`.

## The repo will be public

No file names a private repo or holds an account id. `npm test` fails on one. A commit pushed to a branch stays readable, so run it before the push, not after.

## Writing

- Plain words and whole sentences. No em dashes.
- Apply the `unslop` skill to anything a person will read. A pull request's title and body follow the `pr-description` skill.
- Leave the wording of a skill that came from another author as it is.

## Session rules

Governor serves this repo. The block below holds the rules every session follows, whoever started it. Where `.github/governor.json` turns `sessionRules` on, governor gives the same rules to the sessions it starts. Copy the block whole, and replace it whole when governor publishes a new version: the config check warns where it is missing or old.

<!-- governor:session-rules v1 -->
Rules for every session in this repo:

1. Sign everything you write on GitHub: comments, reviews, replies, and issue and PR bodies, with this session's link, its https://claude.ai/code/session_… URL, alone on the line just above the Claude Code footer. Governor reads the link there to know who wrote a post, so it does not send you your own posts.
2. Only an issue's or a PR's owner edits its body, and only a PR's owner pushes to its branch. You own what you filed or opened, or what governor tells you that you own. Signing off gives up the issues you own. While you own an open PR, do not sign off until governor asks.
3. To change an issue or a PR you do not own, comment on it. Where governor tells you nobody owns an issue, you may take it by editing its body so your link ends it.
<!-- governor:session-rules-end -->
