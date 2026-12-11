---
name: pr-description
description: "Write or rewrite a pull request title and body that a reviewer can read in one screen. Use when raising or updating a pull request, or when asked to tidy a description."
allowed-tools: Bash(sed -n:*)
---

<!-- A wrapper: the line below prints skills/pr-description/SKILL.md through source.md as the skill loads. Edit the skill there, and only "Running it here" here. -->

!`sed -n '/^# /,/^## Running it here$/{/^## Running it here$/!p;}' "${CLAUDE_SKILL_DIR}/source.md"`

## Running it here

- **Template:** `.github/pull_request_template.md`.
- **Readers:** the owner, and governor's review, which reads the body and
  no diff.
- **Records:** `CLAUDE.md` and README.md.
- **Green at:** `merge` is green at the `test` check. The repo has no
  deploy.
