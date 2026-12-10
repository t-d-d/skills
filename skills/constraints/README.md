# Constraints

A skill a session runs before it edits code. It lists the repo's written rules, and the session reads the ones that match its change.

## What it does

The skill prints one line for each file in `docs/constraints/`: the file's `Relevance:` line, which says when to read it. The session reads every file that matches, in full, before it edits. Where the task conflicts with a rule, it stops and says so.

## When a session runs it

Before any code or test edit, and before it writes a constraint file.

## What it needs

- A folder `docs/constraints/` with one file per topic. Each file has one line starting `Relevance:`, which names the kind of change and the file globs it covers.
- `docs/constraints/README.md`, which gives the files' format: at least `Relevance:`, the rule in a line, what must hold, and what not to do. The skill leaves the README out of the index.
- The skill at `.claude/skills/constraints/`. The command that builds the index finds the repo's root from there, so it works when the session starts in another folder.

## Fitting it to a repo

- Rewrite its last section, "Running it here": what counts as code, what a change to a rule's meaning takes, and any command that lists the tests guarding a file.
- Make the description's last sentence name the same paths.
- Add this line to the repo's `CLAUDE.md`, so every session runs it:

  ```
  Run the `constraints` skill before any code edit.
  ```

- Optional: a rule file, `.claude/rules/constraints.md`, whose `paths:` list the code trees. It reminds a session that opens a file there and has not run the skill.

## Limits

- A cloud session does not run the index command when the skill loads. It gets the command in its place, told to run it, and runs it with its own shell. The index then costs one more call.
- The command reads the checkout the skill loaded from. A session that loads the skill in the main checkout and then works in a git worktree gets the main checkout's index, so a constraint file only the worktree's branch has is missing from it.

## Its test

`index.test.mjs` runs the index command from `SKILL.md` with bash, in a repo whose path holds a space, and checks that it prints one line per constraint file and leaves the shell where it was. Run it with `node --test .claude/skills/constraints/index.test.mjs` in a repo with a copy.
