---
name: stamped-tests
description: Rerun slow checks (evals, large property tests, page-level browser tests, model checking) only when their input files change, with passing results committed to git as stamps. Use to skip unchanged tests or evals in CI, keep test results in the repo, or work in a repo that has a stamp.config.json.
---

# Stamped tests

A stamped task is a slow check whose passing result is recorded in git instead of being recomputed on every commit. A cheap check on every run proves the record still applies. The full task reruns only when that check fails.

Git is the cache. A stamp committed on a laptop is valid on the PR and on main, because validity is recomputed from file contents wherever it is read. There is no cache server.

## The two meta-tests

Everything rests on two checks. The script `stamp.mjs`, beside this file, implements both. § Running it here names where this repo keeps it.

1. **Freshness** (`check`, runs every time, takes milliseconds to seconds). Hash the files matched by the task's globs, plus its command, pinned tool versions and named env vars. Compare with the hash in the committed stamp. A mismatch means the recorded result no longer describes this tree.

2. **Coverage** (inside `run`, only when a task actually executes). Run the task in the full tree under a file-access trace and compare what it read with what the globs declare. A file read but not declared means the freshness check has a blind spot, so no stamp is written. This is what makes the globs trustworthy instead of hopeful.

Coverage is re-verified on every full run, and a full run happens exactly when the inputs change. A deterministic task whose inputs are unchanged reads the same files again, so a trace from the last run stays valid until the next one replaces it.

## Config and stamps

`stamp.config.json` at the repo root:

```json
{
  "tasks": {
    "eval-summaries": {
      "run": "npm run eval:summaries",
      "inputs": ["evals/summaries/**", "src/prompts/**", "package-lock.json", "!evals/summaries/result.json"],
      "covered": ["node_modules/**"],
      "env": ["EVAL_MODEL"],
      "tools": ["node --version"],
      "result": "evals/summaries/result.json"
    }
  }
}
```

- `inputs`: globs of repo files that are hashed. `!` excludes. Only tracked or untracked-not-ignored files count, so a git-ignored file can never be an input.
- `covered`: files the task may read without being hashed, because a hashed input already pins them. `node_modules/**` pinned by the lockfile is the standard case. Anything listed here without a pinning input is a hole, so say what pins it when you add one.
- `env`: variable names whose values affect the result. Values are hashed, never stored.
- `tools`: commands whose output pins a version (`node --version`, `npx playwright --version`).
- `result`: optional file the task writes (scores, counts). It is copied into the stamp so drift shows up in the git diff. Exclude it from `inputs`.
- `untraceable`: `true` for a task that cannot run under a trace, because it runs strace or a debugger itself and Linux gives a process one tracer. See § A task that cannot be traced.

Stamps live in `.stamps/<task>.json` and are committed. Each holds the input hash, whether the run was traced, the date, the result, and a per-file hash manifest so `check` can say which file changed.

## Commands

Run the script with the repo as the working directory. A session and a workflow run the same copy of it, so they always agree on what a stamp means. The script needs Node 18 or later and git, and `strace` on Linux for tracing.

Below, `stamp` stands for `node` followed by the script's path.

```bash
stamp check                              # gate: is every stamp fresh?
stamp check --require-traced             # CI gate: also reject untraced stamps
stamp check --require-author=stamp-bot   # main gate: CI must have committed the stamp (whole name or email)
stamp run                                # run stale tasks under a trace, write stamps
stamp run eval-summaries --force
stamp run --strict                       # also fail on probes, and refuse to stamp untraced (so no --no-trace), except an untraceable task
stamp audit                              # rerun fresh tasks, fail if a stamp disagrees or is stale or missing
stamp list
```

A flag the command does not take, or one missing its value, exits 2 and names it. So does a task whose `inputs`, `covered`, `env` or `tools` is not a list of strings, a task that is not an object, and a `stamp.config.json` that is not valid JSON. A command the script does not have prints the usage and exits 2.

The script carries a format version that is part of every input hash. It rises only when the hashing or coverage rules change, and then every stamp goes stale once. An update of the script that changes neither leaves stamps fresh.

## Workflow for adding a task

1. **Decide whether it belongs.** A task qualifies when it is expensive, its result depends only on repo files plus pinnable versions, and a rerun gives the same answer. Read `references/task-types.md` for how evals, property tests, page tests and model checking each fit, and how to pin them. Anything touching a live database, a deployed service or the clock stays an ordinary test.

2. **Write a first guess at the globs**, then run `stamp run <task>` and let the trace correct you. Read the three lists it prints:
   - *Read but not declared* blocks the stamp. Add the path to `inputs`, or to `covered` if something hashed pins it. Do not reach for `covered` just to make the message go away.
   - *Probed but absent* lists paths the task looked for that do not exist and fall outside the globs (config discovery, module resolution). If one appeared later it could change the result without changing the hash. Widen `inputs` to include the path (a glob can match a file that does not exist yet) or accept it knowingly. `--strict` turns these into failures.
   - *Declared but never read* is advice. Narrow the globs to avoid needless reruns. Ignore it for inputs that exist to pin something else, such as a lockfile.

3. **Commit the stamp with the change that made it stale.** The pleasant version is: edit, `run`, commit code and stamp together. A pre-commit hook or CI step running `check` catches a forgotten stamp.

4. **Wire the gates.** Copy `assets/github-workflow.yml` to `.github/workflows/stamp.yml` and adjust the lines marked ADJUST. Each job runs the repo's copy of the script. `stamp.test.mjs` runs the workflow's steps from `assets/github-workflow.yml`, so change a step in both files. Every job sets up the same tools and sees the same variables, because a stamp hashes its task's `tools` output and `env` values: set what a task's `env` names in the workflow's top-level `env`, and keep the setup steps alike in every job. It has four jobs:
   - `stamp` on PRs and manual dispatch: runs stale tasks under a trace, commits the stamps onto the same branch, then verifies. Manual dispatch (`gh workflow run stamp.yml --ref my-branch`) is how someone on a Mac gets a traced, trusted run.
   - `fork` on PRs from a fork, which get a read-only token and so skip `stamp`: `check --require-traced`, so a stale stamp fails on the PR and not on main.
   - `gate` on pushes to main: `check --require-traced --require-author=stamp-bot`.
   - `audit` nightly: reruns every task whose stamp is fresh, and fails if a rerun fails. Where a task names a `result` file, it prints a result that differs from the stamped one, and that alone does not fail the audit. This is what catches nondeterminism and anything the trace cannot see, and it is where exploratory twins run. A task whose stamp reads stale or missing there fails the audit, since it was not rerun. The usual cause is an `env` value or a tool set up in the `stamp` job and not in `audit`.

## Local stamps versus CI stamps

Anyone can run `stamp run` locally and commit the result. That is useful for iterating, and on a branch it is enough to make `check` pass. CI is the more trusted writer, because it traces and runs in a clean, pinned environment, so the workflow sets `STAMP_RUNNER=ci`. A named runner reruns any fresh stamp that was written by a different runner, and records its own name in the stamp. The effect is that a locally written stamp gets replaced by a CI one the first time the branch goes through the `stamp` job, and the main gate only accepts stamps whose last commit came from the bot.

Things to tell the user when wiring this up:

- **Pushes with the default token do not trigger workflows.** The stamp commit would land on the PR with no checks against it. The example workflow takes an optional `STAMP_PUSH_TOKEN` secret (GitHub App token or fine-grained PAT) so the push triggers a normal rerun, which finds everything fresh and commits nothing.
- **Squash merges rewrite the author**, so `--require-author` on main fails after a squash. In a squash-merge repo, drop that flag and make the `stamp` job a required check on PRs instead.
- **The author check stops accidents, not forgery.** A git author name can be set to anything. If stamps need to resist a deliberate liar, make the bot the only identity allowed to push to `.stamps/` (a ruleset or CODEOWNERS on that path), or have CI create the commit through the GitHub API so it is signed.
- **Cost moves to CI.** A locally stamped task runs once more in CI. For an expensive eval, skip the local full run and dispatch the workflow instead.
- **Self-hosted runners** need ptrace permitted in the container for `strace` to work. Verify with a one-task run before relying on it.

## Concurrent PRs

This is the main operational cost of keeping results in git, so explain it when setting the tier up.

**Two PRs change inputs of the same task.** Each restamps, so both edit the same stamp file and the second to merge gets a git conflict on it, even when the source changes themselves merge cleanly. That is correct, because the combined inputs have never been tested together, but it means PRs sharing a task are forced through one at a time, each rerunning the task after the one before it lands. To resolve: merge or rebase onto main, take either side of the stamp file (its contents do not matter, it will be stale), push, and let the `stamp` job rerun. GitHub does not run `pull_request` workflows on a PR that has conflicts, so CI cannot fix this by itself. Something has to do the merge first: a person, or the agent that owns the PR. In an agent-run repo, write that resolution into the agent's instructions.

**One PR changes what a task covers while another changes files it now covers.** For example PR A adds a new task or widens a glob, and PR B edits a file inside it without knowing. The stamp files do not conflict, both PRs pass, and the stamp is stale once both are on main. The `gate` job then fails on main. Nothing wrong has shipped unnoticed, since the failure is loud, but main is red until someone restamps through a PR.

**Ways to handle it, cheapest first:**

- Accept it. Let the main gate fail and have a person or agent open a restamp PR. Reasonable when it is rare and something is watching main.
- Keep tasks narrow. One task per eval suite or per page means fewer PRs share a stamp, so fewer conflicts.
- A merge queue, where available. It tests each PR on top of main plus the PRs ahead of it, so the stale case is caught before landing. It queues every PR regardless of which files it touches, and the queue's temporary branch cannot take a stamp commit, so a stale stamp there ejects the PR from the queue to be restamped. It prevents red main; it does not remove the rerun.
- "Require branches to be up to date" also prevents the stale case, at the price of serialising every PR in the repo and not just those sharing a task. On a busy repo that is usually too slow to be worth it.

## Tracing needs Linux

`strace` works on Linux, including most containers and cloud agent sessions. On macOS there is no practical equivalent without sudo and weakened system protection, so `run` there writes a stamp marked `"traced": false`. `check --require-traced` rejects those, and a later `run` on Linux re-executes them under a trace. So a Mac can do the cheap check and quick untraced iterations, and the stamp that main relies on comes from a traced run.

## A task that cannot be traced

Linux lets one tracer trace a process. A task that runs strace or a debugger itself fails under the trace `run` puts on it. Give such a task `"untraceable": true`, and only such a task.

- `run` runs it with no trace on every platform, with and without `--strict`, and its stamp says `"untraceable": true` beside `"traced": false`.
- `check --require-traced` takes that stamp, and `check` marks it `UNTRACEABLE` so a reader sees which stamps no trace stands behind. The key is part of the hash, so taking it out makes the stamp stale.
- A task without the key is unchanged: a stamp written with `--no-trace` is still refused by `check --require-traced`.

What it gives up: nothing checks the task's globs against what it reads, so a file the globs miss can change without making the stamp stale. Give such a task whole folders as `inputs`, not a guess at single files.

Where the task's own tooling knows its dependency graph better than syscalls do, prefer that as a second source. Page tests are the main case: a dev server reads everything, so ask the bundler which modules a page imports. See `references/task-types.md`.

## What the trace cannot see

State these limits to the user when setting the tier up, because they decide what needs pinning by hand:

- **Non-file inputs.** Model versions behind an alias, remote APIs, time, randomness. Pin them through `env` or `tools`, or make them files.
- **Directory listings.** A task that globs a directory at runtime depends on which files exist. Cover the whole directory in `inputs` so a new file changes the hash.
- **Stat-only checks** of existing files are not treated as reads.
- **An ignored file opened read-write that may create it**, as SQLite opens a database, is taken as the task's own output. A file git tracks, or sees as untracked and not ignored, is a read.
- **Files outside the repo** are ignored, on the basis that `tools` pins them.
- **Symlinks** are followed as they stand when the run ends, except that a link the task makes is not followed by what the task did before it made it. A read through a link inside the repo is a read of the link and of the repo file it reaches, so declare both. So is a `cd` into a linked folder, an open of one, and a `readlink` or `realpath` of one, as Node does to load a module. A `..` after a linked folder leads out of the folder the link reaches, as the kernel takes it. A link is hashed by where it points, and by the file's bytes when it reaches a file. A link that leads out of the repo is a read of the link only, and a stat through it is no read. A link the task renames is a read under the name git knows it by. A link the task removes is not followed after, and one it makes where it removed a folder is not followed before.
- **Files the task writes** are its own output, and a read of one is no read. A tracked file that git writes back, as `git checkout -- <file>` does, is the file git tracks, so a read of it is a read. A file read in a folder the task renamed is a read of the file under the folder's old name.
- **Nondeterminism.** A flaky pass gets frozen. Only `audit` finds this.

## Keeping it honest

- A stamp is a claim anyone can type. See "Local stamps versus CI stamps" for how the workflow narrows that.
- When `audit` reports a disagreement, demote the task to always-run until the cause is found. Do not just restamp it.
- Give each stamped task an exploratory twin that is reported but does not gate: fresh seeds for property tests, the newest model for evals, the newest browser for page tests. The stamp says the task passed under pinned conditions; the twin says when those conditions are going stale.

## Changing the script

`stamp.test.mjs`, beside the script, tests it and the example workflow's steps. It needs Node, git and bash, builds its repos in temporary folders, and reaches no network. Run it with `node --test` and the file's path. Write the failing case first, then change the script.

`trace.property.test.mjs`, beside it too, makes scripts of file steps from seeds, runs each as a task under a real trace, and checks that every file the task read is reported and nothing else is. A fault it finds prints its seed and its steps cut down: copy them into `stamp.test.mjs` as a case. Its known faults are cases marked `todo`; a fix that turns one on takes the mark off. The skill's README says how a repo runs it behind a stamp.

## Running it here

Replace each line with this repo's own.

- **Script:** where the repo keeps `stamp.mjs`, such as `.claude/skills/stamped-tests/stamp.mjs`. The workflow's `STAMP` names the same path.
- **Test:** the command that runs `stamp.test.mjs`, and whether the repo's own test command includes it.
- **Workflow:** the file the gates run from, such as `.github/workflows/stamp.yml`, and whether the repo squashes its merges, which decides the gate on main.
