# Working in this repo

Skills that other repos copy into their own `.claude/skills/`. [README.md](README.md) says what belongs here, how a copy is made and kept, and the rules for writing a skill.

- Run `npm test` before every push. CI runs it on every pull request. It needs Node 22 and git, and installs nothing.
- Never push to main. One branch per issue. Do not merge your own pull request.
- A skill follows README.md's "Writing a skill for this repo". A script in a skill comes with its test in the same folder, and `npm test` runs it.
- A skill with a `credits` block came from another author. Before editing one, read `skills/vendor-skills/SKILL.md`.
- A change here reaches a repo's copy only when that repo updates. Say in the pull request what a repo with a copy has to change.
- Anything only the owner can do is not yours: a secret, a repository setting, the repo's visibility. Say what is needed and stop.
- When your pull request has merged or closed, or you are done and have none, make the last line of your reply `Signing off.` or `Signing off: <reason>`. Do not sign off while the owner is working with you.

## The repo will be public

No file names a private repo or holds an account id. `npm test` fails on one. A commit pushed to a branch stays readable, so run it before the push, not after.

## Writing

- Plain words and whole sentences. No em dashes.
- Apply `skills/unslop/SKILL.md` to anything a person will read, and `skills/pr-description/SKILL.md` to a pull request's title and body.
- Leave the wording of a skill that came from another author as it is.

## Session rules

Governor serves this repo. The block below holds the rules every session follows, whoever started it. Where `.github/governor.json` turns `sessionRules` on, governor gives the same rules to the sessions it starts. Copy the block whole, and replace it whole when governor publishes a new version: the config check warns where it is missing or old.

<!-- governor:session-rules v1 -->
Rules for every session in this repo:

1. Sign everything you write on GitHub: comments, reviews, replies, and issue and PR bodies, with this session's link, its https://claude.ai/code/session_… URL, alone on the line just above the Claude Code footer. Governor reads the link there to know who wrote a post, so it does not send you your own posts.
2. Only an issue's or a PR's owner edits its body, and only a PR's owner pushes to its branch. You own what you filed or opened, or what governor tells you that you own. Signing off gives up the issues you own. While you own an open PR, do not sign off until governor asks.
3. To change an issue or a PR you do not own, comment on it. Where governor tells you nobody owns an issue, you may take it by editing its body so your link ends it.
<!-- governor:session-rules-end -->
