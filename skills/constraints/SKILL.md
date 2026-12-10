---
name: constraints
description: Check the architectural-constraint catalogue before changing code. Must run before making or planning any code or test edit, however small, and before editing a constraint file. Not needed for other docs-only edits. Config, the deployment definition and package.json count as code.
allowed-tools: Bash(cd "${CLAUDE_SKILL_DIR}/../../.."), Bash(grep *), Bash(echo *)
---

# Constraints

`docs/constraints/` holds the architectural decisions in force, written as
instructions to whoever edits the code. Where a file there matches your
task, it is authoritative. The format is in `docs/constraints/README.md`.

## The catalogue

!`(cd "${CLAUDE_SKILL_DIR}/../../.." && grep -H --exclude=README.md '^Relevance:' docs/constraints/*.md) || echo "(catalogue empty or unreadable: check from the repo root with ls docs/constraints/)"`

The block above is the index: one `file:Relevance:` line per constraint
file. Its paths start at the repo root, which is not always the working
directory. If it is a short preview saying the full output was written to
a file, read that file whole: matching needs every line. If you see
anything else there, such as a placeholder or an error, the command did
not run. Run it yourself from the repo root.

## Procedure

1. A file matches if its `Relevance:` line names the kind of change you
   are making, or a path you will touch. When unsure whether a file
   matches, it matches. If no file matches, the set has no opinion on
   this change, so proceed.

2. Read every matching file completely before editing that area. The
   index says only when to read a file. Its `Rules` and `Do not` sections
   bind your change. Its `Judgment:` line, if it has one, names what no
   automated check holds.

3. If the task conflicts with a matching constraint, stop. That means the
   issue asks for something a rule forbids, or the natural implementation
   is listed under `Do not`. Tell the user, or say so in the pull request
   or the issue if you are working unattended. Do not quietly follow the
   issue, and do not quietly "improve" past the constraint. § Running it
   here says what a change to a constraint takes.

4. Before you write a constraint file itself, read
   `docs/constraints/README.md`. A change to behaviour does not write
   that behaviour into the file its paths matched.

5. A sub-agent sees this text only if it invokes the skill itself. When
   you hand edits to a sub-agent, tell it in its prompt to invoke this
   skill before its first edit.

## Running it here

Replace each line with this repo's own. Leave out a line the repo has
nothing for.

- **Code:** the paths that count as code beyond source and tests, such as
  config, the deployment definition and `package.json`. Name them in the
  description too.
- **Changing a constraint:** what a change to a rule's meaning takes, such
  as an issue the owner agrees to, linked from the file's History line.
- **Checks:** the command that lists the tests guarding each file, where
  the repo has one.
