---
name: stamped-tasks
description: Rerun slow checks (evals, large property tests, page-level browser tests, model checking) and slow builds whose outputs the repo commits only when their input files change, with passing results committed to git as stamps. Use to skip unchanged tests, evals or builds in CI, keep test results or generated files in the repo, or work in a repo that has a stamp.config.json.
---

# Stamped tasks

A stamped task is a slow command whose passing result is recorded in git instead of being recomputed on every commit. The command is a check, or a build that writes files the repo commits. A cheap check on every run proves the record still applies. The full task reruns only when that check fails.

Git is the cache. A stamp committed on a laptop is valid on the PR and on main, because validity is recomputed from file contents wherever it is read. There is no cache server.

## The two meta-tests

Everything rests on two checks. The script `stamp.mjs`, beside this file, implements both. § Running it here names where this repo keeps it.

1. **Freshness** (`check`, runs every time, takes milliseconds to seconds). Hash the files matched by the task's globs, plus its command, pinned tool versions and named env vars. Compare with the hash in the committed stamp. A mismatch means the recorded result no longer describes this tree. For a build, hash its committed outputs too, and compare them with the hashes the stamp holds. A mismatch there means an output is not the one the stamped run wrote.

2. **Coverage** (inside `run`, only when a task actually executes). Run the task under a Landlock ruleset built from its globs, so the kernel lets it read only the files its globs declare and write only what its `scratch`, `outputs` and `result` name. A read of a repo file the globs do not declare is refused, and the run gets no stamp, so the freshness check cannot have a blind spot the run used. This is what makes the globs trustworthy instead of hopeful.

`run` also compares the tree before and after the task, and a task that changed what was there before it ran gets no stamp. § What an enforced task may write gives the rules.

Coverage is re-verified on every full run, and a full run happens when the inputs change, or when an output no longer matches the stamp. A deterministic task whose inputs are unchanged reads the same files again, so the enforcement of the last run stays good until the next one replaces it.

## Config and stamps

`stamp.config.json` at the repo root:

```json
{
  "tasks": {
    "eval-summaries": {
      "run": "npm run eval:summaries",
      "inputs": ["evals/summaries/**", "src/prompts/**", "package-lock.json", "!evals/summaries/result.json", "!evals/summaries/report/**"],
      "covered": ["node_modules/**"],
      "scratch": ["evals/summaries/report/**"],
      "env": ["EVAL_MODEL"],
      "tools": ["node --version"],
      "result": "evals/summaries/result.json"
    },
    "api-client": {
      "run": "npm run generate:client",
      "inputs": ["api/openapi.yaml", "scripts/generate-client.mjs", "package-lock.json"],
      "covered": ["node_modules/**"],
      "outputs": ["src/generated/**"],
      "tools": ["node --version"]
    }
  }
}
```

- `inputs`: globs of repo files that are hashed. `!` excludes. Only tracked or untracked-not-ignored files count, so a git-ignored file can never be an input. A file is hashed by its bytes and by its executable bit, so a `chmod -x` makes the stamp stale. Where `core.fileMode` is false, as git sets it on Windows, the bit is the one git records. A file whose name holds a newline, or is not UTF-8, is hashed as any other. A submodule is an input by its folder's name, as `"lib"`, and is hashed by the commit it is at and by what `git status` shows changed in it. One not checked out is hashed by the commit git records, and one checked out at that commit with nothing changed hashes the same. A submodule inside it counts by its commit and its status line alone. A glob such as `lib/**` matches nothing to hash in it, so name its files in `covered`, as `"covered": ["lib/**"]`.
- Globs in `inputs`, `covered`, `scratch` and `outputs`: only `*`, `**`, `?`, a trailing `/` and a leading `!` are special. `*` and `?` stay within one folder, `**` crosses folders, and a trailing `/` takes everything under the folder. Braces and brackets match themselves, so `src/{a,b}.js` names one file with braces in its name. `*` matches a name that starts with a dot.
- `covered`: files the task may read without being hashed, because a hashed input already pins them. `node_modules/**` pinned by the lockfile is the standard case. Anything listed here without a pinning input is a hole, so say what pins it when you add one.
- `scratch`: globs of files the task may make, rewrite, remove and rename, such as a report or a build folder. `run` empties them before the task runs, so name only what the task makes, and never a file git tracks. `!` excludes. Keep them out of `inputs`. See § What an enforced task may write.
- `env`: variable names whose values affect the result. Values are hashed, never stored.
- `tools`: commands whose output pins a version (`node --version`, `npx playwright --version`). The hash covers what each prints on stdout and on stderr, and its exit status, so `java -version`, which prints on stderr, pins too. A tool must print the same on each call: one whose stderr holds a process id or a first-run notice ends its task `UNSTABLE`. A tool that exits non-zero or cannot be found gives its task no stamp: `run` prints `TOOL` with the task, the tool and the first line of its error, does not run the task, and exits 1. `check` reads a stamp whose tool now fails as stale, and names the tool in the drift.
- `result`: optional file the task writes (scores, counts). It is copied into the stamp so drift shows up in the git diff. Exclude it from `inputs`. `run` makes it empty before the task runs, so a result in the stamp is always one this run wrote. The task may write it, and read it back, without naming it in `scratch`. It may write it in place only: to have the task rename a file over it, put it under a scratch folder, as `"result": "out/result.json"` with `"scratch": ["out/**"]`.
- `outputs`: globs of the files a build writes that the repo commits. `!` excludes. The stamp holds a hash of each file git sees that they match, and `check` fails on one edited, added or removed after the run. A file they match is never one of the same task's inputs, so a build does not make itself stale. Two tasks' `outputs` may not match one file: `run` and `check` exit 2 and name both tasks and the file, where it is in the tree or a run made it. The task may write them as it may its `scratch`, and `run` never removes or moves one. Keep them out of `.gitignore`: an ignored file cannot be an output, and a task whose `outputs` match no file git sees gets no stamp.
- `ci`: what a named runner, such as CI, does with a fresh stamp another runner wrote: `trust`, `confirm` (the default) or `rebuild`. See § Local stamps versus CI stamps. It is not part of the hash, so changing it leaves the stamp fresh.
- `local`: whether the check where no runner is named needs the task's stamp: `require` (the default) or `defer`, which leaves a missing or stale stamp to a named runner. See § Leaving a task to CI. It is not part of the hash either.
- `untraceable`: `true` for a task that cannot run enforced: one that runs strace or a debugger itself, since Linux gives a process one tracer, one that cannot do without io_uring, or one that mounts. See § A task that cannot be traced.

Stamps live in `.stamps/<task>.json` and are committed. Each holds the input hash, whether the run was enforced (`enforced`), the date, the result, and a per-file hash manifest so `check` can say which file changed. A build's stamp also holds a hash of its outputs and a manifest of them.

## Commands

Run the script with the repo as the working directory. A session and a workflow run the same copy of it, so they always agree on what a stamp means. The script needs Node 18 or later and git. To enforce a task's globs it needs Linux with Landlock ABI 2 or later (kernel 5.19), python3, and `strace` 5.15 or later. § Enforcement needs Linux says what happens without them.

Below, `stamp` stands for `node` followed by the script's path.

```bash
stamp check                              # gate: is every stamp fresh?
stamp check --require-enforced           # CI gate: also reject unenforced stamps, but a deferred task's where no runner is named
stamp check --require-runner=ci          # main gate: runner ci must have written the stamp, unless its task says trust
stamp run                                # run stale tasks enforced, write stamps
stamp run eval-summaries --force
stamp run --no-enforce                   # run with no Landlock, and write stamps that say so
stamp run --require-enforced             # write no stamp from a run that was not enforced, but an untraceable task's
stamp discover eval-summaries            # run one task unenforced, list what it read, write no stamp
stamp audit                              # rerun fresh tasks, fail if a stamp disagrees or is stale or missing
stamp list
stamp outputs --nul                      # the paths the fresh tasks' outputs match, for a commit step
```

`check` prints each task as `fresh`, `STALE` (the inputs changed), `MISSING` (no stamp), `UNREADABLE` (the stamp is there and is not a JSON object, as one left with merge conflict markers), or `ALTERED`: the inputs match the stamp and an output does not, so it was edited, added or removed after the run. It lists the files under each, and the stamp's path and fault for `UNREADABLE`. `check` and `audit` fail on an unreadable stamp whatever `local` and `STAMP_RUNNER` say, and `list` shows it as `unreadable`. `run` runs a task that is stale, missing, unreadable or altered, and writes a new stamp over an unreadable one, except where no stamp could be written at its path, as with a folder in its place. A deferred task leaves an unreadable stamp as it leaves a missing one, and `run` names the file and says to fix or delete it. Where no stamp could be written at the path, `run` fails for a deferred task too, and still runs the tasks that read its outputs. `check` says the same, and to run the task by name where `run` could write over the file. Where git fails as a command looks for the outputs that differ from the last commit, other than in a repo with no commit yet, the command exits 2 with git's message. A task that passes without writing the `result` it names, or leaves one that cannot be read, gets its stamp, with a note that names the path. Where no runner is named, a task whose `local` is `defer` prints `DEFERRED` in place of `STALE` or `MISSING`, and `check` does not fail for it. `run` with no task named skips it, and `list` shows it as `deferred`. See § Leaving a task to CI.

`discover` runs one task with no Landlock under strace and writes no stamp. It empties the task's scratch first, as `run` does, then lists the files the task read that its globs do not declare, and those they declare that it never read. It exits with the task's exit status. It takes exactly one task name and no flag, and exits 2 otherwise, or where strace is missing.

`outputs` prints the paths the `outputs` of each task with a fresh stamp match, among the files git sees, one a line, or ending in a NUL with `--nul`. A tracked output the run removed is printed too, so `git add -A` on the list stages the removal. A task whose stamp is not fresh prints nothing, so a failed build's files are not committed.

A flag the command does not take, or one missing its value, exits 2 and names it. So does a task whose `inputs`, `covered`, `scratch`, `env`, `tools` or `outputs` is not a list of strings, a task with a key not listed above, such as `output` for `outputs`, a `result` that is absolute, leads out of the repo or lies under `.git` or `.stamps`, a `scratch` or `outputs` glob that names a path under `.git` or `.stamps`, a `scratch` glob that matches a file git tracks, a task that is not an object, and a `stamp.config.json` that is not valid JSON. A glob may start with `./`, and matches the files it would match without it. The hash reads the globs as written, so changing that spelling makes the stamp stale once. A command the script does not have prints the usage and exits 2. The flags of an earlier version exit 2 and name the one that replaced them: `check --require-traced` is `--require-enforced`, `run --no-trace` is `--no-enforce`, and `run --strict` is `--require-enforced`.

The script carries a format version that is part of every input hash. It rises only when the hashing or coverage rules change, and then every stamp goes stale once. An update of the script that changes neither leaves stamps fresh.

## Workflow for adding a task

1. **Decide whether it belongs.** A task qualifies when it is expensive, its result depends only on repo files plus pinnable versions, and a rerun gives the same answer, or for a build, the same bytes. Read `references/task-types.md` for how evals, property tests, page tests, model checking and builds each fit, and how to pin them. Anything touching a live database, a deployed service or the clock stays an ordinary test.

2. **Write a first guess at the globs**, then run `stamp discover <task>`. It runs the task with nothing enforced and prints two lists:
   - *Read but not declared*. Add the path to `inputs`, or to `covered` if something hashed pins it. Do not reach for `covered` just to make the list shorter.
   - *Declared but never read* is advice. Narrow the globs to avoid needless reruns. Ignore it for inputs that exist to pin something else, such as a lockfile.

   Then `stamp run <task>`. The kernel refuses a read the globs do not declare, and the run ends `REFUSED` with the paths. It refuses a write outside the task's `scratch`, `outputs` and `result` too: the task goes on, and `run` prints the paths under a note. Name them in `scratch`, or in `outputs` where the repo commits them, or have the task write them elsewhere. A run that ends `CHANGED` changed what was there before it ran: § What an enforced task may write says what it may do.

3. **Commit the stamp with the change that made it stale**, and a build's outputs with it. The pleasant version is: edit, `run`, commit code, outputs and stamp together. A pre-commit hook or CI step running `check` catches a forgotten stamp, and an output edited by hand.

   Tasks run in the order `stamp.config.json` lists them, and tasks named on the command line run in that order too, each once. A task that reads what another writes lists those files in its `inputs` and must sit after it. Where a file in the tree that one task's `outputs` match is matched by the `inputs` of a task listed before it, `run` exits 2 before any task runs, with `list <writer> before <reader>` and the file. After each task runs, it holds the files the task made to the same rule, and stops the same way. The rule holds for the whole config, whichever tasks are named. Two tasks that read each other's outputs cannot be listed in order, so `run` refuses them. A later task that changes an earlier one's inputs through files its `outputs` do not match, such as its `scratch`, leaves that task `STALE`, and `run` exits 1. A task that got no stamp in the run may have left outputs that no stamp vouches for, so `run` does not run a task whose inputs hold one. It prints `BLOCKED` with the files, and exits 1.

4. **Wire the gates.** Copy `assets/github-workflow.yml` to `.github/workflows/stamp.yml` and adjust the lines marked ADJUST. Each job runs the repo's copy of the script. `stamp.ci.test.mjs` runs the workflow's steps from `assets/github-workflow.yml`, so change a step in both files. Every job sets up the same tools and sees the same variables, because a stamp hashes its task's `tools` output and `env` values: set what a task's `env` names in the workflow's top-level `env`, and keep the setup steps alike in every job. It has four jobs:
   - `stamp` on PRs and manual dispatch: runs stale tasks enforced, with `run --require-enforced`, commits the stamps onto the same branch with the outputs `stamp outputs` lists, then verifies. Manual dispatch (`gh workflow run stamp.yml --ref my-branch`) is how someone on a Mac gets an enforced, trusted run.
   - `fork` on PRs from a fork, which get a read-only token and so skip `stamp`: `check --require-enforced`, so a stale stamp fails on the PR and not on main.
   - `gate` on pushes to main: `check --require-enforced --require-runner=ci`. The runner is the `runner` field each stamp records from `STAMP_RUNNER`, and the workflow sets that to `ci` in every job.
   - `audit` nightly: reruns every task whose stamp is fresh, and fails if a rerun fails or writes an output whose bytes differ from the stamped one. The rerun's outputs stay in the working tree, so `git diff` shows how. Where a task names a `result` file, it prints a result that differs from the stamped one, and that alone does not fail the audit. It runs the tasks unenforced. This is what catches nondeterminism and anything enforcement does not see, and it is where exploratory twins run. A task whose stamp reads stale or missing there fails the audit, since it was not rerun. The usual cause is an `env` value or a tool set up in the `stamp` job and not in `audit`.

## What an enforced task may write

An enforced task may read the files its `inputs` and `covered` globs match, and its `scratch`, `outputs` and `result`. It may write only these:

- Files its `scratch` and `outputs` globs match. Under a folder a `P/**` glob names, it may make, rewrite, remove and rename files and folders. A file a glob names with no wildcard it may write in place.
- Its `result` file, in place.
- Anything outside the repo, but a new entry directly in a folder above the repo.

The kernel refuses any other write. A refused write alone does not stop a stamp: the task could not change the tree, so `run` prints the paths under a note and goes on. Most tasks then fail, since a program seldom goes on after a write it was refused. A refused read ends the run `REFUSED` with no stamp, whether the task passed or failed.

`.git` may be read, so `git status`, `git diff`, `git log` and `git ls-files` work in a task, and may not be written. `run` sets `GIT_OPTIONAL_LOCKS=0`, so `git status` does not try to refresh the index. A task that runs `git add`, `git commit` or `git config` fails. `.stamps` is like any file the globs do not declare, so a read of a stamp ends `REFUSED`.

Before the task runs, `run` sets up what it may write:

- It empties the task's scratch: it removes every file a `scratch` glob matches, links as links, and every folder under a `P/**` folder this leaves empty. `P` itself stays, or is made. A file a `!` pattern leaves out stays. So a read under scratch is a read of what this run wrote, and needs no `covered` glob. `discover`, `audit` and an unenforced run do the same, so a task behaves alike in each.
- It makes the `result` file empty, and makes empty each missing file a `scratch` or `outputs` glob names with no wildcard. After the run it removes each it made that the task left empty.
- It leaves outputs alone. `run` never removes or moves a file under `outputs`, before or after a task.

The kernel enforces what a task reads and writes. `run` also compares the tree after the task with the tree before it: it notes each file's inode, size, mode, times and link count before the task, and compares after it. That catches a change the kernel allows, such as a `chmod` or a `touch` of a declared input. The line is `CHANGED  <task>: what was there before the run differs after it.`, with the paths under it. A folder is held to being the same folder with the same mode and owner, since making a file in it changes its times. Another program that writes in the repo while the task runs, such as an editor or a dev server, ends the run the same way: stop it, or name what it writes in `scratch`. Scratch, outputs, the result file and the files `run`'s own output is sent to are left out of the comparison.

`run` does not start a task where it cannot list a folder in the repo, or look at a name in it, since what the folder holds is not known. The line is `UNLISTED <task>`, with the folders under it. Give the user that runs the task read and search access to the folder, or remove it.

`run` does not start a task where an undeclared file in the repo has a second name, a hard link, since the task could read it through a name outside the repo. The line is `LINKED   <task>`, with the files under it. Declare them, or remove the other name. A package manager that links from a store, as pnpm does into `node_modules`, makes every file there such a file, so a task that does not read the folder still names it in `covered`.

### Naming scratch and outputs

- Name a folder as `P/**`, or each file by its name. The kernel grants a whole folder only for a `P/**` glob. For a glob with a wildcard of another form, such as `logs/*.log` or `docs/*.html`, it grants only the files there when the run starts. So a scratch glob of that form matches nothing once `run` has emptied it, and an `outputs` glob of that form lets a build rewrite its outputs but not make a new one.
- A `!` pattern that could name a path under `P` takes the whole-folder grant from `P`, in `scratch` and `outputs` alike, so the task may write only the files there when the run starts. Keep `!` patterns out of a folder the task makes files in.
- A task may empty a scratch or output folder, and may not remove it. Where it tries, `run` prints `<task>: the task tried to remove or rename the folder dist, which its "outputs" names. An enforced task may empty such a folder and may not remove it. Change "rm -rf dist" to "find dist -mindepth 1 -delete".` So a build that clears its output folder first does it as `find dist -mindepth 1 -delete`.
- A file a glob names with no wildcard, and the `result` file, may be written or emptied in place, and not removed, or replaced by a rename. Where the task tries, `run` names the file and says to put it in a folder the task owns. Where such a file is missing, `run` makes it empty, dated long ago so a make-style build still builds it, and removes it after where the task left it empty. A tool that will not write over a file, as one that makes it with `O_EXCL` or `ln -s` does, fails on it, and an output meant to be empty is removed. Name such a file's folder as `P/**` instead.
- A task may make a folder or a file outside the repo, but not directly in a folder above the repo. Where it tries, `run` names the path. For a folder it prints the `mkdir -p` line to run before `stamp run`.
- Name only what the task writes. Never put a source file under `scratch`: `run` would remove it. A `scratch` glob that matches a file git tracks exits 2.
- A build that reads what it wrote last time reads its own outputs, so that file is no input. Build from the sources alone.
- `scratch` is part of the task's hash, so changing it makes the stamp stale.

An unenforced run, and a task marked `untraceable`, are held to none of this but the emptying of scratch, since nothing enforces the globs.

## Local stamps versus CI stamps

Anyone can run `stamp run` locally and commit the result. That is useful for iterating, and on a branch it is enough to make `check` pass. CI is the more trusted writer, because it enforces and runs in a clean, pinned environment. `STAMP_RUNNER` tells the script that it runs in CI: the workflow sets it to `ci`, and the script records it in each stamp it writes as the runner's name. A run with no name is the runner `local`.

A named runner skips a fresh stamp it wrote itself. A fresh stamp another runner wrote it handles as the task's `ci` key says:

| `ci` | What the named runner does | Suits |
|---|---|---|
| `trust` | Skips the task, as it skips its own fresh stamp. | A repo whose authors build in a pinned environment it trusts, such as a cloud session, and wants no second run. |
| `confirm` | Runs the task again. Where every output matches the stamped one, it writes its own stamp. Where one differs, `run` prints `DIFFERS` with the task and each output that differs, writes no stamp, and exits 1. | A build that gives the same bytes on any machine, such as generated code and data tables. A difference means the author's environment is off or the build does not repeat. |
| `rebuild` | Runs the task again, keeps the outputs the rerun wrote, and writes its own stamp. | Screenshots and rendered assets, which differ between machines by fonts and rendering, so CI builds the ones that ship. |

- **The default is `confirm`.** A task with no `ci` key behaves as `confirm`. A task with no `outputs` has nothing to compare, so `confirm` and `rebuild` both run it again and write the stamp.
- **A failed `confirm`** leaves the stamp file as it was and the rerun's outputs in the working tree, so `git diff` shows the difference. The task then reads `ALTERED`, so `outputs` prints none of its paths and the workflow's commit step commits nothing for it. A later task whose inputs hold those outputs is not run, and ends `BLOCKED`.
- **A missing or stale stamp** is run and stamped whatever the key says, and its outputs are committed with it. Nobody settled on any bytes, so there is nothing to compare.
- **An unenforced stamp.** A run that can enforce still reruns a fresh unenforced stamp. Where a named runner does that to another runner's stamp, `rebuild` keeps the rerun's outputs, and `trust` and `confirm` are held to `confirm`. So is `--force`.
- **The key is not part of the hash**, so changing it leaves every stamp fresh. With no runner named it changes nothing. A value other than the three exits 2.

The effect is that a locally written stamp is confirmed or replaced by a CI one the first time the branch goes through the `stamp` job, unless its task says `trust`, and the main gate only accepts stamps that runner `ci` wrote. A `trust` stamp stays as its author wrote it, and `--require-runner` passes it whoever its runner is. And since the key is not in the hash, a pull request that sets a task to `trust` keeps its stamp fresh with nothing rerun: review that change as you would a hand-written stamp.

Things to tell the user when wiring this up:

- **Pushes with the default token do not trigger workflows.** The stamp commit would land on the PR with no checks against it. The example workflow takes an optional `STAMP_PUSH_TOKEN` secret (GitHub App token or fine-grained PAT) so the push triggers a normal rerun, which finds everything fresh and commits nothing.
- **The runner check stops accidents, not forgery.** Anyone can set `STAMP_RUNNER=ci` and commit the stamp. If stamps need to resist a deliberate liar, make the bot the only identity allowed to push to `.stamps/`, with a ruleset or CODEOWNERS on that path. The same goes for a pull request that sets a task's `ci` to `trust`, since the gate then passes that task's stamp whoever wrote it.
- **Cost moves to CI.** A locally stamped task runs once more in CI, unless it says `trust`. For an expensive eval, skip the local full run and dispatch the workflow instead.
- **Self-hosted runners** need a kernel with Landlock ABI 2 or later, python3, and ptrace permitted in the container for `strace` to work. Verify with a one-task run before relying on it.

## Leaving a task to CI

A machine that cannot run a task cannot write its stamp: it lacks the toolchain, a key the task needs, or Linux. Where `check` runs in a pre-commit hook or before a push, such a machine is blocked on every change to the task's inputs, though the `stamp` job would run the task and commit the stamp. A task with `"local": "defer"` lets it through.

`local` is read only where no runner is named, which is where `STAMP_RUNNER` is unset, empty or `local`:

| `local` | What the script does where no runner is named |
|---|---|
| `require` | `check` fails on a missing or a stale stamp, and `run` runs the task. This is the default. |
| `defer` | `check` prints a missing or a stale stamp as `DEFERRED`, says a named runner will run the task, and does not fail for it. `check --require-enforced` prints a fresh unenforced stamp the same way. `run` with no task named skips the task and says so. |

- **Only outputs something vouches for are left.** A deferred task is left to a named runner only while each file its `outputs` match is the one its stale stamp holds or, for a file the stamp does not hold and for every file where there is no stamp, the one git has committed. A file its `outputs` no longer match is not compared, so narrowing them leaves the task deferred. Where one differs, as after an edit by hand or a failed run, `check` prints `STALE` or `MISSING` with the outputs that differ and fails, and `run` runs the task. Once such a file is committed, git holds it, so where no stamp holds it the local check no longer sees it. The `stamp` job then runs the task and commits what it builds, and the gate on main fails until it has.
- **A deferred task can still be run by hand.** `run` with the task named runs it and stamps it as any other. With no task named, `run` does not rerun a fresh deferred task either: not with `--force`, and not to replace an unenforced stamp with an enforced one, which the named runner does. So `check --require-enforced` does not fail on that unenforced stamp where no runner is named, and does where one is.
- **A skipped deferred task blocks nothing.** Its outputs in the tree are the ones its stamp or git holds, so a task that reads them stays fresh, or runs as it would with no deferred task. It reads stale once a named runner rebuilds them, and runs again there.
- **`ALTERED` still fails.** A deferred task whose inputs match its stamp and whose outputs do not was edited by hand or half committed.
- **A named runner ignores the key.** The `stamp` job runs a deferred task and commits its stamp and outputs, and the `fork` and `gate` jobs fail where the stamp is still missing or stale.
- **A pull request from a fork cannot leave a task to CI,** because its job cannot push a stamp. Its author runs the task by name enforced, or a maintainer pushes the branch to the repo. A local `check --require-enforced` passes the task's unenforced stamp, and the `fork` job, where a runner is named, fails it.
- **The key is not part of the hash,** so changing it leaves every stamp fresh. A value other than the two exits 2.

Defer a task that some authors cannot run where they work. Keep `require` where every author can run it, so a stale stamp is caught before the push.

`local` and `ci` are independent, and every pair is valid:

| `local` | `ci` | Who builds |
|---|---|---|
| `require` | `trust` | The author. CI checks only the hashes. |
| `require` | `confirm` | The author, and CI must get the same outputs. |
| `require` | `rebuild` | The author builds and looks at the result before pushing. CI builds the outputs that ship. |
| `defer` | `trust` | Whoever runs the task first. |
| `defer` | `confirm` | Either. Where the author built, CI must get the same outputs. |
| `defer` | `rebuild` | CI. A local build is a preview. |

Two things follow from `require` with `rebuild`:

- The outputs that ship are the ones CI built, after the author last looked, so the last look at them is on the pull request.
- Each change commits the outputs twice on the branch, once from the author and once from CI.

## Concurrent PRs

This is the main operational cost of keeping results in git, so explain it when setting the tier up.

**Two PRs change inputs of the same task.** Each restamps, so both edit the same stamp file and the second to merge gets a git conflict on it, even when the source changes themselves merge cleanly. That is correct, because the combined inputs have never been tested together, but it means PRs sharing a task are forced through one at a time, each rerunning the task after the one before it lands. To resolve: merge or rebase onto main, take either side of the stamp file (its contents do not matter, it will be stale), push, and let the `stamp` job rerun. GitHub does not run `pull_request` workflows on a PR that has conflicts, so CI cannot fix this by itself. Something has to do the merge first: a person, or the agent that owns the PR. In an agent-run repo, write that resolution into the agent's instructions.

**One PR changes what a task covers while another changes files it now covers.** For example PR A adds a new task or widens a glob, and PR B edits a file inside it without knowing. The stamp files do not conflict, both PRs pass, and the stamp is stale once both are on main. The `gate` job then fails on main. Nothing wrong has shipped unnoticed, since the failure is loud, but main is red until someone restamps through a PR.

**Ways to handle it, cheapest first:**

- Accept it. Let the main gate fail and have a person or agent open a restamp PR. Reasonable when it is rare and something is watching main.
- Keep tasks narrow. One task per eval suite or per page means fewer PRs share a stamp, so fewer conflicts.
- A merge queue, where available. It tests each PR on top of main plus the PRs ahead of it, so the stale case is caught before landing. It queues every PR regardless of which files it touches, and the queue's temporary branch cannot take a stamp commit, so a stale stamp there ejects the PR from the queue to be restamped. It prevents red main; it does not remove the rerun.
- "Require branches to be up to date" also prevents the stale case, at the price of serialising every PR in the repo and not just those sharing a task. On a busy repo that is usually too slow to be worth it.

## Enforcement needs Linux

Landlock is a Linux feature. `run` enforces a task's globs where the kernel has Landlock ABI 2 or later (5.19), and python3 and `strace` 5.15 or later are there. ABI 3 (6.2) is advised: before it, the kernel does not hold truncation to the rules. Most containers and cloud agent sessions have all of these. Where one is missing, as on macOS, `run` says which, runs the task unenforced, and writes a stamp marked `"enforced": false`. `check --require-enforced` rejects those, except a deferred task's where no runner is named, and a later `run` that can enforce reruns them. So a Mac can do the cheap check and quick unenforced iterations, and the stamp that main relies on comes from an enforced run.

## A task that cannot be traced

Linux lets one tracer trace a process. A task that runs strace or a debugger itself fails under the strace that `run` uses to read the refusals. So does a task that cannot do without io_uring, which `run` turns off. A task that mounts, as one that runs its steps in a sandbox does, fails, since an enforced task may not mount. Give such a task `"untraceable": true`, and only such a task.

- `run` runs it unenforced on every platform, with and without `--require-enforced`, and its stamp says `"untraceable": true` beside `"enforced": false`.
- `check --require-enforced` takes that stamp, and `check` marks it `UNTRACEABLE` so a reader sees which stamps nothing enforced. The key is part of the hash, so taking it out makes the stamp stale.
- A task without the key is unchanged: a stamp written with `--no-enforce` is still refused by `check --require-enforced`, except that of a deferred task where no runner is named. See § Leaving a task to CI.

What it gives up: nothing holds the task to its globs, so a file the globs miss can change without making the stamp stale. Give such a task whole folders as `inputs`, not a guess at single files.

Where the task's own tooling knows its dependency graph better than a run does, prefer that as a second source. Page tests are the main case: a dev server reads everything, so ask the bundler which modules a page imports. See `references/task-types.md`.

## What enforcement does not see

State these limits to the user when setting the tier up, because they decide what needs pinning by hand:

- **Non-file inputs.** Model versions behind an alias, remote APIs, time, randomness. Pin them through `env` or `tools`, or make them files.
- **Folder listings, and stat and existence checks.** A task may list any folder and stat any file. A task that globs a folder at runtime depends on which files exist, so cover the whole folder in `inputs` so a new file changes the hash. A task that looks for a file, as config discovery does, and acts on whether it is there, is not refused.
- **Files outside the repo** may be read and written freely, on the basis that `tools` pins them. Only a new entry directly in a folder above the repo is refused.
- **Content read through git.** A task may read `.git`, so one that reads a file through git, as `git show HEAD:file`, `git cat-file` and `git archive` do, reads nothing the stamp records. Where the file is not also in `inputs`, a commit that changes it leaves the task fresh. Read the file from the working tree, or give the task an input that changes whenever the content does.
- **`git status` and `git diff` over the work tree.** git reads a file whose index entry it cannot trust, and an undeclared one is refused, so it can print wrong output, and the run ends `REFUSED`. Run them over declared files only, or declare the tree. No glob can declare `.stamps`, so one that reads a stamp, as `git diff` does where a stamp was rewritten at the same size, ends `REFUSED` too. In a fresh clone, run `git update-index -q --refresh` before `stamp run`, at least a second after the checkout wrote the files, so git does not read every tracked file again.
- **A daemon started before the run.** Gradle, nx and turbo can hand work to a daemon that was already running, and the kernel does not hold the daemon to the task's globs. Turn the daemon off for the task, with `--no-daemon` or the tool's own switch.
- **`chmod` and `touch` on declared inputs.** The kernel allows them. The tree check catches them, and the run ends `CHANGED`.
- **What an earlier run left under outputs.** A task may read its outputs, so a build that reads what it wrote last time has an input no hash pins. Build from the sources alone.
- **A link in the repo.** A link gets no rule of its own. A read through it is a read of the file it reaches, so declare that file. A link that leads out of the repo reaches a file outside, which is not held.
- **A second mount of the repo.** A path to the repo's files through another mount, made before the run, is not held to the task's globs. A task reads through it only where something names that path.
- **A linked git worktree.** Its git folder lies outside the repo, so a task in it may write there.
- **Output sent through `/dev/stdout` or `/dev/stderr`.** Where `run`'s own output goes to a file in the repo, as with `stamp run > run.log`, the task may write through the descriptor it was given. Opening `/dev/stderr` again opens the file by its name, which the kernel refuses. Send the output outside the repo, or to a file a `scratch` glob names.
- **A warm cache outside the repo.** A tool that answers from its own cache does not read the files it would have read. Turn the cache off for the task, as `go test -count=1` does.
- **`.stamps`** is never an input, and an enforced task may not read it, so a task that reads stamps ends `REFUSED`.
- **A process the task leaves running.** An enforced run waits for every process the task starts, even one it detaches, so `setsid sleep 3 &` makes `run` take 3 seconds. Do not leave a process running past the end of the task.
- **Unenforced runs** are held to none of this: nothing checks what the task read or wrote.
- **Nondeterminism.** A flaky pass gets frozen. Only `audit` finds this.

What enforcement stops, besides an undeclared read:

- A new entry directly in a folder above the repo.
- A rename into place of a `result` or a single output outside a scratch folder.
- A mount, and anything else the kernel refuses a Landlock domain, such as gaining privileges through a setuid program.
- A task that goes on after a refusal. An enforced run may stop at the first refusal, since most programs fail where a read or a write fails. `discover` lists every undeclared read in one go.

## Keeping it honest

- A stamp is a claim anyone can type. See "Local stamps versus CI stamps" for how the workflow narrows that.
- When `audit` reports a disagreement, demote the task to always-run until the cause is found. Do not just restamp it.
- Give each stamped task an exploratory twin that is reported but does not gate: fresh seeds for property tests, the newest model for evals, the newest browser for page tests. The stamp says the task passed under pinned conditions; the twin says when those conditions are going stale.

## Changing the script

The `stamp*.test.mjs` files, beside the script, test it and the example workflow's steps. Each file's first lines say which part it tests, and `stamp.helpers.mjs` holds what they share. They need Node, git and bash, and the enforced cases need what § Enforcement needs Linux names and skip without it, build their repos in temporary folders, and reach no network. Run them with `node --test` and their paths. Write the failing case first, then change the script.

## Running it here

Replace each line with this repo's own.

- **Script:** where the repo keeps `stamp.mjs`, such as `.claude/skills/stamped-tasks/stamp.mjs`. The workflow's `STAMP` names the same path.
- **Test:** the command that runs the `stamp*.test.mjs` files, and whether the repo's own test command includes them.
- **Workflow:** the file the gates run from, such as `.github/workflows/stamp.yml`, and the runner name its `STAMP_RUNNER` sets, which the gate on main passes to `--require-runner`.
