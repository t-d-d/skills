# Stamped tasks

A slow task runs only when a file it depends on changes. Otherwise it is skipped: in every developer's and agent's own loop, and in CI on every other branch. When its files do change, it runs like any test: before the push, and in CI, which is the run that is trusted.

## What it does

A skill, a script and the script's tests. A task is a slow check (LLM evals, large property-based tests, page-level browser tests, model checking) or a build whose outputs the repo commits (generated code, bundles, rendered assets). CI commits its passing result to git as a stamp.

- The stamp is a file in the repo, so it holds on every branch that has the same inputs. There is no cache server.
- A plain `stamp run` remembers a pass on the machine, in the repo's git folder, so the pre-push check does not run the task again. It leaves `.stamps` alone. CI runs `stamp run --write`, which writes `.stamps` from an enforced run only.
- A task declares its inputs as globs. Each full run is enforced: the kernel, through Landlock, refuses the task a read of a repo file its globs do not declare, and such a run gets no stamp.
- A build declares its outputs as globs too. The stamp holds a hash of each, so the cheap check fails on an output edited by hand. CI stamps a build only where it writes the bytes a checkout of the commit writes, so files that differ by machine cannot be outputs.
- An enforced task may write only what it names as scratch, as an output or as a result, and the kernel refuses any other write in the repo. A task that changes a file from before the run in a way the kernel allows, such as a `chmod`, gets no stamp.
- `stamp discover <task>` runs a task with nothing enforced and lists what it read that its globs do not declare, to write the globs from.
- A session and a workflow run the same copy of the script, so they agree on what a stamp means.

## When a session runs it

When it adds a slow check or a slow build whose outputs are committed, when `stamp.mjs check` fails, and whenever it works in a repo that has a `stamp.config.json`.

## What it needs

- Node 18 or later and git, for the script, and git 2.42 or later for `run --write`. It has no other dependency.
- Linux with Landlock ABI 2 or later (kernel 5.19), python3 with `ctypes`, and `strace` 5.15 or later, to enforce a run. ABI 3 (kernel 6.2) is advised. On macOS, and where one of these is missing or ptrace is not allowed, a plain run remembers an unenforced pass, and `run --write` exits 1. A repo whose CI cannot enforce cannot have committed stamps.
- bash, for the script's tests, which also run the example workflow's steps. The tests are run on Node 22 in this repo. The enforced cases skip where enforcement is not possible.
- GitHub Actions, for the example workflow. Another CI runs the same three commands.

## Fitting it to a repo

- Keep `stamp.mjs`, its tests and the modules they share as they are: the `stamp*.test.mjs` files, `stamp.helpers.mjs`, `refusals.mjs`, `landlock.mjs` and `landlock.py`. Leave the folder out of the repo's lint and type checks, so the copy stays the same as its upstream.
- Run the `stamp*.test.mjs` files as a stamped task, with the skill's folder as its only input, and leave them out of the repo's own test command. A repo whose test glob reaches the skill's folder leaves the folder out. The task in `stamp.config.json`:

  ```json
  "stamped-tasks-tests": {
    "run": "node --test .claude/skills/stamped-tasks/stamp*.test.mjs",
    "inputs": [".claude/skills/stamped-tasks/**"],
    "tools": ["node --version", "git --version"]
  }
  ```

  Its stamp goes stale only when the copy, or the Node or git it runs on, changes. In the enforced run, the cases that run strace or that the kernel refuses on purpose skip, since the run's strace would see their refusals. `audit`, which runs a task unenforced, runs the whole suite, those cases included, so in a copy they run nightly after a merge, and not before it.
- Copy `assets/github-workflow.yml` to `.github/workflows/stamp.yml` and adjust the lines marked ADJUST. Keep the copy in `assets/` in step with it, because `stamp.ci.test.mjs` runs the steps from there.
- Rewrite the skill's last section, "Running it here": where the script is, the command that runs its tests, and the workflow file.
- Add this line to the repo's `CLAUDE.md`:

  ```
  Slow checks and committed build outputs are stamped. Before adding one, or when a stamp is stale, run the `stamped-tasks` skill.
  ```

## Who it suits

The kernel holds an enforced run to the repo files its globs declare. Nothing proves the run happened: a stamp is a file, and a forged one looks like any other in review.

- **It suits** a repo where everyone whose stamps reach main is trusted not to forge: those who can push, and with no key, the author of a fork's pull request. A key in CI then stops a stamp written by mistake or as a shortcut, and the nightly `audit` reruns the rest.
- **It does not suit** a repo where one of them may forge on purpose, or where a pass must stand as evidence to someone outside the team. CI runs the branch's own workflow, script and task, so a signature says the stamp was written with the key, not that the run was honest. Run such a check on every pull request, unstamped.

The skill's "Who can trust a stamp" has the detail.

## What it cannot see

- **What enforcement does not see.** The skill's "What enforcement does not see" lists it: folder listings, content read through git, a daemon started before the run, a second mount of the repo, among others.
- **Inputs that are not files.** A model behind an alias, a remote API, the clock. Pin them through `env` or `tools`.
- **Flaky tasks.** One pass is recorded as a pass, and a build that does not give the same bytes twice is recorded as built. Only `audit` finds this, so schedule it.
- **Forgery.** Anyone who can push to `.stamps` can write a stamp, `"enforced": true` included. With the secret `STAMP_KEY` set, CI reruns any task whose stamp it did not sign. That stops a stamp written by hand. Anyone who can change the workflow or a task on a branch that gets the secret can read the key, so it does not stop one forged on purpose.
- **Two pull requests that change one task's inputs.** Both rewrite the same stamp file, and a build's outputs with it, so the second to merge has a conflict and reruns the task.

## Changes

The entries below "run enforces each task's globs (format 12)" were folded in from older sections of this README after that entry merged. A copy pinned at or after the commit that added this `## Changes` section, `91364356c432c7e3a3e93a9c9006ad1d274aa8d9`, already holds them: skip them. `git merge-base --is-ancestor 91364356c432 <pin>` exits 0 for such a pin.

### 2026-12-21: a file in a folder that cannot be searched no longer counts as removed

**What changed.** Where a file git lists that a task's `inputs`, `outputs` or `results` match is in a folder that cannot be searched, the script exits 2 with a line that names the file and the error. Before, the file counted as deleted: `check` reported it as `removed`, and an unenforced `run` remembered a stamp that left it out. The line ends the command, so tasks listed after that one are not looked at or run. This holds for a run whose task exits 0 and leaves such a folder behind, which before could end `UNSTABLE` or `STAMPED`, and for an enforced `run` of a task that matches the file, which before ended `UNLISTED`. `outputs` alone goes on: it prints the line to stderr, and the paths of the other tasks. `discover` looks at the task's files before it runs the task, not after. Results that cannot be put back in a folder the task left so are named in the same way, where before the script stopped with a stack trace.

**What a copy does.** Nothing beyond taking the new scripts.

**What to expect.** No stamp goes stale: the format version did not rise. A stamp written while a folder could not be searched left its files out, so once the folder is mended it reads `STALE` for a missing input and `ALTERED` for a missing output or result, as before.

### 2026-12-15: the Landlock helper follows no link that appeared after the policy was built

**What changed.** `landlock.py` opens each path one part at a time, each from the folder before it. Where a folder in the repo became a link between building the policy and applying it, a rule through it grants nothing. Before, the rule landed on the link's target, so a task could read a file it never declared. Where a folder on the path from `/` to the repo became a link, the helper refuses to start, with `<folder>, on the path to the repo, is a link since the policy was built`. A rule path starting with `/` grants nothing where a folder on it is a link. A policy whose rule path has a NUL in it refuses to start too, where before it ended with a stack trace, and so does one whose rule path has a `..` in it, which before was read as the path it normalises to, one whose root is `/` or is not an absolute path with no `.` or `..` part, and one whose rights are not a list of names. `buildPolicy` writes none of these.

**What a copy does.** Nothing beyond taking the new scripts.

**What to expect.** Where a folder above the repo, or the repo itself, became a link, the run ends `REFUSED` with that reason. Where a folder in the repo did, the task runs and its read through that folder is denied. Either way, run it again once nothing is moving folders in or above the repo. No stamp goes stale: the format version did not rise.

### 2026-12-15: a run --write stopped partway leaves no stamp that does not match the tree

**What changed.** A `run --write` killed at any point, as at the run step's timeout, no longer leaves an empty or half-written stamp in `.stamps`, nor copies of old results that the commit step puts back under a new stamp, which then read `ALTERED`. Each stamp is written whole in the git folder and renamed into place, and the copies of a task's old results are dropped only once the stamp they were set aside for is in `.stamps`.

**What a copy does.** Nothing.

**What to expect.** Nothing, unless a run is killed. A run killed before the stamp is written ends as if the task had failed: the next command puts the old results back, and the next run reruns the task.

### 2026-12-15: the audit step has a timeout of its own

**What changed.** In `assets/github-workflow.yml`, the `audit` job has a `timeout-minutes`, and its "Audit" step a shorter one. An audit that runs too long now fails that step, where before the job reached its timeout and ended cancelled, which GitHub does not show as a failure. SKILL.md now says the nightly audit must fit in one job.

**What a copy does.**

1. In `.github/workflows/stamp.yml`, give the `audit` job a `timeout-minutes` and the "Audit" step a shorter one, leaving the job room for the setup before the step and any step after it, such as an exploratory twin. Or take both from `assets/github-workflow.yml` and adjust the numbers. A step after "Audit" must not run after a failure, through `always()`, `!cancelled()` or `failure()`: the audit's task runs on after its step times out, and would write while that step runs.

**What to expect.** Nothing changes for an audit that fits in the step's timeout. One that does not fails the "Audit" step every night, rather than ending cancelled. No stamp goes stale: the format version did not rise.

### 2026-12-15: a loop of links or a file that cannot be read no longer stops the script with a stack trace

**What changed.** Where a loop of links stands on the way to a tracked file, as where a tracked folder has become a link to itself, an enforced `run` treats the file as gone and goes on, as `check` already did. Where a file a task reads or writes cannot be read, in the repo or as a changed file in a submodule the task reads, the script exits 2 with a line that names the file and the error. Before, each stopped with a bare `ELOOP` or `EACCES` error and a stack trace. A folder that cannot be listed still ends an enforced run `UNLISTED`, as before.

**What a copy does.** Nothing beyond taking the new scripts.

**What to expect.** No stamp goes stale: the format version did not rise.

### 2026-12-15: the example workflow commits a stamp the runner's own ignore rules hide

**What changed.** The commit step in `assets/github-workflow.yml` added `.stamps` with a plain `git add`, which follows the runner's `.git/info/exclude` and global `core.excludesFile` as well as the repo's `.gitignore`. A new stamp that such a rule matched by name, such as a global `*.json`, was skipped: the step printed "No stamp changed." and the branch never got the stamp. A rule over the whole `.stamps/` folder made the step fail. The step now lists the files under `.stamps` by the repo's `.gitignore` files alone and adds them with `--force`, as it does the results. A file under `.stamps` that the repo's `.gitignore` ignores is still left out, and a stamp it ignores now fails the step and is named, where before a `*.json` rule there skipped it with no error.

**What a copy does.** Take the new commit step from `assets/github-workflow.yml`. If the repo's `.gitignore` matches a stamp, such as with `*.json`, add `!.stamps/*.json` after that rule.

**What to expect.** No stamp goes stale: the format version did not rise.

### 2026-12-15: the run step has a timeout of its own

**What changed.** In `assets/github-workflow.yml`, the `stamp` job's "Run stale tasks" step has a timeout shorter than the job's, so a run that takes too long fails and commits the stamps of the tasks that finished, where before it ended cancelled and kept none. The step's script now stops its tasks, and waits for them, before the commit step runs.

**What a copy does.**

1. In `.github/workflows/stamp.yml`, give the `stamp` job a `timeout-minutes` and the "Run stale tasks" step a shorter one, leaving the job room for the setup before the step and the commit after it. Or take both from `assets/github-workflow.yml` and adjust the numbers.
2. Take the "Run stale tasks" step's `run:` script from `assets/github-workflow.yml`. A runner needs `setsid`, which Ubuntu has. Keep job control off in that step, as it is by default: where it is on, `setsid` forks, and the step loses track of the script.

**What to expect.** A run that reaches the step's timeout fails, and commits the stamps of the tasks that finished. A task still running then gets 5 seconds to clean up before it is killed. The next run, on the next push or a manual run, reruns only the tasks left stale. The stamp commit starts that run only where `STAMP_PUSH_TOKEN` is set. No stamp goes stale: the format version did not rise.

### 2026-12-15: files are counted by the repo's own ignore rules (format 13)

**What changed.** The script lists the files it counts by the repo's `.gitignore` files alone. A file that only `.git/info/exclude` or a global `core.excludesFile` ignores now counts as an input, an output and a result, as it does on a machine without that rule, and the enforced run's policy treats it as a file git sees. A submodule's untracked files are listed the same way, though a submodule inside one still counts by its `git status` line, and the example workflow's commit step adds what the script lists even where the runner ignores it. Before, a laptop with a global `*.log` rule and CI could disagree on which files a task read and wrote.

**What a copy does.**

1. Find what `.git/info/exclude` or a global ignore keeps out of the repo and its `.gitignore` does not, such as `node_modules/`, `.venv/` or a build folder, and what anyone on the team ignores globally, such as `.DS_Store`, `*.swp` or `.idea/`. Add it to `.gitignore`. Otherwise a glob that matches it now hashes it: a whole folder, files pnpm or uv link from a store end `LINKED`, and a stamp CI wrote reads stale on a Mac where Finder left a `.DS_Store`.
2. Take the new `assets/github-workflow.yml`, whose commit step adds the results with `git add --force`, so a result that the runner's own ignore rules hide is still committed.

**What to expect.** Every stamp reads stale once, since the format version rose: run every task once, enforced, and commit the stamps, as the `stamp` job does on a pull request.

### 2026-12-15: a tracked folder that has become a file no longer stops a run

**What changed.** Where a folder git tracks has been replaced by a file, `run` treats the files git lists under it as gone, as it does a deleted file, and goes on. Before, the run stopped after its `RUN` line with a bare `ENOTDIR` error and a stack trace. The same held for a `covered`, `scratch`, `outputs` or `results` folder under a path that is a file, for the Landlock helper where such a folder became a file between building the policy and applying it, and for `run`, `check`, `list`, `audit` and `discover` where a folder inside a submodule that a task reads had become a file.

**What a copy does.** Nothing beyond taking the new scripts.

**What to expect.** No stamp goes stale: the format version did not rise.

### 2026-12-15: `run --write` compares outputs with the bytes a checkout writes

**What changed.** `run --write` held a task's outputs to the last commit through `git diff` and `git ls-files -o`. git compares a file after its clean filters, and a stamp hashes the bytes on the disk, so a task could get a stamp for bytes a fresh checkout does not write, and `check` then printed `ALTERED` on main. It now has git write each output the commit holds into a folder of its own, through the repo's eol settings and smudge filters, and compares those bytes with the ones the task wrote. A file marked skip-worktree or assume-unchanged is compared the same way.

**What a copy does.** Nothing.

**What to expect.** A task whose outputs a `.gitattributes` converts, by line endings or a filter, or that are marked skip-worktree or assume-unchanged, can now end `DIFFERS` where it was stamped before. Have the task write the bytes a checkout writes, or take its outputs out of the conversion. An output whose filter is marked required and fails where `run --write` runs, as git-lfs does without its objects, now ends the command. `run --write` needs git 2.42 or later. No stamp goes stale: the format version did not rise.

### 2026-12-15: the example workflow refreshes the index before it runs tasks enforced

**What changed.** The `stamp` job in `assets/github-workflow.yml` has a "Refresh the index" step after its setup steps. It waits a second, then runs `git update-index -q --refresh` in the repo and in each submodule. A checkout writes the index in the same second as the files, so git cannot trust an entry and reads every tracked file. A task that runs `git status` or `git diff` then reads files it did not declare, and ends `REFUSED`. The refresh does not help with a file an earlier task in the run rewrote: git reads that file again.

**What a copy does.**

1. Add the step to the `stamp` job, before "Run stale tasks" and after any setup step that writes tracked files:

   ```yaml
   - name: Refresh the index
     run: |
       sleep 1
       git update-index -q --refresh
       git submodule foreach --recursive --quiet git update-index -q --refresh
   ```

**What to expect.** The `stamp` job takes a second longer. The `audit` job runs tasks unenforced, so nothing refuses what git reads there, and it gets no such step. No stamp goes stale: the format version did not rise.

### 2026-12-15: a fork's branch no longer shares a concurrency group with a branch here

**What changed.** The example workflow's two concurrency groups, the workflow's and the `stamp` job's, now hold the head repository as well as the branch name. Before, a pull request from a fork whose branch had the same name as a branch here, or in another fork, fell in the same workflow-level group as that branch's pull-request run, so one cancelled the other.

**What a copy does.**

1. In `.github/workflows/stamp.yml`, put `${{ github.event.pull_request.head.repo.full_name || github.repository }}-` before `${{ github.head_ref || github.ref_name }}` in both `group:` lines, or take the new `assets/github-workflow.yml`.

**What to expect.** The group names change, so a run already in progress when the change merges does not cancel or queue behind one that starts after. A manual run takes the workflow from its branch, and a pull-request run from the merge with main, so until a branch merges main, a manual run and a pull-request run on it fall in different `stamp` job groups and can both push. Merge main into the branch first, or run again the stamp job whose push was refused. No stamp goes stale.

### 2026-12-14: a `results` key in place of `result`

**What changed.** A task's `results` key, a list, names the files a run writes that the repo commits and whose bytes differ on each run, such as an eval's scores and report, or screenshots. Each entry is `P/**` or a path with no wildcard, as in `outputs`. The stamp holds `resultHash` and each file's hash, and no longer copies a `result` file into itself. The input hash leaves these files out. Every run sets them aside first and puts back what was there after, and only a `run --write` that ends `STAMPED` leaves what the task wrote. A plain `run` that ends `STAMPED` keeps the task's files in the git folder and prints where. `check` prints `ALTERED` where one differs from the stamp in `.stamps`. `audit` prints those that differ and does not fail on them. A task that reads another task's results exits 2. `stamp outputs --results` prints their paths, and the example workflow's commit step commits them with `.stamps`. The `result` key is gone: a task that has it exits 2, and the line names `results`.

| Old | New |
|---|---|
| `"result": "<path>"` | `"results": ["<path>"]` |
| the stamp's `result` field | `resultHash` and `results` |

**What a copy does.**

1. In `stamp.config.json`, rename each task's `result` to `results` and make it a list, as `"results": ["evals/x/scores.json"]`. Take the file out of `scratch`: a path both `scratch` and `results` match exits 2. A task that renamed a file over its result under a scratch folder can name the folder instead, as `"results": ["out/**"]`.
2. Commit each such file, and take it out of `.gitignore`.
3. Keep the files out of formatters and end-of-line rules, since a rewrite makes the task `ALTERED`.
4. Take the new `assets/github-workflow.yml`, whose commit step commits these files with `.stamps` and gets `STAMP_KEY`.

**What to expect.** A `scratch`, `outputs` or `results` entry that is absolute or has a `.` or `..` step now exits 2. A task that had `result` goes stale once, and its next CI run commits its results. A task with neither key keeps its stamp: the format version did not rise.

### 2026-12-13: the skill's tests run as a stamped task

**What changed.** The `stamp*.test.mjs` files now pass as an enforced stamped task and get a stamp. In that run, each case that runs strace or that the kernel refuses on purpose skips, and its skip reason says the process is traced. Before, the run's strace saw the refusals those cases provoke and ended the task `REFUSED`. A copy now runs the suite as a stamped task, not in its own test command.

**What a copy does.**

1. Add the task to `stamp.config.json`:

   ```json
   "stamped-tasks-tests": {
     "run": "node --test .claude/skills/stamped-tasks/stamp*.test.mjs",
     "inputs": [".claude/skills/stamped-tasks/**"],
     "tools": ["node --version", "git --version"]
   }
   ```

2. Take the `stamp*.test.mjs` files out of the repo's own test command.
3. Write the stamp with `stamp run --write stamped-tasks-tests`, or let CI write it.

**What to expect.** The suite runs when the copy changes and in `audit`, and not in the repo's own test run. Run plainly with `node --test`, it runs every case it ran before. No stamp goes stale: the format version did not rise.

### 2026-12-12: stamps can be signed

**What changed.** With the secret `STAMP_KEY` set, `stamp run --write` signs each stamp it writes to `.stamps`, and a stamp there that is unsigned or does not verify is never fresh: `check` prints `UNSIGNED` and fails, and `run` reruns the task. As with `UNENFORCED`, `check` and a plain `run` still take a fresh stamp this machine remembers. A stamp a plain run remembers is never signed. The key is taken out of the environment a task, a `tools` command or a `discover` run starts with. `check --require-runner` now says who may write `.stamps` is for `STAMP_KEY`.

**What a copy does.**

1. Make a key with `openssl rand -hex 32`, and store it as the Actions secret `STAMP_KEY`.
2. Take the new `assets/github-workflow.yml`, which passes the secret to the `stamp`, `gate` and `audit` jobs.
3. Open a pull request. Its `stamp` job reruns every task once and signs the stamps.

**What to expect.** A repo that sets no key sees no change: a `signature` field is ignored, and the format version did not rise.

### 2026-12-12: LINKED leaves out files git ignores

**What changed.** `run` ends a task `LINKED` only for an undeclared file with a second name that git does not ignore. A file git tracks still counts, whatever `.gitignore` says. Before, the files pnpm or uv link into an ignored `node_modules` or `.venv` from a store ended every task that did not declare them `LINKED`, and the fix was to name the folder in `covered`.

**What a copy does.**

1. Remove each `covered` entry that was added only to get a task past `LINKED`, such as `"node_modules/**"` on a task that never reads the folder. Keep one for a folder inside a submodule or a nested repo: the check still counts the files there.

**What to expect.** A task that reads an ignored file it does not declare, by its name in the repo, still ends `REFUSED`. The format version did not rise, so no stamp goes stale unless its `covered` changed.

### 2026-12-12: who wrote a stamp is gone, and a plain run remembers a pass locally

**What changed.** A plain `stamp run` writes each stamp to `<git-dir>/stamps/<task>.json`, which git never sees, and never changes `.stamps`. `stamp run --write` writes `.stamps`, only from an enforced run: it exits 1 where the machine cannot enforce, and copies a fresh enforced local stamp without running the task. `check` passes on either, and prints `fresh (here)` for a task fresh only on this machine. A stamp in `.stamps` that is not enforced is never fresh, and `check` prints `UNENFORCED` where this machine has no fresh stamp of its own. `DIFFERS` is now one rule with no key: `run --write` stamps a task with `outputs` only where each is the file the last commit holds, and the workflow commits `.stamps` alone. The layer that said who wrote a stamp is gone, and so are the enforcement flags. Each flag and key below exits 2 and says it is gone. `STAMP_RUNNER` and a stamp's `runner` field are ignored, and the printed words are no longer printed.

| Old | New |
|---|---|
| `STAMP_RUNNER`, the stamp's `runner` field | nothing |
| `check --require-runner`, `--require-author` | a GitHub rule on who may change `.stamps` |
| the task keys `ci` and `local` | nothing: CI reruns a task whose inputs changed |
| `check --require-enforced`, `--require-traced` | `check` |
| `run --require-enforced`, `--strict` | `run --write` |
| `run --no-enforce`, `--no-trace` | nothing: a plain `run` enforces where it can |
| `DEFERRED`, `UNTRUSTED`, `deferred` | nothing |
| `"ci": "rebuild"` | nothing: outputs that differ by machine cannot be stamped |

**What a copy does.**

1. Take the jobs from `assets/github-workflow.yml`, or change the copy's workflow: the `stamp` job runs `stamp run --write`, its "Commit stamps" step commits `.stamps` alone, the `gate` and `fork` jobs and the Verify step run a plain `stamp check`, and `STAMP_RUNNER` and its comment go.
2. Remove the `ci` and `local` keys from each task in `stamp.config.json`.
3. Remove `--require-runner`, `--require-enforced`, `--no-enforce` and `STAMP_RUNNER` from any hook, script or doc of the repo's own.
4. Move a task whose outputs differ by machine, one that had `"ci": "rebuild"`, out of `stamp.config.json` to an ordinary CI step, and delete its stamp.
5. Where development machines committed stamps, have them run `stamp run --write`, or leave the stamps to CI. Where only CI may change `.stamps`, add a GitHub rule that says so.

**What to expect.** A plain `run` leaves `.stamps` untouched, so `git status` stays clean after it. No stamp goes stale: the format version did not rise. A stamp in `.stamps` with `"enforced": false` fails `check` until CI runs its task. A task whose committed outputs are not what it writes ends `DIFFERS` in CI until its author commits them. The entries below name the keys and flags this entry removes: where they differ from this entry, this entry holds.

### 2026-12-12: scratch and outputs name a folder or a file

**What changed.** An entry of `scratch` or `outputs` is now `P/**`, where `P` has no wildcard, or a path with no wildcard. Any other entry exits 2 before any task runs and names the task, the key and the entry: a `!` pattern, or a wildcard elsewhere, such as `docs/*.html`, `logs/*.log` or `**`. Before, such an entry was accepted, and an enforced task could not make a new file where it pointed. `inputs` and `covered` still take any glob and `!` patterns.

**What a copy does.**

1. Change each `scratch` or `outputs` entry of another form to `P/**` or a file's name. Move generated files that share a folder with files written by hand into a folder of their own.

**What to expect.** Nothing else. The format version did not rise, so no stamp goes stale unless its `scratch` or `outputs` changed.

### 2026-12-12: the trace reader and the `untraceable` key are gone

**What changed.** The strace trace reader, which `run` stopped calling once it enforced each task's globs, is deleted with the tests only it used. The `untraceable` task key goes with it: a config that has the key exits 2, names the task, and says that a task that cannot run enforced is not a stamped task. A stamp no longer has an `untraceable` field, and `check` no longer prints `UNTRACEABLE`.

**What a copy does.**

1. Delete `stamp.parser.test.mjs`, `count-steps.mjs` and `trace.property.test.mjs` from the copy, where they are still there.
2. Drop any test command or stamped task that names one of those files.
3. Delete the `untraceable` key from each task in `stamp.config.json` that has it. Where it was `true`, also move the task out of `stamp.config.json` to an ordinary CI step, and delete its stamp, `.stamps/<task>.json`.

**What to expect.** No stamp goes stale: the format version did not rise. While a task in `stamp.config.json` still has the `untraceable` key, every command exits 2.

### 2026-12-12: run enforces each task's globs (format 12)

**What changed.** `run` has the kernel, through Landlock, refuse a task any read its globs do not declare and any write outside its `scratch`, `outputs` and `result`, in place of reading a trace. `stamp discover <task>` lists what a task read, to write its globs from. The names below changed, and no old one is kept as a second spelling: an old flag exits 2 and names the new one.

| Old | New |
|---|---|
| the stamp's `traced` field | `enforced` |
| `check --require-traced` | `check --require-enforced` |
| `run --no-trace` | `run --no-enforce` |
| `run --strict` | `run --require-enforced` |
| `UNTRACED`, and "untraced" in a printed line | `UNENFORCED`, "unenforced" |

**What a copy does.**

1. Change the workflow's flags as the table says, or take the jobs from `assets/github-workflow.yml`. Its "Install strace and python3" steps install python3 where a job runs in a container that lacks it.
2. Change any text of the repo's own that says "traced", such as a `CLAUDE.md` line or a runbook. The entries below on earlier versions say traced: read enforced, and where they differ from this entry, this entry holds.
3. Install python3 beside strace, and strace 5.15 or later. Give a self-hosted runner a kernel with Landlock ABI 2 or later, as well as ptrace.
4. Name in `scratch` each new file a task writes outside its `scratch`, `outputs` and `result`, such as a cache. Python's `__pycache__` needs no entry: `run` sends it to a temporary folder.
5. Check that no task writes under `.git` (`git add`, `git commit`, `git config`) or reads `.stamps`.
6. Check that no task relies on what an earlier run left in its scratch: `run`, `discover` and `audit` empty scratch first. Name a scratch folder as `P/**`, and drop a `scratch` glob that matches a tracked file, which now exits 2.
7. Check that no build script removes its output or scratch folder whole. Change `rm -rf dist` to `find dist -mindepth 1 -delete`.
8. Put a `result` that a task renames into place under a scratch folder, as `"result": "out/result.json"` with `"scratch": ["out/**"]`.
9. Make, before `stamp run`, any folder a task makes directly in a folder above the repo. `run` prints the `mkdir -p` line.
10. Drop the `covered` globs added only for reads under scratch, which now read what this run wrote.
11. Delete `trace.property.test.mjs`, and the stamped task that ran it, if the repo had one.

**What to expect.** Every stamp reads stale once, since the format version rose: run every task once, enforced, and commit the stamps, as the `stamp` job does on a pull request. A refused read ends `REFUSED` with no stamp, and a refused write alone prints a note. `run --require-enforced` only refuses to stamp a run that was not enforced. `run` no longer lists probes, files made but not declared, or declared files not read: `stamp discover` lists the last.

### 2026-12-12: the config's order is required

**What changed.** `run` used to run a task again, in rounds, where it sat before a task that wrote its inputs, and said so in a note. It now exits 2 with `list <writer> before <reader>` and the file, before any task runs where the file is in the tree, and after the writer runs where the run made it.

**What a copy does.**

1. Reorder `stamp.config.json` so each task sits after every task whose outputs its `inputs` match. A config out of order exits 2 until it is reordered.
2. Give each file to one task's `outputs`. `run` and `check` now exit 2 where two tasks' `outputs` match one file, and name both tasks and the file.

**What to expect.** Tasks named on the command line run, and are checked, in the order the config lists them, each once. No stamp goes stale: the format version did not rise.

### 2026-12-12: the gate checks the runner, not the author

**What changed.** The gate's author check is gone. It read who last committed each stamp with `git log`, so it needed full history, failed after a squash merge, and had to be dropped where a task said `"ci": "trust"`. `check --require-runner=<name>` reads the `runner` each stamp records from `STAMP_RUNNER` instead, and passes a `trust` task's stamp whoever wrote it. `check` given the old flag now exits 2 and names `--require-runner`.

| Old | New |
|---|---|
| `check --require-author` | `check --require-runner=<name>` |

**What a copy does.**

1. In the workflow's gate job, run `check --require-enforced --require-runner=ci`, where `ci` is the value the workflow sets in `STAMP_RUNNER`.
2. Drop `fetch-depth: 0` from the gate job's checkout, and the comment about squash merges above the check.
3. A repo that dropped the author check because it squashes or has a `trust` task can put the runner check on the gate now.

**What to expect.** The gate passes a `trust` task's stamp whoever wrote it, where the author check failed one the author committed. A pull request that sets a task's `ci` to `trust` now gets that task past the gate, so review it as a hand-written stamp. No stamp goes stale: the format version did not rise. A stamp a named runner wrote already holds its runner.

### 2026-12-12: a file's mode, a tool's exit status and submodules are hashed (format 11)

**What changed.** A copy whose `stamp.mjs` says `FORMAT = 10` or lower hashes less than this one. A stamp now also hashes each file's executable bit, a tool's stderr and exit status, files whose names hold a newline or are not UTF-8, and a submodule that `inputs` names.

**What a copy does.**

1. A tool's stderr and its exit status are now hashed. A task whose tool exits non-zero, or is not found, now gets no stamp and `run` prints `TOOL`. Before, the stamp held the tool's error text. Fix the tool, or take it out of `tools`.
2. A submodule that `inputs` names is now hashed by its commit and its changes. A task that reads a submodule names its folder in `inputs` and its files in `covered`, as `"inputs": ["lib"], "covered": ["lib/**"]`.

**What to expect.** Every stamp reads stale once, since the format version rose. Run every task once, under a trace, and commit the stamps, as the `stamp` job does on a pull request.

- A file's executable bit is now hashed, in `inputs` and in `outputs`, so a `chmod` makes a stamp stale or an output altered.
- A file whose name holds a newline, or is not UTF-8, is now hashed, so a task whose globs match one hashes one more file. `stamp.mjs` exits 2 in a repo whose own path is not UTF-8.
- Nothing changes in the workflow file or the commands.

### 2026-12-12: the script's tests are split over several files

**What changed.** The script's tests moved out of `stamp.test.mjs` into six `stamp*.test.mjs` files, which share `stamp.helpers.mjs`. A copy with `stamp.test.mjs` and no `stamp.helpers.mjs` is from before the split.

**What a copy does.**

1. Delete `stamp.test.mjs`. Its cases are now in the `stamp*.test.mjs` files, and no file of that name is left, so a command that still names it fails rather than run part of the tests.
2. Change the test command to run `stamp*.test.mjs` in the skill's folder, in place of `stamp.test.mjs`. A command whose glob already takes in the folder's `*.test.mjs` files and leaves out `trace.property.test.mjs` needs no change.
3. Copy `stamp.helpers.mjs` with the tests. The tests import it.

**What to expect.** No stamp goes stale: the format version did not rise. Two tests of how long a trace takes to read now count steps in place of timing them, so they no longer fail by chance on a busy machine: "the steps to read a trace keep step with its length where many processes rename", and the property test's case of 8,000 renames. Each passes where four times the trace takes under 4.4 times the steps. The first used to pass where twice the trace took under three times as long. Both tests were deleted with the trace reader later.

### 2026-12-12: the `local` key lets a task be left to CI

**What changed.** A task can say `"local": "defer"`, so a machine that cannot run it still passes the local check.

**What a copy does.** Nothing.

**What to expect.** A task with no `local` key behaves as before. No stamp goes stale: the key is not part of the hash, and the format version did not rise. Nothing changes in the workflow's steps. To let a machine that cannot run a task pass the local check, give the task `"local": "defer"`. See "Leaving a task to CI" in `SKILL.md`.

### 2026-12-12: the `ci` key says what CI does with a stamp

**What changed.** A copy whose `stamp.mjs` has no `ci` key in it reruns, in CI, every fresh stamp another runner wrote, and commits whatever the rerun built. A task's `ci` key now says what CI does with its stamp: `trust` it, `confirm` that a rerun writes the same outputs, or `rebuild` them.

**What a copy does.**

1. CI no longer replaces a build's outputs unless the task says `"ci": "rebuild"`. With no key a task is held to `confirm`: CI runs it again, and where an output differs from the stamped one, `run` prints `DIFFERS`, writes no stamp and exits 1. Give a task whose outputs differ between machines, such as screenshots and rendered assets, `"ci": "rebuild"`.
2. Take the new comment at `STAMP_RUNNER` from `assets/github-workflow.yml`.

**What to expect.** No stamp goes stale: the key is not part of the hash, and the format version did not rise. Nothing else changes in the workflow's steps.

- A task that says `"ci": "trust"` is not run again in CI, so its stamp stays as its author wrote it. The gate on main passes it: see "2026-12-12: the gate checks the runner, not the author".
- `run` no longer runs a task whose inputs hold outputs of a task that got no stamp in the same run, such as one that failed. It prints `BLOCKED` and exits 1. Before, the later task built on outputs no stamp vouched for and was stamped.

### 2026-12-12: `stamped-tests` becomes `stamped-tasks` (format 10)

**What changed.** This skill replaces `stamped-tests`. The script, the config file and the `.stamps/` folder keep their names, and a config with no `outputs` means what it meant, but for the new check on files a task makes.

**What a copy does.** A repo with a copy of the old skill:

1. Copies this folder in place of the old one, and names the new path wherever the repo named the old: the workflow's `STAMP`, the test command, the lint and type-check exclusions, and the line in `CLAUDE.md`. The old folder upstream holds only a `SKILL.md` that points here.
2. Takes the "Commit stamps" step from `assets/github-workflow.yml`, which now commits each fresh task's outputs with its stamp. The step runs `stamp.mjs outputs`, so it needs `STAMP`, which the workflow's top-level `env` sets.
3. Names each file a task makes in the repo. An enforced task may write only what its `outputs`, `scratch` and `result` name. List a file in `outputs` where the repo commits it, and in `scratch` where it does not. The `result` file needs no entry.
4. Lists a build's committed files in `outputs`, so `check` fails on one edited by hand. A task may write what its `outputs` match, as it may its `scratch`, and a file matched by a task's `outputs` is never one of its inputs.
5. Lists a task that reads another's outputs after it in `stamp.config.json`. `run` exits 2 where one is listed first, and names the order it needs.

**What to expect.** Every stamp reads stale once: the format version rose. The repo runs every task once, enforced, and commits the stamps.

### 2026-12-12: the `scratch` key, and a task may not change what an earlier run left (format 9)

**What changed.** A copy whose `stamp.mjs` has no `scratch` key in it is from before the rule now in the skill's "What an enforced task may write". A task that changes files an earlier run left gets no stamp unless its `scratch` names them, and the trace reports more outcomes and more of what a task did.

**What a copy does.**

1. A task that rewrites, removes or renames files a run before it left now ends `CHANGED` and gets no stamp. Caches, build folders, reports and `__pycache__` are the usual ones. Add a `scratch` list to the task naming them, such as `"scratch": ["dist/**"]`. The `result` file needs no entry. A file the task makes new on each run, in a folder with nothing from an earlier run in it, needs none either.
2. Where a task then shows scratch files as read but not declared read, under a scratch glob that held files before the run, add the glob to `covered` too. That is safe where the task empties its scratch before it reads from it, and a hole where it reads what an earlier run left.
3. A task that changes a tracked file and puts it back, with `git stash`, `git checkout -- <file>` or a rename away and back, gets no stamp, and `scratch` is not the fix. Change the task to work on a copy.
4. A task that builds a file in an ignored folder and renames it into place outside that folder gets no stamp where the folder is scratch. Have it build the file where it ends up, or copy it there. A rename from scratch to outside the repo is fine, as pip makes when it removes a package from a `.venv` that is scratch, but the name may not come back into the repo outside scratch.
5. A task that makes a hard link to a file from before the run, or sets its mode or times with `chmod` or `touch`, gets no stamp. Have it copy the file. A file hard linked in from outside the repo, as a package manager links from its store, is fine.
6. A task that reads its `result` file back gets no stamp once a run has left the file, or where the repo commits it. Add the file to the task's `covered`.
7. A program that writes in the repo while a task runs, such as an editor or a dev server, ends the run `CHANGED`. Stop it, or name what it writes in `scratch`. So does `stamp run | tee run.log` with `run.log` in the repo, since `tee` is not traced. Send the output there with `>` instead.
8. A traced task cannot set up io_uring: the call fails as it does on a kernel without it, and a program falls back to plain calls. A task that cannot do without io_uring fails under the trace, and cannot be a stamped task: run it as an ordinary CI step.
9. `run` needs an strace that can make a call fail, with `-e inject`, and that prints its own id for a child made in a pid namespace, with `--pidns-translation`: strace 5.9 or later. With an older one it says strace is unavailable, and writes untraced stamps.
10. A task that mounts, unmounts, copies a tree with `open_tree`, changes a mount's flags or joins another mount namespace gets no stamp, and neither does one where a process changes its root and then uses a path. `unshare -m`, bubblewrap and a build sandbox do the first. Such a task cannot be a stamped task: run it as an ordinary CI step.
11. A task that runs a program outside the repo and then removes or replaces that program gets no stamp. A package manager that upgrades itself during the task does that. Have the task leave the program as it is, or install into a folder the task makes.
12. CI runners start from a clean checkout, so a task can pass there and end `CHANGED` on a laptop that holds an earlier run's files. Run each task twice in a row locally to find its scratch. Two tasks that one `run` executes and that share a cache are the same case in CI: the second finds the first one's files there.

**What to expect.** Every stamp reads stale once, since the script's format version rose. Run the stale tasks under a trace and commit the stamps, as the `stamp` job does on a pull request.

- A file from before the run that `run`'s input comes from, as with `stamp run < data.txt`, is listed as read.
- Three outcomes of `run` are new. `UNFOLLOWED` means the trace does not show where a path the task used leads, and the skill's "What the trace cannot see" gave the cases, a section since replaced by "What enforcement does not see". `UNLISTED` means a folder in the repo could not be listed, and the task is not run. `UNTRACED` from `run` means the trace could not be read, as when the task removed the trace's file from the temporary folder. None writes a stamp. A trace is read line by line, so a long one is no reason for `UNTRACED`.
- A name under `/dev`, such as a link in `/dev/shm`, is now looked at as any other outside the repo. A link there into the repo lists what it leads to as read.
- A program a task looks for and does not find, as a shell does along `PATH`, is now listed as probed, and so is a folder it tries to `cd` into. Under `--strict` a task whose `PATH` holds a folder in the repo can need a wider `inputs` or `covered`.
- Nothing changes in the workflow file, the commands or the stamps' layout.
