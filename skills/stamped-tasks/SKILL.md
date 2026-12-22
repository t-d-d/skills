---
name: stamped-tasks
description: Rerun slow checks (evals, large property tests, page-level browser tests, model checking) and slow builds whose outputs the repo commits only when their input files change, with passing results committed to git as stamps. Use to skip unchanged tests, evals or builds in CI, keep test results or generated files in the repo, or work in a repo that has a stamp.config.json.
---

# Stamped tasks

A slow task runs only when a file it depends on changes. Otherwise it is skipped: in every developer's and agent's own loop, and in CI on every other branch. When its files do change, it runs like any test: before the push, and in CI, which is the run that is trusted.

A task is a slow check, or a build whose outputs the repo commits. Its passing result is a stamp, which CI commits to git. A cheap check, worked out from file contents wherever it runs, proves the stamp still applies. There is no cache server.

## The two meta-tests

Everything rests on two checks. The script `stamp.mjs`, beside this file, implements both. § Running it here names where this repo keeps it.

1. **Freshness** (`check`, runs every time, takes milliseconds to seconds). Hash the files matched by the task's globs, plus its command, pinned tool versions and named env vars. Compare with the hash in the stamp. A mismatch means the recorded result no longer describes this tree. For a build, hash its committed outputs too, and compare them with the hashes the stamp holds. A mismatch there means an output is not the one the stamped run wrote. A task's `results` are compared the same way with the stamp in `.stamps`.

2. **Coverage** (inside `run`, only when a task actually executes). Run the task under a Landlock ruleset built from its globs, so the kernel lets it read only the files its globs declare and write only what its `scratch`, `outputs` and `results` name. A read of a repo file the globs do not declare is refused, and the run gets no stamp, so the freshness check cannot have a blind spot the run used. This is what makes the globs trustworthy instead of hopeful.

`run` also compares the tree before and after the task, and a task that changed what was there before it ran gets no stamp. § What an enforced task may write gives the rules.

Coverage is re-verified on every full run, and a full run happens when the inputs change, or when an output no longer matches the stamp. A deterministic task whose inputs are unchanged reads the same files again, so the enforcement of the last run stays good until the next one replaces it.

## Config and stamps

`stamp.config.json` at the repo root:

```json
{
  "tasks": {
    "eval-summaries": {
      "run": "npm run eval:summaries",
      "inputs": ["evals/summaries/**", "src/prompts/**", "package-lock.json"],
      "covered": ["node_modules/**"],
      "results": ["evals/summaries/scores.json", "evals/summaries/report/**"],
      "env": ["EVAL_MODEL"],
      "tools": ["node --version"]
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

- `inputs`: globs of repo files that are hashed. `!` excludes. Only tracked files, and untracked ones that no `.gitignore` in the repo ignores, count, so an ignored file can never be an input. `.git/info/exclude` and a global `core.excludesFile` do not count, since they differ from machine to machine: a file only they ignore is an input, an output and a result, as on a machine without them. Put what people ignore globally, such as `.DS_Store`, `*.swp` or `.idea/`, in the repo's `.gitignore`, or a task whose globs match it reads stale on their machine. A file is hashed by its bytes and by its executable bit, so a `chmod -x` makes the stamp stale. Where `core.fileMode` is false, as git sets it on Windows, the bit is the one git records. A file whose name holds a newline, or is not UTF-8, is hashed as any other. A submodule is an input by its folder's name, as `"lib"`, and is hashed by the commit it is at and by what `git status` shows changed in it, with its untracked files listed by its own `.gitignore` files alone. One not checked out is hashed by the commit git records, and one checked out at that commit with nothing changed hashes the same. A submodule inside it counts by its commit and its status line alone, and whether that line shows untracked files in it follows the machine's ignore rules too. A glob such as `lib/**` matches nothing to hash in it, so name its files in `covered`, as `"covered": ["lib/**"]`.
- Globs in `inputs`, `covered`, `scratch`, `outputs` and `results`: only `*`, `**`, `?`, a trailing `/` and a leading `!` are special, and `scratch`, `outputs` and `results` take only `P/**` and paths with no wildcard. `*` and `?` stay within one folder, `**` crosses folders, and a trailing `/` takes everything under the folder. Braces and brackets match themselves, so `src/{a,b}.js` names one file with braces in its name. `*` matches a name that starts with a dot.
- `covered`: files the task may read without being hashed, because a hashed input already pins them. `node_modules/**` pinned by the lockfile is the standard case. Anything listed here without a pinning input is a hole, so say what pins it when you add one.
- `scratch`: globs of files the task may make, rewrite, remove and rename, such as a report or a build folder. `run` empties them before the task runs, so name only what the task makes, and never a file git tracks. Each is `P/**` or a file's name, as § Naming scratch, outputs and results says. Keep them out of `inputs`. See § What an enforced task may write.
- `env`: variable names whose values affect the result. Values are hashed, never stored.
- `tools`: commands whose output pins a version (`node --version`, `npx playwright --version`). The hash covers what each prints on stdout and on stderr, and its exit status, so `java -version`, which prints on stderr, pins too. A tool must print the same on each call: one whose stderr holds a process id or a first-run notice ends its task `UNSTABLE`. A tool that exits non-zero or cannot be found gives its task no stamp: `run` prints `TOOL` with the task, the tool and the first line of its error, does not run the task, and exits 1. `check` reads a stamp whose tool now fails as stale, and names the tool in the drift.
- `outputs`: globs of the files a build writes that the repo commits. Each is `P/**` or a file's name, as `scratch` is. See § Outputs.
- `results`: globs of the files a run writes that the repo commits and whose bytes differ from run to run, such as scores, a report or screenshots. Each is `P/**` or a file's name, as `scratch` is. See § Results.

A stamp holds the input hash, whether the run was enforced (`enforced`), the date, a per-file hash manifest so `check` can say which file changed, and the hashes of the task's outputs and results. § Where stamps live says where it is kept.

## Outputs

`outputs` are files the task writes and the repo commits, such as generated code. The stamp records their hashes, and `check` prints `ALTERED` if one is edited afterwards. Commit regenerated files with your change. CI builds them again and must get the same bytes: where it does not, `run --write` prints `DIFFERS`, writes no stamp and fails. So files that differ by machine, such as screenshots, cannot be `outputs`. List them under `results`, or write them to `scratch` and have the task judge them. A task that reads another task's outputs lists them as inputs and comes after it in the config.

- `run --write` stamps a task with `outputs` only where each file they match has the bytes a checkout of the last commit writes for it: none changed, none added, none missing. The bytes are the ones on the disk after the repo's eol settings and smudge filters, so a file `git diff` calls unchanged, or one marked skip-worktree, can still differ. The `.gitattributes` is the last commit's, and the filter commands and `core.autocrlf` come from git's config, as for a checkout. A filter marked required that fails, as git-lfs does without its objects, ends the command. That holds for a run and for a copied local stamp. `DIFFERS` lists the paths, leaves the files in the working tree, and a task that reads them ends `BLOCKED`. A plain `run` does not compare, and in a repo with no commit yet neither does `run --write`.
- A file `outputs` match is never one of the same task's inputs, so a build does not make itself stale.
- Keep them out of `.gitignore`. A task whose `outputs` match no file git sees gets no stamp.
- Two tasks' `outputs` may not match one file: `run` and `check` exit 2 and name both tasks and the file.
- The task may write them as it may its `scratch`, and `run` never removes or moves one.
- `stamp outputs` prints the paths the `outputs` of each task fresh in `.stamps` match, one a line, or ending in a NUL with `--nul`. A tracked output the run removed is printed too, so `git add -A` on the list stages the removal. A task not fresh there prints nothing, so a failed build's files are not committed.

## Results

Outputs come out the same on every machine, and results are what CI's run wrote. The stamp holds `resultHash`, a hash of the task's results alone, and the hash of each file, beside `outputHash` and `outputs`. `resultHash` contains neither `inputHash` nor `outputHash`, and neither contains it. A signature covers every field, so a signed stamp ties the three hashes to one run. What `results` gives up: `resultHash` says CI wrote the file in the run that passed, and does not say a rerun would write the same file.

- A file `results` match is never one of the same task's inputs, so new scores do not make the stamp stale. Where another task's `inputs` or `covered` match it, `run` and `check` exit 2 before any task runs, and name both tasks and the file: each CI run would make the reading task stale. A file named with no wildcard counts before any run has written it.
- A path both `outputs` and `results` of one task match exits 2, and so does one both its `scratch` and `results` match, and a file the `outputs` or `results` of two tasks match.
- They change only when `.stamps` does. Before the task's command, `run`, `run --write`, `discover` and `audit` copy each file `results` match to `<git-dir>/stamps/before/<task>` and remove it from the tree, so a file the stamp hashes is one this run wrote. A `run --write` that ends `STAMPED` leaves the task's files in the tree. A plain `run` that ends `STAMPED` moves them to `<git-dir>/stamps/results/<task>`, beside the stamp it remembers, puts the copies back, and prints where it kept them. Any other run, and any other outcome, removes what the task wrote and puts the copies back. What comes back is what was there before the run, uncommitted changes included, so a plain run after a local `run --write` keeps the bytes `.stamps` vouches for. A `run --write` stopped at any point, as at a CI timeout, leaves `.stamps` and the results in step: each stamp is written whole in the git folder and renamed into place, and the copies are put back by the next command only where the stamp did not reach `.stamps`.
- A run killed partway leaves the copies, and the next command puts them back before it does anything else, unless a `run --write` spent them for a stamp that is now in `.stamps`: those it drops. The copies hold the id of the process that made them, and a command leaves alone those of a process still running.
- `run --write` does not compare them with the last commit. Where it copies the stamp a plain run remembers, it puts the files that run kept in the tree, and runs the task where they are gone or differ from the stamp.
- `check` prints `ALTERED` where one differs from the stamp in `.stamps`. It does not compare them with the stamp this machine remembers.
- Keep them out of formatters and end-of-line rules, such as a `text` or `eol` attribute in `.gitattributes`: a rewrite makes one `ALTERED`, and CI runs the task again.
- Keep them out of `.gitignore`. A task that passes and writes no file its `results` match that git sees gets no stamp, and `run` prints `NO RESULT`.
- The example workflow commits them with `.stamps`. `stamp outputs --results` prints the paths the `results` of each task fresh in `.stamps` match.
- CI commits new bytes on every input change, even where a screenshot looks the same, and two branches that both change the inputs conflict on the file. A repo that does not want CI to commit new bytes on every input change writes such files to `scratch` and has the task judge them.
- `results` is part of the task's hash, so changing it makes the stamp stale.

## Stamping an eval

An eval's verdict is stamped. Its scores are recorded, not compared. The command exits 0 only when the scores clear its pass mark, so set the mark where the eval clears it every time. It writes its scores and its report to files named in `results`, and CI commits them with the stamp: the scores and the pass are in one commit, and a change in them shows in the diff. Do not list a report under `outputs`, since its bytes differ on each run. The model's API key reaches the task from the environment and is never listed in `env`. List there what picks the model. `audit` reruns the eval nightly and prints each results file whose bytes differ from the stamped ones. Different scores alone do not fail it: a failing eval does. The audit job needs the key as the `stamp` job does.

```json
"eval-summaries": {
  "run": "npm run eval:summaries",
  "inputs": ["evals/summaries/**", "src/prompts/**"],
  "results": ["evals/summaries/scores.json", "evals/summaries/report/**"],
  "env": ["EVAL_MODEL"]
}
```

## Commands

Run the script with the repo as the working directory. A session and a workflow run the same copy of it, so they always agree on what a stamp means. The script needs Node 18 or later and git, and `run --write` needs git 2.42 or later. To enforce a task's globs it needs Linux with Landlock ABI 2 or later (kernel 5.19), python3, and `strace` 5.15 or later. § Enforcement needs Linux says what happens without them.

Below, `stamp` stands for `node` followed by the script's path.

```bash
stamp check                              # pre-push and CI gate: is every task fresh?
stamp run                                # run stale tasks enforced, and remember each pass on this machine
stamp run eval-summaries --force
stamp run --write                        # CI: run stale tasks enforced, and write .stamps
stamp discover eval-summaries            # run one task unenforced, list what it read, write no stamp
stamp audit                              # rerun the tasks fresh in .stamps, fail if a stamp disagrees
stamp list
stamp outputs --nul                      # the paths the outputs of the tasks fresh in .stamps match
stamp outputs --results --nul            # the paths their results match
```

`check` prints each task as `fresh`, `fresh (here)` (fresh only by the stamp this machine remembers), `UNENFORCED` (the stamp in `.stamps` is from a run that did not enforce), `UNSIGNED` (CI did not sign the stamp in `.stamps`: let CI write it), `STALE` (the inputs changed), `MISSING` (no stamp), `UNREADABLE` (the stamp in `.stamps` is not a JSON object, as one left with merge conflict markers), or `ALTERED` (the inputs match the stamp and an output does not, or a result does not match the stamp in `.stamps`). It lists the files under each, and the stamp's path and fault for `UNREADABLE`. `run` runs a task that is not fresh. `run --write` writes over an unreadable stamp, except where nothing can be written at its path, as with a folder there: then it names the file and says to fix or delete it. A task that passes without writing a file its `results` match gets no stamp: `NO RESULT`.

`discover` runs one task with no Landlock under strace and writes no stamp. It empties the task's scratch and sets its results aside first, as `run` does, and puts the results back after. It lists the files the task read that its globs do not declare, and those they declare that it never read. It exits with the task's exit status. It takes exactly one task name and no flag, and exits 2 otherwise, or where strace is missing.

A flag the command does not take, or one missing its value, exits 2 and names it. So does a task whose `inputs`, `covered`, `scratch`, `env`, `tools`, `outputs` or `results` is not a list of strings, a task with a key not listed above, such as `output` for `outputs`, a `scratch`, `outputs` or `results` glob that names a path under `.git` or `.stamps`, that is absolute or has a `.` or `..` step, or that is not `P/**` or a path with no wildcard, a `scratch` glob that matches a file git tracks, a task that is not an object, a task that still has the `untraceable` key, which is gone, and a `stamp.config.json` that is not valid JSON. A glob may start with `./`, and matches the files it would match without it. The hash reads the globs as written, so changing that spelling makes the stamp stale once. A command the script does not have prints the usage and exits 2.

What is gone exits 2 and says so: the task keys `ci` and `local`, the task key `result`, whose line names `results`, `check --require-runner` and `--require-author`, and the enforcement flags `--require-enforced`, `--no-enforce`, `--require-traced`, `--strict` and `--no-trace`. `STAMP_RUNNER` is ignored, and a stamp's `runner` field is read as if it were not there.

The script carries a format version that is part of every input hash. It rises only when the hashing or coverage rules change, and then every stamp goes stale once. An update of the script that changes neither leaves stamps fresh.

## Workflow for adding a task

1. **Decide whether it belongs.** A task qualifies when it is expensive, its result depends only on repo files plus pinnable versions, and a rerun gives the same answer, or for a build, the same bytes. Read `references/task-types.md` for how evals, property tests, page tests, model checking and builds each fit, and how to pin them. Anything touching a live database, a deployed service or the clock stays an ordinary test.

2. **Write a first guess at the globs**, then run `stamp discover <task>`. It runs the task with nothing enforced and prints two lists:
   - *Read but not declared*. Add the path to `inputs`, or to `covered` if something hashed pins it. Do not reach for `covered` just to make the list shorter.
   - *Declared but never read* is advice. Narrow the globs to avoid needless reruns. Ignore it for inputs that exist to pin something else, such as a lockfile.

   Where the task's own tooling knows its dependency graph better than a run does, prefer that as a second source. Page tests are the main case: a dev server reads everything, so ask the bundler which modules a page imports. See `references/task-types.md`.

   Then `stamp run <task>`. The kernel refuses a read the globs do not declare, and the run ends `REFUSED` with the paths. It refuses a write outside the task's `scratch`, `outputs` and `results` too: the task goes on, and `run` prints the paths under a note. Name them in `scratch`, or in `outputs` where the repo commits them, or have the task write them elsewhere. A run that ends `CHANGED` changed what was there before it ran: § What an enforced task may write says what it may do.

3. **Commit the change.** Edit, `stamp run`, commit the code and a build's outputs. The run remembers the pass on this machine, so the pre-push `stamp check` does not run the task again. CI runs it and commits the stamp.

   Tasks run in the order `stamp.config.json` lists them, and tasks named on the command line run in that order too, each once. A task that reads what another writes lists those files in its `inputs` and must sit after it. Where a file in the tree that one task's `outputs` match is matched by the `inputs` of a task listed before it, `run` exits 2 before any task runs, with `list <writer> before <reader>` and the file. After each task runs, it holds the files the task made to the same rule, and stops the same way. The rule holds for the whole config, whichever tasks are named. Two tasks that read each other's outputs cannot be listed in order, so `run` refuses them. A later task that changes an earlier one's inputs through files its `outputs` do not match, such as its `scratch`, leaves that task `STALE`, and `run` exits 1. A task that got no stamp in the run may have left outputs that no stamp vouches for, so `run` does not run a task whose inputs hold one. It prints `BLOCKED` with the files, and exits 1.

4. **Wire the gates.** Copy `assets/github-workflow.yml` to `.github/workflows/stamp.yml` and adjust the lines marked ADJUST. Each job runs the repo's copy of the script. `stamp.ci.test.mjs` runs the workflow's steps from `assets/github-workflow.yml`, so change a step in both files. Every job sets up the same tools and sees the same variables, because a stamp hashes its task's `tools` output and `env` values: set what a task's `env` names in the workflow's top-level `env`, and keep the setup steps alike in every job. It has four jobs:
   - `stamp` on PRs and manual dispatch: `run --write`, then commits `.stamps`, with the files the `results` of the tasks fresh there match, onto the same branch, then verifies with `check`. A task whose outputs differ from the branch's commit ends `DIFFERS` and fails the job: its author commits what it writes. Manual dispatch (`gh workflow run stamp.yml --ref my-branch`) is how someone on a Mac gets an enforced run. It stamps a task with `outputs` only where the branch already holds what the task writes. The step that runs the tasks has a timeout shorter than the job's. Where the tasks run past it, the step fails, the tasks that finished keep their stamps, and the next run, on the next push or a manual run, does the rest.
   - `fork` on PRs from a fork, which get a read-only token and so skip `stamp`: `check`, so a stale stamp fails on the PR and not on main.
   - `gate` on pushes to main: `check`.
   - `audit` nightly: reruns every task whose stamp in `.stamps` is fresh and enforced, and fails if a rerun fails or writes an output whose bytes differ from the stamped one. The rerun's outputs stay in the working tree, so `git diff` shows how. Where a task has `results`, it prints each results file whose bytes differ from the stamped ones, and that alone does not fail the audit. It puts back the results that were there before the rerun. It runs the tasks unenforced. This is what catches nondeterminism and anything enforcement does not see, and it is where exploratory twins run. A task whose stamp reads anything but fresh and enforced there, such as stale, missing or `UNENFORCED`, fails the audit, since it was not rerun. The usual cause is an `env` value or a tool set up in the `stamp` job and not in `audit`. The audit reruns every such task in one step of one job, so the tasks must fit in one job together, where the `stamp` job can spread them over several runs. The audit step has a timeout shorter than the job's. Where the tasks run past it, the step fails and the audit reports no verdict on the tasks it did not finish: the one running then shows its `AUDIT` line and no verdict. A repo whose tasks take longer together than the step allows sees the audit fail every night this way.

## What an enforced task may write

An enforced task may read the files its `inputs` and `covered` globs match, and its `scratch`, `outputs` and `results`. It may write only these:

- Files its `scratch`, `outputs` and `results` globs match. Under a folder a `P/**` glob names, it may make, rewrite, remove and rename files and folders. A file named with no wildcard it may write in place.
- Anything outside the repo, but a new entry directly in a folder above the repo.

The kernel refuses any other write. A refused write alone does not stop a stamp: the task could not change the tree, so `run` prints the paths under a note and goes on. Most tasks then fail, since a program seldom goes on after a write it was refused. A refused read ends the run `REFUSED` with no stamp, whether the task passed or failed.

`.git` may be read, so `git status`, `git diff`, `git log` and `git ls-files` work in a task, and may not be written. `run` sets `GIT_OPTIONAL_LOCKS=0`, so `git status` does not try to refresh the index. A task that runs `git add`, `git commit` or `git config` fails. `.stamps` is like any file the globs do not declare, so a read of a stamp ends `REFUSED`.

Before the task runs, `run` sets up what it may write:

- It empties the task's scratch: it removes every file a `scratch` glob matches, links as links, and every folder under a `P/**` folder this leaves empty. `P` itself stays, or is made. So a read under scratch is a read of what this run wrote, and needs no `covered` glob. `discover`, `audit` and an unenforced run do the same, so a task behaves alike in each.
- It sets the task's results aside, as § Results says.
- It makes empty each missing file a `scratch`, `outputs` or `results` glob names with no wildcard. After the run it removes each it made that the task left empty.
- It leaves outputs alone. `run` never removes or moves a file under `outputs`, before or after a task.

The kernel enforces what a task reads and writes. `run` also compares the tree after the task with the tree before it: it notes each file's inode, size, mode, times and link count before the task, and compares after it. That catches a change the kernel allows, such as a `chmod` or a `touch` of a declared input. The line is `CHANGED  <task>: what was there before the run differs after it.`, with the paths under it. A folder is held to being the same folder with the same mode and owner, since making a file in it changes its times. Another program that writes in the repo while the task runs, such as an editor or a dev server, ends the run the same way: stop it, or name what it writes in `scratch`. Scratch, outputs, results and the files `run`'s own output is sent to are left out of the comparison.

`run` does not start a task where it cannot list a folder in the repo, or look at a name in it, since what the folder holds is not known. The line is `UNLISTED <task>`, with the folders under it. Give the user that runs the task read and search access to the folder, or remove it. Where a task's `inputs`, `outputs` or `results` match a file git lists in a folder that cannot be searched, a command that looks at the task exits 2 with a line that names the file. `outputs` prints that line and goes on to the other tasks.

`run` does not start a task where an undeclared file in the repo that no `.gitignore` in it ignores has a second name, a hard link, since the task could read it through a name outside the repo. The line is `LINKED   <task>`, with the files under it. Declare them, or remove the other name. A file the repo's `.gitignore` files ignore can never be an input, so the check leaves it out: a task in a repo where pnpm or uv links `node_modules` or `.venv` from its store runs without naming the folder. git's listing of ignored files stops at a submodule or a nested repo, so a file only that repo's `.gitignore` ignores still counts. Name such a folder in `covered`.

### Naming scratch, outputs and results

- Name a folder as `P/**`, or a file by its name. Any other glob, and any `!` pattern, exits 2: the kernel grants a folder whole or not at all. Generated files that share a folder with files you write by hand go in a folder of their own.
- A task may empty a scratch, output or results folder, and may not remove it. Where it tries, `run` prints `<task>: the task tried to remove or rename the folder dist, which its "outputs" names. An enforced task may empty such a folder and may not remove it. Change "rm -rf dist" to "find dist -mindepth 1 -delete".` So a build that clears its output folder first does it as `find dist -mindepth 1 -delete`.
- A file a glob names with no wildcard may be written or emptied in place, and not removed, or replaced by a rename. Where the task tries, `run` names the file and says to put it in a folder the task owns. Where such a file is missing, `run` makes it empty, dated long ago so a make-style build still builds it, and removes it after where the task left it empty. A tool that will not write over a file, as one that makes it with `O_EXCL` or `ln -s` does, fails on it, and an output meant to be empty is removed. Name such a file's folder as `P/**` instead.
- A task may make a folder or a file outside the repo, but not directly in a folder above the repo. Where it tries, `run` names the path. For a folder it prints the `mkdir -p` line to run before `stamp run`.
- Name only what the task writes. Never put a source file under `scratch`: `run` would remove it. A `scratch` glob that matches a file git tracks exits 2.
- A build that reads what it wrote last time reads its own outputs, so that file is no input. Build from the sources alone.
- `scratch` is part of the task's hash, so changing it makes the stamp stale.

An unenforced run is held to none of this but the emptying of scratch, since nothing enforces the globs.

## Where stamps live

Stamps live in two places:

- **`.stamps/<task>.json`**, committed. Only `stamp run --write` writes it, and only from an enforced run. A stamp there whose `enforced` is not true is never fresh: `run --write` runs the task, and `check` prints `UNENFORCED` and fails, unless this machine's own stamp is fresh. One that cannot be read fails `check` whatever the local stamp says.
- **`<git-dir>/stamps/<task>.json`**, where `<git-dir>` is what `git rev-parse --absolute-git-dir` prints. A plain `stamp run` writes here, never changes `.stamps`, and prints `Remembered on this machine.` Each clone and each linked worktree has its own, and git never lists, commits or pushes it. The stamp says whether the run was enforced.

| Command | Reads |
|---|---|
| `check`, plain `run` | Either. A task is fresh where its stamp in `.stamps` is fresh and enforced, or its local one is fresh, enforced or not. `check` prints the second as `fresh (here)`: `passed on this machine, not yet in .stamps`. |
| `run --write` | `.stamps` alone for freshness. A fresh enforced local stamp is copied to `.stamps` without running the task. |
| `audit`, `outputs` | `.stamps` alone. |

Neither place is part of the hash.

By default a development machine never pushes stamps, and CI writes them:

- **The pre-push check is a plain `stamp check`.** It passes on a local stamp, enforced or not, because CI reruns the task.
- **A plain `run` enforces where the machine can.** Where it cannot, it runs the task unenforced and says what is missing. No flag turns enforcement off: `stamp discover` and `audit` are the unenforced runs.
- **`run --write` needs enforcement.** Where the machine cannot enforce, it exits 1 before any task runs and says what is missing. So a repo whose CI cannot enforce cannot have committed stamps.
- **A repo that trusts its development machines** has them run `stamp run --write` and commit `.stamps`.
- **A repo that does not** sets a key. A stamp is a file, and without a key the tool cannot tell who wrote it. Set the secret `STAMP_KEY` in CI, and `run --write` signs each stamp it writes. CI then reruns any task whose committed stamp it did not sign, so a stamp written by hand, or a conflict resolved by hand, costs one rerun and nothing else. A machine with no key takes committed stamps as they are. The key is as safe as the branch: anyone who can push a branch whose CI gets the secret can read it, by changing the workflow, this tool or a task. So a key stops a stamp written by hand or by mistake, not one forged on purpose by someone who can push.
- **Dependabot's pull requests** get the key only if it is also stored as a Dependabot secret.
- **A pull request from a fork** runs with no key, so a stamp it changes is not verified until main's gate. Push its commits to a branch in the repo first.
- **After the key is first set or changed**, every stamp is `UNSIGNED` in CI, so the gate and `audit` fail until the next pull request's `stamp` job, which reruns every task once, merges.

Things to tell the user when wiring this up:

- **Pushes with the default token do not trigger workflows.** The stamp commit would land on the PR with no checks against it. The example workflow takes an optional `STAMP_PUSH_TOKEN` secret (GitHub App token or fine-grained PAT) so the push triggers a normal rerun, which finds everything fresh and commits nothing.
- **Self-hosted runners** need a kernel with Landlock ABI 2 or later, python3, and ptrace permitted in the container for `strace` to work. Verify with a one-task run before relying on it.

## Who can trust a stamp

Tell the user this when wiring the tier up. A stamp makes three claims, and each rests on something different:

| Claim | Rests on |
|---|---|
| Every repo file the task read is one its globs declare | The kernel, on each enforced run |
| The task ran and passed on those inputs | Whoever wrote the file in `.stamps` |
| A rerun would pass again | `audit` |

The second is the weak one, and the first leans on it, since `"enforced": true` can be typed too. A changed task or glob shows in review, and a forged stamp looks like any other. § Where stamps live gives three ways to hold it:

- **Development machines write stamps.** Nothing checks one before the merge, and `audit` reruns it that night.
- **CI writes them, with no key.** Each changed input gets a CI run before the merge, and a stamp committed by hand is taken as CI's.
- **CI writes and signs them.** A stamp CI did not sign is rerun before the merge. That stops a mistake, a conflict resolved by hand and an agent's shortcut.

None stops a person who can push a branch and means to forge. The `stamp` job runs the branch's own workflow, script and task, so that person can read the key, or have CI sign what they like. A signature says the stamp was written with the key, not that the run was honest. Running the workflow and the script from main, and signing in a job that runs no code from the branch, would leave the task as the only way in, and review reads the task. The skill does not do that yet. The signature is in the stamp and not on the commit, so it survives a squash or rebase merge.

- **Enough** where everyone whose stamps reach main is trusted not to forge, and the faults to catch are mistakes and shortcuts. With no key that takes in the author of a fork's pull request. A wrong stamp can sit on main until the next `audit`, so where a release must not ship on one, run `audit` before the release.
- **Not enough** where one of them may forge on purpose, or where a pass must stand as evidence to someone outside the team. Run such a check as an ordinary required step on every pull request, and stamp nothing.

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

Landlock is a Linux feature. `run` enforces a task's globs where the kernel has Landlock ABI 2 or later (5.19), and python3 and `strace` 5.15 or later are there. ABI 3 (6.2) is advised: before it, the kernel does not hold truncation to the rules. Most containers and cloud agent sessions have all of these. Where one is missing, as on macOS, a plain `run` says which, runs the task unenforced, and remembers a stamp marked `"enforced": false`, and `run --write` exits 1. So a Mac can do the cheap check and quick unenforced iterations, and the stamps in `.stamps` come from an enforced run.

## A task that cannot run enforced

The `untraceable` key is gone: a config that still has it exits 2 and names the task, and a task that had it set to `false` only drops the key. A task that cannot run enforced, as one that needs `sudo`, runs a debugger or strace itself, mounts, or writes the repo's own `.git`, is not a stamped task, and runs as an ordinary CI step.

## What enforcement does not see

State these limits to the user when setting the tier up, because they decide what needs pinning by hand:

- **Non-file inputs.** Model versions behind an alias, remote APIs, time, randomness. Pin them through `env` or `tools`, or make them files.
- **Folder listings, and stat and existence checks.** A task may list any folder and stat any file. A task that globs a folder at runtime depends on which files exist, so cover the whole folder in `inputs` so a new file changes the hash. A task that looks for a file, as config discovery does, and acts on whether it is there, is not refused.
- **Files outside the repo** may be read and written freely, on the basis that `tools` pins them. Only a new entry directly in a folder above the repo is refused.
- **Content read through git.** A task may read `.git`, so one that reads a file through git, as `git show HEAD:file`, `git cat-file` and `git archive` do, reads nothing the stamp records. Where the file is not also in `inputs`, a commit that changes it leaves the task fresh. Read the file from the working tree, or give the task an input that changes whenever the content does.
- **`git status` and `git diff` over the work tree.** git reads a file whose index entry it cannot trust, and an undeclared one is refused, so it can print wrong output, and the run ends `REFUSED`. Run them over declared files only, or declare the tree. No glob can declare `.stamps`, so one that reads a stamp, as `git diff` does where a stamp was rewritten at the same size, ends `REFUSED` too. In a fresh clone, run `git update-index -q --refresh` before `stamp run`, at least a second after the checkout or any later setup step last wrote a tracked file, and run it in each submodule too, so git does not read every tracked file again. The example workflow's `stamp` job does this.
- **A daemon started before the run.** Gradle, nx and turbo can hand work to a daemon that was already running, and the kernel does not hold the daemon to the task's globs. Turn the daemon off for the task, with `--no-daemon` or the tool's own switch.
- **`chmod` and `touch` on declared inputs.** The kernel allows them. The tree check catches them, and the run ends `CHANGED`.
- **What an earlier run left under outputs.** A task may read its outputs, so a build that reads what it wrote last time has an input no hash pins. Build from the sources alone.
- **A link in the repo.** A link gets no rule of its own. A read through it is a read of the file it reaches, so declare that file. A link that leads out of the repo reaches a file outside, which is not held.
- **An ignored file with a second name outside the repo.** pnpm and uv link the files in `node_modules` or `.venv` from a store outside the repo. A task may read such a file through that other name, like anything else outside the repo. By its name in the repo, an undeclared one is still refused.
- **A second mount of the repo.** A path to the repo's files through another mount, made before the run, is not held to the task's globs. A task reads through it only where something names that path.
- **A linked git worktree.** Its git folder lies outside the repo, so a task in it may write there, local stamps included.
- **Output sent through `/dev/stdout` or `/dev/stderr`.** Where `run`'s own output goes to a file in the repo, as with `stamp run > run.log`, the task may write through the descriptor it was given. Opening `/dev/stderr` again opens the file by its name, which the kernel refuses. Send the output outside the repo, or to a file a `scratch` glob names.
- **A warm cache outside the repo.** A tool that answers from its own cache does not read the files it would have read. Turn the cache off for the task, as `go test -count=1` does.
- **`.stamps`** is never an input, and an enforced task may not read it, so a task that reads stamps ends `REFUSED`.
- **A process the task leaves running.** An enforced run waits for every process the task starts, even one it detaches, so `setsid sleep 3 &` makes `run` take 3 seconds. Do not leave a process running past the end of the task.
- **Unenforced runs** are held to none of this: nothing checks what the task read or wrote.
- **Nondeterminism.** A flaky pass gets frozen. Only `audit` finds this.

What enforcement stops, besides an undeclared read:

- A new entry directly in a folder above the repo.
- A rename into place of a file a glob names with no wildcard.
- A mount, and anything else the kernel refuses a Landlock domain, such as gaining privileges through a setuid program.
- A task that goes on after a refusal. An enforced run may stop at the first refusal, since most programs fail where a read or a write fails. `discover` lists every undeclared read in one go.

## Keeping it honest

- A stamp is a claim anyone can type. § Where stamps live says how a key narrows that.
- When `audit` reports a disagreement, demote the task to always-run until the cause is found. Do not just restamp it.
- Give each stamped task an exploratory twin that is reported but does not gate: fresh seeds for property tests, the newest model for evals, the newest browser for page tests. The stamp says the task passed under pinned conditions; the twin says when those conditions are going stale.

## Changing the script

The `stamp*.test.mjs` files, beside the script, test it and the example workflow's steps. Each file's first lines say which part it tests, and `stamp.helpers.mjs` holds what they share. They need Node, git and bash, and the enforced cases need what § Enforcement needs Linux names and skip without it, build their repos in temporary folders, and reach no network. Run them with `node --test` and their paths. A repo with a copy runs them as a stamped task, whose only input is the skill's folder, and leaves them out of its own test command, so they run only when the copy changes. In that enforced run, the cases that run strace or that the kernel refuses on purpose skip, since the run's strace would see their refusals, and `audit` runs them. Write the failing case first, then change the script.

## Running it here

Replace each line with this repo's own.

- **Script:** where the repo keeps `stamp.mjs`, such as `.claude/skills/stamped-tasks/stamp.mjs`. The workflow's `STAMP` names the same path.
- **Test:** the stamped task that runs the `stamp*.test.mjs` files, such as `stamped-tasks-tests`, which README.md's "Fitting it to a repo" gives. The repo's own test command leaves the files out.
- **Workflow:** the file the gates run from, such as `.github/workflows/stamp.yml`.
