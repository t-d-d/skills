---
name: pre-push
description: "Catch up to origin/main, run the repo's checks on the merged tree, have the diff reviewed with code-review, then push and raise or update the pull request. Run before every push."
allowed-tools: Bash(sed -n:*)
---

<!-- A wrapper: the line below prints skills/pre-push/SKILL.md through source.md as the skill loads. Edit the skill there, and only "Running it here" here. -->

!`sed -n '/^# /,/^## Running it here$/{/^## Running it here$/!p;}' "${CLAUDE_SKILL_DIR}/source.md"`

## Running it here

- **Checks:** `npm test`. A docs-only change runs it too, because it holds
  the public-repo scan.
- **Written rules:** `CLAUDE.md`, README.md's "Writing a skill for this
  repo", and the `vendor-skills` skill for a skill with a `credits` block.
- **Pull request check:** `test`. It runs on a draft too. Governor's own
  check comes only once the pull request is ready, so do not wait for it.
- **Draft and ready:**
  `gh api -X POST repos/t-d-d/skills/pulls/<n>/ccr/convert_to_draft` and
  `gh api -X POST repos/t-d-d/skills/pulls/<n>/ccr/ready_for_review`,
  since `gh pr ready` is refused in a cloud session. Report a draft you
  left alone in a comment on the pull request.
- **Who merges:** the owner, or governor's review for the two kinds
  `CLAUDE.md` names.
- **More:** no run starts on a branch here, so raise the pull request
  straight after the push.
