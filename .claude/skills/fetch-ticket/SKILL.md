---
name: fetch-ticket
description: "Gather everything needed to work on a GitHub issue: its body, labels, blockers, the parent issue and the issues it points to, and the written rules that bind it. Run first whenever given an issue number."
argument-hint: "<issue-number>"
allowed-tools: Bash(sed -n:*)
---

<!-- A wrapper: the line below prints skills/fetch-ticket/SKILL.md through source.md as the skill loads. Edit the skill there, and only "Running it here" here. -->

!`sed -n '/^# /,/^## Running it here$/{/^## Running it here$/!p;}' "${CLAUDE_SKILL_DIR}/source.md"`

## Running it here

- **GitHub:** plain `gh api` works, and `gh issue` does not.
- **Hold label:** none.
- **Parent:** none.
- **Written rules:** the ones the `pre-push` skill names.
