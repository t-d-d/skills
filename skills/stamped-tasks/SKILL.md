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

2. **Coverage** (inside `run`, only when a task actually executes). Run the task in the full tree under a file-access trace and compare what it read with what the globs declare. A file read but not declared means the freshness check has a blind spot, so no stamp is written. A file the task made that git sees, and that no glob names, would be committed with nothing to vouch for it, so no stamp is written for that either. This is what makes the globs trustworthy instead of hopeful.

The trace is read against the tree as it stood before the run. That only works while the tree stays as it was, so a traced task may not change what was there before it ran. § What a traced task may not change gives the rule.

Coverage is re-verified on every full run, and a full run happens when the inputs change, or when an output no longer matches the stamp. A deterministic task whose inputs are unchanged reads the same files again, so a trace from the last run stays valid until the next one replaces it.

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
- `scratch`: globs of files and folders the task may remove, rename and rewrite, such as a report or a build folder left by an earlier run. `!` excludes. Keep them out of `inputs`. See § What a traced task may not change.
- `env`: variable names whose values affect the result. Values are hashed, never stored.
- `tools`: commands whose output pins a version (`node --version`, `npx playwright --version`). The hash covers what each prints on stdout and on stderr, and its exit status, so `java -version`, which prints on stderr, pins too. A tool must print the same on each call: one whose stderr holds a process id or a first-run notice ends its task `UNSTABLE`. A tool that exits non-zero or cannot be found gives its task no stamp: `run` prints `TOOL` with the task, the tool and the first line of its error, does not run the task, and exits 1. `check` reads a stamp whose tool now fails as stale, and names the tool in the drift.
- `result`: optional file the task writes (scores, counts). It is copied into the stamp so drift shows up in the git diff. Exclude it from `inputs`. The task may rewrite it without naming it in `scratch`. A task that reads it back names it in `covered`, as a read under scratch needs.
- `outputs`: globs of the files a build writes that the repo commits. `!` excludes. The stamp holds a hash of each file git sees that they match, and `check` fails on one edited, added or removed after the run. A file they match is never one of the same task's inputs, so a build does not make itself stale. Two tasks' `outputs` may not match one file: `run` and `check` exit 2 and name both tasks and the file, where it is in the tree or a run made it. The task may remove, rename and rewrite them, as it may its `scratch`. Keep them out of `.gitignore`: an ignored file cannot be an output, and a task whose `outputs` match no file git sees gets no stamp.
- `ci`: what a named runner, such as CI, does with a fresh stamp another runner wrote: `trust`, `confirm` (the default) or `rebuild`. See § Local stamps versus CI stamps. It is not part of the hash, so changing it leaves the stamp fresh.
- `local`: whether the check where no runner is named needs the task's stamp: `require` (the default) or `defer`, which leaves a missing or stale stamp to a named runner. See § Leaving a task to CI. It is not part of the hash either.
- `untraceable`: `true` for a task that cannot run under a trace: one that runs strace or a debugger itself, since Linux gives a process one tracer, one that cannot do without io_uring, or one that mounts. See § A task that cannot be traced.

Stamps live in `.stamps/<task>.json` and are committed. Each holds the input hash, whether the run was traced, the date, the result, and a per-file hash manifest so `check` can say which file changed. A build's stamp also holds a hash of its outputs and a manifest of them.

## Commands

Run the script with the repo as the working directory. A session and a workflow run the same copy of it, so they always agree on what a stamp means. The script needs Node 18 or later and git, and `strace` 5.9 or later on Linux for tracing.

Below, `stamp` stands for `node` followed by the script's path.

```bash
stamp check                              # gate: is every stamp fresh?
stamp check --require-traced             # CI gate: also reject untraced stamps, but a deferred task's where no runner is named
stamp check --require-runner=ci          # main gate: runner ci must have written the stamp, unless its task says trust
stamp run                                # run stale tasks under a trace, write stamps
stamp run eval-summaries --force
stamp run --strict                       # also fail on probes, and refuse to stamp untraced (so no --no-trace), except an untraceable task
stamp audit                              # rerun fresh tasks, fail if a stamp disagrees or is stale or missing
stamp list
stamp outputs --nul                      # the paths the fresh tasks' outputs match, for a commit step
```

`check` prints each task as `fresh`, `STALE` (the inputs changed), `MISSING` (no stamp), `UNREADABLE` (the stamp is there and is not a JSON object, as one left with merge conflict markers), or `ALTERED`: the inputs match the stamp and an output does not, so it was edited, added or removed after the run. It lists the files under each, and the stamp's path and fault for `UNREADABLE`. `check` and `audit` fail on an unreadable stamp whatever `local` and `STAMP_RUNNER` say, and `list` shows it as `unreadable`. `run` runs a task that is stale, missing, unreadable or altered, and writes a new stamp over an unreadable one, except where no stamp could be written at its path, as with a folder in its place. A deferred task leaves an unreadable stamp as it leaves a missing one, and `run` names the file and says to fix or delete it. Where no stamp could be written at the path, `run` fails for a deferred task too, and still runs the tasks that read its outputs. `check` says the same, and to run the task by name where `run` could write over the file. Where git fails as a command looks for the outputs that differ from the last commit, other than in a repo with no commit yet, the command exits 2 with git's message. A task that passes without writing the `result` it names, or leaves one that cannot be read, gets its stamp, with a note that names the path. Where no runner is named, a task whose `local` is `defer` prints `DEFERRED` in place of `STALE` or `MISSING`, and `check` does not fail for it. `run` with no task named skips it, and `list` shows it as `deferred`. See § Leaving a task to CI.

`outputs` prints the paths the `outputs` of each task with a fresh stamp match, among the files git sees, one a line, or ending in a NUL with `--nul`. A tracked output the run removed is printed too, so `git add -A` on the list stages the removal. A task whose stamp is not fresh prints nothing, so a failed build's files are not committed.

A flag the command does not take, or one missing its value, exits 2 and names it. So does a task whose `inputs`, `covered`, `scratch`, `env`, `tools` or `outputs` is not a list of strings, a task with a key not listed above, such as `output` for `outputs`, a `result` that is absolute, leads out of the repo or lies under `.git` or `.stamps`, a task that is not an object, and a `stamp.config.json` that is not valid JSON. A glob may start with `./`, and matches the files it would match without it. The hash reads the globs as written, so changing that spelling makes the stamp stale once. A command the script does not have prints the usage and exits 2.

The script carries a format version that is part of every input hash. It rises only when the hashing or coverage rules change, and then every stamp goes stale once. An update of the script that changes neither leaves stamps fresh.

## Workflow for adding a task

1. **Decide whether it belongs.** A task qualifies when it is expensive, its result depends only on repo files plus pinnable versions, and a rerun gives the same answer, or for a build, the same bytes. Read `references/task-types.md` for how evals, property tests, page tests, model checking and builds each fit, and how to pin them. Anything touching a live database, a deployed service or the clock stays an ordinary test.

2. **Write a first guess at the globs**, then run `stamp run <task>` and let the trace correct you. A run that ends `CHANGED` broke the rule in § What a traced task may not change: fix that first, since such a run lists no reads. Then read the lists it prints:
   - *Read but not declared* blocks the stamp. Add the path to `inputs`, or to `covered` if something hashed pins it. Do not reach for `covered` just to make the message go away.
   - *Made but not declared* blocks the stamp. It lists each file the task made that git sees and that no glob names. List it in `outputs` where the repo commits it, in `scratch` where it does not, or have git ignore it.
   - *Probed but absent* lists paths the task looked for that do not exist and fall outside the globs (config discovery, module resolution). If one appeared later it could change the result without changing the hash. Widen `inputs` to include the path (a glob can match a file that does not exist yet) or accept it knowingly. `--strict` turns these into failures.
   - *Declared but never read* is advice. Narrow the globs to avoid needless reruns. Ignore it for inputs that exist to pin something else, such as a lockfile.
   - *Matched by "outputs" and not written by this run* is advice too. An earlier build may have left the file. Delete it, or have the build clear its output folder first.

3. **Commit the stamp with the change that made it stale**, and a build's outputs with it. The pleasant version is: edit, `run`, commit code, outputs and stamp together. A pre-commit hook or CI step running `check` catches a forgotten stamp, and an output edited by hand.

   Tasks run in the order `stamp.config.json` lists them, and tasks named on the command line run in that order too, each once. A task that reads what another writes lists those files in its `inputs` and must sit after it. Where a file in the tree that one task's `outputs` match is matched by the `inputs` of a task listed before it, `run` exits 2 before any task runs, with `list <writer> before <reader>` and the file. After each task runs, it holds the files the task made to the same rule, and stops the same way. The rule holds for the whole config, whichever tasks are named. Two tasks that read each other's outputs cannot be listed in order, so `run` refuses them. A later task that changes an earlier one's inputs through files its `outputs` do not match, such as its `scratch`, leaves that task `STALE`, and `run` exits 1. A task that got no stamp in the run may have left outputs that no stamp vouches for, so `run` does not run a task whose inputs hold one. It prints `BLOCKED` with the files, and exits 1.

4. **Wire the gates.** Copy `assets/github-workflow.yml` to `.github/workflows/stamp.yml` and adjust the lines marked ADJUST. Each job runs the repo's copy of the script. `stamp.ci.test.mjs` runs the workflow's steps from `assets/github-workflow.yml`, so change a step in both files. Every job sets up the same tools and sees the same variables, because a stamp hashes its task's `tools` output and `env` values: set what a task's `env` names in the workflow's top-level `env`, and keep the setup steps alike in every job. It has four jobs:
   - `stamp` on PRs and manual dispatch: runs stale tasks under a trace, commits the stamps onto the same branch with the outputs `stamp outputs` lists, then verifies. Manual dispatch (`gh workflow run stamp.yml --ref my-branch`) is how someone on a Mac gets a traced, trusted run.
   - `fork` on PRs from a fork, which get a read-only token and so skip `stamp`: `check --require-traced`, so a stale stamp fails on the PR and not on main.
   - `gate` on pushes to main: `check --require-traced --require-runner=ci`. The runner is the `runner` field each stamp records from `STAMP_RUNNER`, and the workflow sets that to `ci` in every job.
   - `audit` nightly: reruns every task whose stamp is fresh, and fails if a rerun fails or writes an output whose bytes differ from the stamped one. The rerun's outputs stay in the working tree, so `git diff` shows how. Where a task names a `result` file, it prints a result that differs from the stamped one, and that alone does not fail the audit. This is what catches nondeterminism and anything the trace cannot see, and it is where exploratory twins run. A task whose stamp reads stale or missing there fails the audit, since it was not rerun. The usual cause is an `env` value or a tool set up in the `stamp` job and not in `audit`.

## What a traced task may not change

A traced task may not remove, rename, replace, write or hard link anything that was there before it ran, or change its mode or times. A task that does gets no stamp. Four places are exempt: `.git`, `.stamps`, and what the task's `scratch` and `outputs` globs match. The `result` file counts as scratch.

A traced task may make new files, folders and links anywhere in the repo. But a file it makes that git sees at the end, outside its `outputs`, its `scratch` and its `result`, is one the repo would commit with no stamp vouching for it. `run` lists it as made but not declared, and writes no stamp. A file git ignores, and one the task made and removed again, needs no naming.

The two rules meet at the run's start. What was there before it is held by the first rule, and what was not by the second, so between them a traced task changes nothing git sees outside the places it names. `outputs` and `scratch` are exempt from both. Under each the difference is what the stamp does with the files: it hashes what `outputs` matches, so `check` sees it change, and ignores what `scratch` matches.

The rule is what lets one pass over the trace say what the task read. While nothing from before the run has moved, a path means the same file at every call.

`run` holds a task to the rule twice:

- From the trace. The first call that breaks the rule ends the reading, and the line names what the call did, the path and the call: `CHANGED  <task>: the task renamed src/a.txt, which was there before the run (rename). No stamp written.` Nothing the task read is listed for that run.
- From the tree. `run` notes each file's inode, size, mode, times and link count before the task, and compares after it. That catches a change the reading of the trace does not look for, such as a write through a memory mapping, a `chmod` or a `touch`. The line is `CHANGED  <task>: what was there before the run differs after it.`, with the paths under it. A folder is held to being the same folder with the same mode and owner, since making a file in it changes its times. Another program that writes in the repo while the task runs, such as an editor or a dev server, ends the run the same way: stop it, or name what it writes in `scratch`.

Two things are left out of the second check:

- A file that only gained or lost a name was not written, and is not listed. A package manager that hard links a file from its store a second time does that, and so does a name removed outside the repo. Where the task read a name it hard linked in from outside the repo, the file from before the run that has the same inode is the one it read, so declare it. Where the task removed that name again before it ended, the name cannot be matched, and a file from before the run that it was a second name of is listed as changed.
- What `run` itself writes may change: a file its own output is sent to, as with `stamp run > run.log`, also where the task writes there through `/dev/stderr`, and the folder it keeps the trace in, where the temporary folder is inside the repo. A program that `run`'s output is piped to is not traced, so `stamp run | tee run.log` with `run.log` in the repo ends `CHANGED`: send the output there with `>`, or keep the log outside the repo.

A file from before the run that `run`'s own input comes from, as with `stamp run < data.txt`, is read. One under scratch is matched by its inode, so it alone is listed, not all its glob held.

So these get no stamp, however the tree stands when the task ends:

- A task that moves a file away and puts it back, or runs `git stash` or `git checkout -- <file>`. Have the task work on a copy it makes.
- A task that rewrites a file a run before it left, such as a cache, a build folder, a coverage report or `__pycache__`. Name it in `scratch`, or in `outputs` where the repo commits it.
- A task that edits a tracked file in place, such as a formatter with a write flag or a snapshot update. Run the checking form of the tool.
- A task that makes a hard link to a file from before the run, or sets its mode or times. Have it copy the file.

`run` does not start a task where it cannot list a folder in the repo, or look at a name in it, since what the folder holds is not known. The line is `UNLISTED <task>`, with the folders under it. Give the user that runs the task read and search access to the folder, or remove it.

### Naming scratch and outputs

`outputs` is held to all that follows, as `scratch` is. A read of an output that was there before the run is a read of every file the glob held, so a build that reads what it wrote last time gets no stamp: that file is no input. Build from the sources alone. A build that reads back a file it has just written does the same where an earlier run left outputs there. Have it build in a scratch folder that git ignores and copy or rename the files into place.

- `scratch` takes globs, as `inputs` does. `"dist/**"` lets the task change every file under `dist`. A glob that takes everything under a folder takes the folder too, so the task may remove `dist` whole and make it again.
- Name only what the task writes. A file under scratch is one whose changes `run` does not look at, so never put a source file there.
- A read under a scratch glob is a read of every file the glob held before the run, even after the task removed them. The task may rename what is there, so a name does not say which file it reads. The same holds for a read through a link under scratch. Where the task moved or linked a name from one scratch glob into another, a read under the second is a read of what both held. So a task that reads under its scratch, on a tree where an earlier run left files there, shows them as read but not declared. Add the glob to `covered` as well. What makes that safe is a task that empties its scratch before it reads from it, as `rm -rf dist && npm run build` does: every file it then reads there is one it made. A task that reads a cache an earlier run left has an input no hash pins, so say that when you add the glob.
- A scratch glob that held nothing before the run gives no read. A clean checkout in CI is the usual case, so a task can pass there and still need `covered` on a laptop.
- Nothing leaves scratch for another place in the repo by a rename or a hard link, not for `.git` or `.stamps` either, from where it could come out again unseen. A task that builds a file in scratch and renames it to a place outside gets no stamp, since what the file holds is not known. Copying a file out is fine. A rename or a hard link out of `.git` or `.stamps` is allowed, as a local `git clone` makes, since nothing read under them counts.
- A name may leave scratch for outside the repo, as pip moves the scripts of a package it removes to a temporary folder. It is held to the same there: a read of it, or through it, is a read of the glob it left, and a rename or a hard link that brings it, or what is under it, back into the repo outside scratch gets no stamp.
- A glob takes a folder only when it takes everything under it. `"tmp/*"` lets the task change the files in `tmp` and not `tmp` itself. A folder that held, before the run, a file a `!` pattern leaves out is not scratch either, so the task may not remove or rename it. The `result` file is scratch whatever a `!` pattern says.
- `scratch` is part of the task's hash, so changing it makes the stamp stale.

An untraced run, and a task marked `untraceable`, are not held to the rule, since no trace is read.

## Local stamps versus CI stamps

Anyone can run `stamp run` locally and commit the result. That is useful for iterating, and on a branch it is enough to make `check` pass. CI is the more trusted writer, because it traces and runs in a clean, pinned environment. `STAMP_RUNNER` tells the script that it runs in CI: the workflow sets it to `ci`, and the script records it in each stamp it writes as the runner's name. A run with no name is the runner `local`.

A named runner skips a fresh stamp it wrote itself. A fresh stamp another runner wrote it handles as the task's `ci` key says:

| `ci` | What the named runner does | Suits |
|---|---|---|
| `trust` | Skips the task, as it skips its own fresh stamp. | A repo whose authors build in a pinned environment it trusts, such as a cloud session, and wants no second run. |
| `confirm` | Runs the task again. Where every output matches the stamped one, it writes its own stamp. Where one differs, `run` prints `DIFFERS` with the task and each output that differs, writes no stamp, and exits 1. | A build that gives the same bytes on any machine, such as generated code and data tables. A difference means the author's environment is off or the build does not repeat. |
| `rebuild` | Runs the task again, keeps the outputs the rerun wrote, and writes its own stamp. | Screenshots and rendered assets, which differ between machines by fonts and rendering, so CI builds the ones that ship. |

- **The default is `confirm`.** A task with no `ci` key behaves as `confirm`. A task with no `outputs` has nothing to compare, so `confirm` and `rebuild` both run it again and write the stamp.
- **A failed `confirm`** leaves the stamp file as it was and the rerun's outputs in the working tree, so `git diff` shows the difference. The task then reads `ALTERED`, so `outputs` prints none of its paths and the workflow's commit step commits nothing for it. A later task whose inputs hold those outputs is not run, and ends `BLOCKED`.
- **A missing or stale stamp** is run and stamped whatever the key says, and its outputs are committed with it. Nobody settled on any bytes, so there is nothing to compare.
- **An untraced stamp.** A run that can trace still reruns a fresh untraced stamp. Where a named runner does that to another runner's stamp, `rebuild` keeps the rerun's outputs, and `trust` and `confirm` are held to `confirm`. So is `--force`.
- **The key is not part of the hash**, so changing it leaves every stamp fresh. With no runner named it changes nothing. A value other than the three exits 2.

The effect is that a locally written stamp is confirmed or replaced by a CI one the first time the branch goes through the `stamp` job, unless its task says `trust`, and the main gate only accepts stamps that runner `ci` wrote. A `trust` stamp stays as its author wrote it, and `--require-runner` passes it whoever its runner is. And since the key is not in the hash, a pull request that sets a task to `trust` keeps its stamp fresh with nothing rerun: review that change as you would a hand-written stamp.

Things to tell the user when wiring this up:

- **Pushes with the default token do not trigger workflows.** The stamp commit would land on the PR with no checks against it. The example workflow takes an optional `STAMP_PUSH_TOKEN` secret (GitHub App token or fine-grained PAT) so the push triggers a normal rerun, which finds everything fresh and commits nothing.
- **The runner check stops accidents, not forgery.** Anyone can set `STAMP_RUNNER=ci` and commit the stamp. If stamps need to resist a deliberate liar, make the bot the only identity allowed to push to `.stamps/`, with a ruleset or CODEOWNERS on that path. The same goes for a pull request that sets a task's `ci` to `trust`, since the gate then passes that task's stamp whoever wrote it.
- **Cost moves to CI.** A locally stamped task runs once more in CI, unless it says `trust`. For an expensive eval, skip the local full run and dispatch the workflow instead.
- **Self-hosted runners** need ptrace permitted in the container for `strace` to work. Verify with a one-task run before relying on it.

## Leaving a task to CI

A machine that cannot run a task cannot write its stamp: it lacks the toolchain, a key the task needs, or Linux. Where `check` runs in a pre-commit hook or before a push, such a machine is blocked on every change to the task's inputs, though the `stamp` job would run the task and commit the stamp. A task with `"local": "defer"` lets it through.

`local` is read only where no runner is named, which is where `STAMP_RUNNER` is unset, empty or `local`:

| `local` | What the script does where no runner is named |
|---|---|
| `require` | `check` fails on a missing or a stale stamp, and `run` runs the task. This is the default. |
| `defer` | `check` prints a missing or a stale stamp as `DEFERRED`, says a named runner will run the task, and does not fail for it. `check --require-traced` prints a fresh untraced stamp the same way. `run` with no task named skips the task and says so. |

- **Only outputs something vouches for are left.** A deferred task is left to a named runner only while each file its `outputs` match is the one its stale stamp holds or, for a file the stamp does not hold and for every file where there is no stamp, the one git has committed. A file its `outputs` no longer match is not compared, so narrowing them leaves the task deferred. Where one differs, as after an edit by hand or a failed run, `check` prints `STALE` or `MISSING` with the outputs that differ and fails, and `run` runs the task. Once such a file is committed, git holds it, so where no stamp holds it the local check no longer sees it. The `stamp` job then runs the task and commits what it builds, and the gate on main fails until it has.
- **A deferred task can still be run by hand.** `run` with the task named runs it and stamps it as any other. With no task named, `run` does not rerun a fresh deferred task either: not with `--force`, and not to replace an untraced stamp with a traced one, which the named runner does. So `check --require-traced` does not fail on that untraced stamp where no runner is named, and does where one is.
- **A skipped deferred task blocks nothing.** Its outputs in the tree are the ones its stamp or git holds, so a task that reads them stays fresh, or runs as it would with no deferred task. It reads stale once a named runner rebuilds them, and runs again there.
- **`ALTERED` still fails.** A deferred task whose inputs match its stamp and whose outputs do not was edited by hand or half committed.
- **A named runner ignores the key.** The `stamp` job runs a deferred task and commits its stamp and outputs, and the `fork` and `gate` jobs fail where the stamp is still missing or stale.
- **A pull request from a fork cannot leave a task to CI,** because its job cannot push a stamp. Its author runs the task by name under a trace, or a maintainer pushes the branch to the repo. A local `check --require-traced` passes the task's untraced stamp, and the `fork` job, where a runner is named, fails it.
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

## Tracing needs Linux

`strace` works on Linux, including most containers and cloud agent sessions. On macOS there is no practical equivalent without sudo and weakened system protection, so `run` there writes a stamp marked `"traced": false`. `check --require-traced` rejects those, except a deferred task's where no runner is named, and a later `run` on Linux re-executes them under a trace. So a Mac can do the cheap check and quick untraced iterations, and the stamp that main relies on comes from a traced run.

## A task that cannot be traced

Linux lets one tracer trace a process. A task that runs strace or a debugger itself fails under the trace `run` puts on it. So does a task that cannot do without io_uring, which the trace turns off. A task that mounts, as one that runs its steps in a sandbox does, passes and gets no stamp. Give such a task `"untraceable": true`, and only such a task.

- `run` runs it with no trace on every platform, with and without `--strict`, and its stamp says `"untraceable": true` beside `"traced": false`.
- `check --require-traced` takes that stamp, and `check` marks it `UNTRACEABLE` so a reader sees which stamps no trace stands behind. The key is part of the hash, so taking it out makes the stamp stale.
- A task without the key is unchanged: a stamp written with `--no-trace` is still refused by `check --require-traced`, except that of a deferred task where no runner is named. See § Leaving a task to CI.

What it gives up: nothing checks the task's globs against what it reads, so a file the globs miss can change without making the stamp stale. Give such a task whole folders as `inputs`, not a guess at single files.

Where the task's own tooling knows its dependency graph better than syscalls do, prefer that as a second source. Page tests are the main case: a dev server reads everything, so ask the bundler which modules a page imports. See `references/task-types.md`.

## What the trace cannot see

State these limits to the user when setting the tier up, because they decide what needs pinning by hand:

- **Non-file inputs.** Model versions behind an alias, remote APIs, time, randomness. Pin them through `env` or `tools`, or make them files.
- **Directory listings.** A task that globs a directory at runtime depends on which files exist. Cover the whole directory in `inputs` so a new file changes the hash.
- **Stat-only checks** of existing files are not treated as reads.
- **Files outside the repo** are ignored, on the basis that `tools` pins them. One may be a second name for a file in the repo, as a hard link in a package manager's store is. `run` looks at each file outside the repo that the task read once the task has ended, and where it is still a second name for a file from before the run, that file is read. A second name for a file under scratch or `outputs` is no read, since a package manager links its store into such a folder. A second name the task removed or replaced before it ended is not looked at, so a read through it is not seen.
- **Symlinks from before the run.** A read through a link inside the repo is a read of the link and of the repo file it reaches, so declare both. So is a `cd` into a linked folder, an open of one, and a `readlink` or `realpath` of one, as Node does to load a module. A `..` after a linked folder leads out of the folder the link reaches, as the kernel takes it. A link is hashed by where it points, and by the file's bytes when it reaches a file. A link that leads out of the repo is a read of the link only, and a stat through it is no read.
- **What the task makes.** A file the task makes is its own output, and a read of it is no read. A link the task makes is followed, and a read through it is a read of the file from before the run that it reaches, and not of the link.
- **A name outside the repo**, such as a link in a temporary folder that points back in. The trace does not show what such a name is, so `run` looks at it once the task has ended, and follows a link it finds, wherever in the path the link stands. An open, an exec, a `cd`, a rename and a removal by a path through one are all read as they are by a path inside the repo. The look is good for the time of the call only while the name stays as it was. An open says for itself which file it reached, so it rests on a look only where it crossed a link. An exec, a `cd`, a `readlink`, a rename, a removal and a call that found nothing all rest on it. A task that removes or replaces a name outside the repo after such a call used it gets no stamp. A name it renames is looked at where it stands at the end, and the run gets no stamp where a link is found that the call did not follow. So an installer that moves a package's old folder aside and then removes it is fine, and a task that runs a program outside the repo and then deletes or replaces that program is not. A folder the task removes with `rmdir` was a folder, so that alone is fine. A file or folder the task itself made outside the repo, however deep, is known from the trace and may go.
- **A name the task brings in from outside the repo.** A folder, a file or a link renamed in is looked at where it stands once the task has ended, as a name outside the repo is, and is held to the same once a call has used it. A file hard linked in, as a package manager links from its store, is a file. A file or folder the task made outside the repo and then moved in is known from the trace.
- **Names under `/proc` and `/sys`** are not looked at, since where one leads depends on the process that asks. A name under `/dev`, such as a link in `/dev/shm`, is looked at as any other outside the repo, but for the names that lead to a process's open files. The file an open reaches through `/proc/self/fd/3`, `/proc/self/fd/3/a.txt`, `/dev/fd/3` or `/dev/stdin` is a read, since the descriptor the open returns says which file it is, and a link inside the repo that it crossed on the way is not listed. Any other call by a path through one of a process's open files, as an exec of `/proc/self/fd/3/tool` is, gets no stamp. `/proc/self/cwd` is read as the folder the process is in, and an exec of `/proc/self/exe` runs again a program that was read when it was first run. A checkout reached through a link needs none of this, since `run` starts the task in the repo's real folder and sets `PWD` to it.
- **A read the trace cannot follow.** `run` writes no stamp and says `UNFOLLOWED`, with the path and the call, in these cases:
  - The path a call gives and the file the kernel opened do not agree.
  - The task removes, renames or replaces a name from outside the repo after a call used it, as the entries above say.
  - The task reads, runs or changes folder to a repo path, outside scratch, that was not there before the run and that the trace does not show it making. A file written by a program that is not traced is one, such as a build daemon started before the run.
  - A call uses a path through one of a process's open files and returns no descriptor to say where it led.
  - Two calls overlap in the trace, one renames, removes or makes a link, or a folder with a link in it, and the other's path goes through that name. Which came first is not known. A plain file renamed into place while another process opens it is not such a case.
  - A call that rests on a name outside the repo has not yet returned when another call removes, replaces or renames that name.
  - A process uses a path from the folder it is in while another thread of it is changing folder, or a child forked meanwhile uses one before a call of its says where it is.
  - A process the trace did not see start uses a path from the folder it is in, before any call says which folder that is.
  - A call passes by a path strace could not read, as for a process that has made itself not dumpable when the task runs as a user other than root, or by a folder strace gives no path for.
  - The task makes a child with `CLONE_UNTRACED`, which runs outside the trace.
- **Mounts and roots.** A mount, an unmount, a copy of a tree taken with `open_tree`, a change to a mount's flags and a move to another mount namespace change which file a path names, and the trace does not show how. A task that makes one gets no stamp: `UNFOLLOWED <task>: the task changed what its paths lead to (mount).` A process that changes its root, as the helper of a sandboxed browser does, may go on as long as every call of its that then passes is a stat, a change of folder, or an open from a folder it already held open. Any other ends the run the same way, and so does a path through `/proc/<pid>/root` of such a process. `unshare -m`, bubblewrap and a build sandbox all mount, so mark a task that needs one `untraceable`.
- **A file opened by its handle**, with `open_by_handle_at`, is the file the descriptor names, as for an open.
- **Which folder a process is in** comes from its `chdir` and `fchdir` calls and its parent's, and follows a rename of the folder or of one above it. Threads share one, until a thread takes one of its own with `unshare`. A child made in a pid namespace, as `unshare -p` makes, is followed like any other. A task that renames the repo's own folder, or one above it, gets no stamp.
- **Scratch.** A file under scratch is not known to be the task's own, so a read there counts as a read of the whole glob, and a path the task looked for and did not find there is never listed as probed. A link under scratch is followed, whether it was there before the run or the task made it, and a read, an exec or a `cd` through one counts as a read of the whole glob too. A name under scratch that a program outside the trace made is not told apart from the task's own. A folder there that the task opens, as a program that syncs a folder opens one, is no read, whether it was there before the run or the task made it, and wherever the task's renames took it.
- **Links under `.git` and `.stamps`** from before the run are followed, and are no read themselves.
- **Programs the kernel loads.** An exec of a script runs the program its `#!` line names, and an exec of a program runs the loader the program asks for, and neither shows as a call. `run` reads each name from the file once the task has ended, so both are reads. That holds for a program run from an open file, as `fexecve` runs one, and for one run by a thread that is not the program's first. A script the task makes, runs and then removes or rewrites before it ends is not read for its `#!` line. The loader is read from 64-bit little-endian ELF programs alone.
- **io_uring.** strace does not show a file opened through io_uring. So under the trace a task cannot set one up: the call fails as it does on a kernel without io_uring, and a program falls back to plain calls, as Node and libuv do. A task that cannot do without it fails under the trace. Mark it `untraceable`.
- **A call that fails at a dangling link outside the repo, where the task then removes the link.** The repo path the link pointed at is not listed as probed.
- **A file opened read-write**, as SQLite opens a database, is a read where the file was there before the run, and the task's own output where it was not. Name such a file in `scratch`, and in `covered` too, as a read under scratch needs.
- **Content read through git.** Reads under `.git` are dropped from the trace, so a task that reads a file through git, as `git show HEAD:file`, `git cat-file` and `git archive` do, reads nothing the stamp records. Where the file is not also in `inputs`, a commit that changes it leaves the task fresh. Read the file from the working tree, or give the task an input that changes whenever the content does.
- **The index refresh.** A task that runs `git diff` in a fresh clone can make git read every tracked file whose index entry it cannot trust, and the run then lists those files as read and ends `UNCOVERED`. Whether it happens depends on how close in time the checkout was to the run. Run `git update-index -q --refresh` before `stamp run`, at least a second after the checkout wrote the files: a refresh in the same second can leave the entries for the task's `git diff` to read again.
- **A warm cache outside the repo.** A tool that answers from its own cache does not read the files it would have read. `go test` that prints `(cached)` only stats the data files its tests would open, so `run --force` stamps the task with none of them read and no warning. Turn the cache off for the task, as `go test -count=1` does.
- **A daemon started before the run.** Gradle, nx and turbo can hand work to a daemon that was already running, and the daemon's reads are not traced. Turn the daemon off for the task, with `--no-daemon` or the tool's own switch.
- **A process the task leaves running.** A traced run waits for every process the task starts, even one it detaches, so `setsid sleep 3 &` makes `run` take 3 seconds. Do not leave a process running past the end of the task.
- **`.stamps`** is never an input, so a task that reads stamps, for example to summarise them, stays fresh whatever the stamps say. Give it the inputs of the tasks whose stamps it reads, so it runs again when they do.
- **Untraced runs** are held to none of this: nothing checks what the task changed or what it read.
- **Nondeterminism.** A flaky pass gets frozen. Only `audit` finds this.

## Keeping it honest

- A stamp is a claim anyone can type. See "Local stamps versus CI stamps" for how the workflow narrows that.
- When `audit` reports a disagreement, demote the task to always-run until the cause is found. Do not just restamp it.
- Give each stamped task an exploratory twin that is reported but does not gate: fresh seeds for property tests, the newest model for evals, the newest browser for page tests. The stamp says the task passed under pinned conditions; the twin says when those conditions are going stale.

## Changing the script

The `stamp*.test.mjs` files, beside the script, test it and the example workflow's steps. Each file's first lines say which part it tests, and `stamp.helpers.mjs` holds what they share. They need Node, git and bash, build their repos in temporary folders, and reach no network. Run them with `node --test` and their paths. Write the failing case first, then change the script.

`trace.property.test.mjs`, beside it too, makes scripts of file steps from seeds, runs each as a task under a real trace, and checks four things: a task that changed what was there before the run gets no stamp, every file a task read is reported, and nothing else is, and every file it made that git sees is reported, and nothing else is. A fault it finds prints its seed and its steps cut down: copy them into `stamp.traced-2.test.mjs` as a case. No case in it is marked as expected to fail, so a fault it finds is new. The skill's README says how a repo runs it behind a stamp.

## Running it here

Replace each line with this repo's own.

- **Script:** where the repo keeps `stamp.mjs`, such as `.claude/skills/stamped-tasks/stamp.mjs`. The workflow's `STAMP` names the same path.
- **Test:** the command that runs the `stamp*.test.mjs` files, and whether the repo's own test command includes them.
- **Workflow:** the file the gates run from, such as `.github/workflows/stamp.yml`, and the runner name its `STAMP_RUNNER` sets, which the gate on main passes to `--require-runner`.
