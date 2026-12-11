# Pre-push

A skill a session runs before every push. It ends by raising the pull request.

## What it does

The session merges main in, runs the repo's checks on the merged tree, has a sub-agent with a fresh context review the diff, settles each finding, pushes, and raises or updates the pull request.

## When a session runs it

Before every push, and before raising or updating a pull request.

## What it needs

- One command that runs the repo's checks.
- A way to start a sub-agent, and the `code-review` skill. Without the skill, two sub-agents review the diff.
- The `pr-description` skill, for the pull request's title and body.
- Optional: written rules and a way to list the ones that match a diff, such as the `constraints` skill.

## Fitting it to a repo

- Rewrite its last section, "Running it here": the check command, the written rules, the check to wait for on a pull request and whether it runs on a draft, how a session sets a pull request to draft and ready, who merges, and anything else a push needs.
- In a repo with no written rules, take out the last two lines of step 2 and the "Written rules" line.
- Add this line to the repo's `CLAUDE.md`, so every session runs it:

  ```
  Run the `pre-push` skill before every push. It ends by raising the pull request.
  ```
