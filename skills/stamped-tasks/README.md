# Stamped tasks

A skill, a script and the script's test, for commands too slow to run on every commit. A task is a test (LLM evals, large property-based tests, page-level browser tests, model checking) or a build whose outputs the repo commits (generated code, bundles, rendered assets).

## What it does

A stamped task's passing result is committed to git as a stamp, and the task reruns only when its input files change.

- The stamp is a file in the repo, so it is valid on a laptop, on a pull request and on main. There is no cache server.
- A task declares its inputs as globs. Each full run is traced, and a task that read a file its globs do not cover gets no stamp.
- A build declares its outputs as globs too. The stamp holds a hash of each, so the cheap check fails on an output edited by hand or committed without its stamp.
- A session and a workflow run the same copy of the script, so they agree on what a stamp means.

## When a session runs it

When it adds a slow test or a slow build whose outputs are committed, when `stamp.mjs check` fails, and whenever it works in a repo that has a `stamp.config.json`.

## What it needs

- Node 18 or later and git, for the script. It has no other dependency.
- `strace` on Linux, to trace a run. On macOS, and where ptrace is not allowed, a run writes a stamp marked untraced, and a traced run replaces it later.
- bash, for the script's test, which also runs the example workflow's steps. The test is run on Node 22 in this repo.
- GitHub Actions, for the example workflow. Another CI runs the same three commands.

## Fitting it to a repo

- Keep `stamp.mjs` and `stamp.test.mjs` as they are. Leave the folder out of the repo's lint and type checks, so the copy stays the same as its upstream.
- Make the repo's test command run `stamp.test.mjs`. `node --test` with the file's path is enough, and a repo whose test glob does not reach the skill's folder adds the path.
- Copy `assets/github-workflow.yml` to `.github/workflows/stamp.yml` and adjust the lines marked ADJUST. Keep the copy in `assets/` in step with it, because the test runs the steps from there.
- Rewrite the skill's last section, "Running it here": where the script is, the command that runs its test, and the workflow file.
- Add this line to the repo's `CLAUDE.md`:

  ```
  Slow tests and committed build outputs are stamped. Before adding one, or when a stamp is stale, run the `stamped-tasks` skill.
  ```

## Coming from `stamped-tests`

This skill replaces `stamped-tests`. The script, the config file and the `.stamps/` folder keep their names, and a config with no `outputs` means what it meant. A repo with a copy of the old skill:

- Copies this folder in place of the old one, and names the new path wherever the repo named the old: the workflow's `STAMP`, the test command, the lint and type-check exclusions, and the line in `CLAUDE.md`.
- Takes the "Commit stamps" step from `assets/github-workflow.yml`, which now commits a build's outputs with its stamp.
- Runs every task once. The format version rose, so every stamp reads stale.
- Lists in `outputs`, or has git ignore, any file a task writes that git sees. A traced run now refuses to stamp a task that writes one undeclared.

## What it cannot see

- **Inputs that are not files.** A model behind an alias, a remote API, the clock. Pin them through `env` or `tools`.
- **Flaky tasks.** One pass is recorded as a pass, and a build that does not give the same bytes twice is recorded as built. Only `audit` finds this, so schedule it.
- **Forgery.** The author check stops a stamp committed outside CI by accident. A git author name can be set to anything.
- **Two pull requests that change one task's inputs.** Both rewrite the same stamp file, and a build's outputs with it, so the second to merge has a conflict and reruns the task.
