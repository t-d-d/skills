# Fitting task types into the stamped tier

Read the section for the kind of task being added. Each says what the inputs are, what to pin, and what the exploratory twin looks like.

## LLM evals

Good fit, and usually the most expensive thing in the repo.

- **Inputs:** prompts, eval cases, graders, the harness code, the lockfile.
- **Pin:** the exact model version, through an env var listed in `env` or a config file in `inputs`. An alias such as "latest" drifts without any file changing, so the stamp would go on claiming a result that no longer reproduces.
- **Result:** write scores to the `result` file. Gate on a threshold inside the task (exit non-zero below it) so the stamp records the number and the git diff shows drift over time.
- **Nondeterminism:** sampling makes reruns differ. Use temperature 0 where the provider allows, enough cases that the aggregate is stable, and a threshold with margin. `audit` compares exit status and prints result differences without failing on them, which suits scores that wobble slightly.
- **Twin:** the same eval against the newest model version, scheduled, non-gating.

## Property-based tests

Two different jobs that belong in different tiers.

- **Fixed seed, large case count:** stamped. Put the seed in a file or the test source so it is part of the hash. This is the gate.
- **Fresh seed, larger count:** the twin. Scheduled, reported, not a gate. Log the seed on every run so a failure can be replayed.
- **Counterexamples:** when the twin finds one, check the shrunk case in as a permanent example test. That changes the inputs, so the stamped run goes stale and reruns with the new case included.

## Page-level UX and browser tests

Good fit when the page is tested in isolation with data stubbed. End-to-end tests against a real backend do not belong here.

- **Inputs:** the page, its components, shared styles and design tokens, fixtures, test code.
- **Dependency source:** `stamp discover` is weak here, and enforcement needs wide globs, because a dev server or bundler reads far more than one page uses. Take the per-page module list from the bundler (for example the module graph a Vite or Rollup build can emit) and either generate the `inputs` globs from it or diff it against them as a second coverage check. One task per page keeps reruns narrow.
- **Pin:** browser version and fonts, by running in a fixed container image and listing the browser version command in `tools`. Rendering differences between machines otherwise look like regressions.
- **Fan-out:** a change to a shared component or token reruns every page that uses it. That is correct.
- **Screenshots:** visual baselines are already checked-in evidence and sit naturally beside the stamp. Keep baselines in `inputs`, and write new captures to a folder named in `scratch`, since a second run writes over the first run's captures.
- **Rendered assets that ship:** where the task writes images the repo commits, list them in `outputs` and give the task `"ci": "rebuild"`, so CI builds the ones that ship.
- **Who makes them:** where every author can make the screenshots, keep the default `"local": "require"` with `"ci": "rebuild"`, so the author looks at them before pushing. Where some authors cannot, as on a machine without the pinned browser or fonts, give the task `"local": "defer"` with `"ci": "rebuild"`, so CI makes them. See "Leaving a task to CI" in `SKILL.md`.
- **Twin:** the same pages on the newest browser release.

## Model checking and proofs

The best fit. Deterministic, slow, and the inputs are a few spec files.

- **Inputs:** the specs and the checker configuration (bounds, constants, invariants).
- **Pin:** the checker version in `tools`.
- **Result:** states explored and depth are worth recording, since a sudden drop often means a constraint has made the model vacuous.
- **Twin:** larger bounds, scheduled.

## Builds and generated artefacts

Generated code, a compiled bundle the repo ships from git, rendered images, a lockfile or a table worked out from other files. Fits when the build is slow, or needs a tool the ordinary test job does not set up, and gives the same bytes every time. A build whose output the repo does not commit fits as a check: name its output folder in the task's `scratch`, as `dist/**`. `run` empties it before the task runs.

- **Inputs:** the sources, the build script and its config, the lockfile.
- **Outputs:** list every committed file the build writes in `outputs`. `check` then fails on an output edited by hand, and on one committed without its stamp. Keep them out of `.gitignore`: an ignored file cannot be an output. The kernel refuses an enforced task's write to any other file in the repo.
- **Pin:** the compiler or generator version in `tools`.
- **Same bytes:** take the time, the host name, absolute paths and unordered listings out of the output. Sort what the build walks, and set `SOURCE_DATE_EPOCH` in the task's `run` where the tool reads it. `audit` fails on a rerun whose bytes differ, and a build that cannot give the same bytes twice does not belong.
- **In CI:** a build whose bytes repeat on any machine takes `"ci": "confirm"`, the default, so CI fails where its rerun of an author's stamp writes different bytes. Screenshots and rendered assets, which differ between machines by fonts and rendering, take `"ci": "rebuild"`, so CI commits the ones it built. See "Local stamps versus CI stamps" in `SKILL.md`.
- **Old outputs:** have the build clear its output folder first, where it writes whole folders. A file an earlier build left there stays in the stamp, and `run` prints it as matched and not written.
- **Its own last output:** a build that reads what it wrote last time has an input no hash pins, and enforcement does not refuse the read, since a task may read its outputs. Build from the sources alone. A build that reads back what it writes can build in a folder git ignores, named in `scratch` as `build/**`, which `run` empties first, and copy the files into place. To clear an output folder, use `find dist -mindepth 1 -delete`: an enforced task may not remove the folder itself.
- **Used by another task:** a task that reads the outputs lists them in its `inputs`, and sits after the build in the config. Where the output is not committed, have each task that needs it build it as part of its own `run`, or that task depends on a git-ignored file the hash cannot see.
- **Twin:** the same build with the newest version of the generator, scheduled, with its diff reported.

## Tasks that do not belong

- Tests against live services, shared databases or deployed environments.
- Anything whose pass/fail depends on the date, the network or machine load.
- Fast unit tests. The freshness check costs about as much as running them.
- Quick builds. An ordinary test that builds the file again and compares it with the committed one is simpler, and needs no stamp.
- Tasks whose inputs are effectively the whole repo. They rerun on every change anyway, so the stamp adds churn without saving work.
