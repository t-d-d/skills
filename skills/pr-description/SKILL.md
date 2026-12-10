---
name: pr-description
description: "Write or rewrite a pull request title and body that a reviewer can read in one screen. Use when raising or updating a pull request, or when asked to tidy a description."
---

# Pull request description

§ Running it here names, for this repo, what the sections below describe
by purpose: its template, its readers, its records and its checks.

## Who reads it

The person who merges, and anyone reading the repo's history afterwards.
Neither reads the diff first. They want to know whether the change is
going the right way: is it more complicated than it needs to be, and has
it drifted from what the issue or a design record said. Nothing already
decided there is argued again here.

The body is also the record the next person or agent reads to learn what
the system now is.

## Inputs

Fill it from the diff, the issue, and any design records or rules the
change touched. Do not fill it from memory of the session. Read the diff
once more before writing, and fetch the issue again: an issue edited after
you picked it up changes what the pull request must meet.

For the step line, read what the issue is part of: the parent its body
names, its blockers, and the issues it blocks
(`gh api repos/{owner}/{repo}/issues/<n>/dependencies/blocking`).

## Title

Imperative and specific. It says what changes, and for whom. "Refuse a
link that is not https", not "Fix link validation".

## Body

If the repo has a pull request template, use it: fill every section, strip
the comments, and add no sections. Otherwise use the sections below, in
this order. Aim for about 200 words before *Left for later*. Every
sentence must make sense to someone who has not opened the diff.

**Outcome.** One sentence, two at most. Most readers skim, and this is
the sentence they keep, so it carries both halves: what is true after merge
that was not before, and what that buys. Keep the first sentence near 25
words, and a second one shorter. State the effect, not the diagnosis, and
leave how it works to *Adds / removes*. Where the change corrects a
behaviour, name the old behaviour and the new one.

What it buys is who gains, and what they no longer do, wait for or get
wrong. "Cleaner" and "more consistent" name no gain. A fixed fault is its
own gain, so do not say it twice. A change to tests, structure or tooling
needs the gain most: its effect alone reads as churn.

**Steps.** Where the issue is one step of longer work, add a paragraph of
its own below that, two short sentences at most. It is a step when it has a
parent issue or a native blocked-by link, when an open issue is blocked by
it, or when it finishes what an earlier issue left for later. It names:

- which step this is, and the issue the work started from;
- the next step, and what is true once the last one merges;
- anything this step alone leaves worse until then.

An issue that stands alone gets none.

**Adds / removes.** One line per thing the system gains or loses: a
module, a route, a flag, a dependency, a permission, a stored item, a test
tier. Removals count. Every file the diff changes falls under one of
these lines, so a changed doc, test or shared module is named too. Then
one net line: simpler or more complex, and what the complexity buys. Never
"nothing" when a new mechanism exists.

**Drift.** Only where the pull request departs from the issue's acceptance
criteria, a design record, or the obvious approach, and why. A criterion
met differently from its wording goes here, first. "Matches #N as written"
when there is none.

Found work done in this pull request goes here too: one line each,
saying what was done and why the pull request would be wrong or
incomplete without it. Found work that does not meet that test is an
issue of its own, not a line here.

**Closing keywords.** Only the `Closes #N` lines at the top put a closing
word next to an issue number, and they hold nothing else. GitHub matches
close, fix or resolve plus `#N` anywhere in the body and reads no
negation, so "does not fix #N" closes it. Write "#N is not addressed
here".

**Verification.** A table with one row per acceptance criterion of each
issue this closes. Every criterion gets a row, including ones nothing
answers yet. The rows come from the issue, never from what the session
chose to test.

Where an issue is delivered over several pull requests, only the closing
one carries the table. The table describes the issue's state, not this
pull request's part, so a cell may name a test that landed earlier, and
then says which pull request landed it. A pull request that closes no
issue has no table: it says so, and names in a line any test it adds.

A check the pull request adds for its own reasons, such as a log sweep or
a metric to watch, goes in a second table under the first, labelled
"Beyond the issue". The label is a line above the table, not a section.
Each row gives the check and the issue that will run it, because a row in
a merged body schedules nothing. A criterion the issue does not carry
goes there too.

`Green at` is one of:

- `merge`: a test that runs on the pull request answers it.
- `deploy`: a check that runs after a deploy answers it, where the repo
  has one.
- `by hand`: only a person can check it. Say exactly what to do.
- an issue number: nothing answers it yet, and that issue owns it. The
  number appears again under *Left for later*.

Where the change corrects a behaviour, the row for it names the test and
says that it failed on the old behaviour. A reader who has not opened the
diff reads that to tell a correction from a new feature.

A dash is not a value. Below the table, say what was not checked and why,
one line each.

A bug reported from where users see it, such as a phone, a browser or a
live host, is not settled by a test that runs somewhere else: a unit test
shows the branch behaves, not that the bug is gone where it was seen. A
line saying it was not checked there is not enough either. Its row is
green at a check that sees that surface, or names the issue that will
check it there.

**Left for later.** One line per issue filed, with its number and why it
waits. "None" when there is nothing.

## Not in the body

- The story of the work. No "failing test first" or "the review found". A
  Verification row saying its test failed on the old behaviour is a fact
  about the change, not the story.
- Test counts, line numbers, commit hashes. A number goes in only when it
  changes what the reader decides.
- A file list. The diff has it. *Adds / removes* names what each changed
  file gives the system, not its path.
- A defence of a choice nobody would question.
- A restatement of the issue or a design record. Link it, or say where
  this departs from it.
- A criterion the issue does not carry, in the first table. It belongs in
  *Beyond the issue*.

Run the `unslop` skill over the result.

## Self-check

1. Could a reader who has not opened the diff say in one sentence what
   this adds to the system and what it costs?
2. Does the first sentence of *Outcome*, read alone, say what changed and
   why it is worth merging? Where this is a step, does the next line say
   what follows it?
3. Is the first sentence of *Drift* the thing most likely to make the
   person merging stop?
4. Does every acceptance criterion appear in the table, and does every
   row that is not green at merge say who checks it or which issue owns it?
   Is any row claimed green that is not?
5. Does every file the pull request changes
   (`git diff --name-only origin/main...HEAD`) fall under a line in
   *Adds / removes*?

## Example

An illustration of the shape, not a real pull request.

> Closes #12
>
> ## Outcome
> `report --json` prints its rows as one JSON array, so a script no longer
> parses the table.
>
> ## Adds / removes
> - Adds the `--json` flag to `report`, with its tests and its README
>   example.
> - Net: one flag and one output path. No new dependency.
>
> ## Drift
> Matches #12 as written.
>
> ## Verification
> | Acceptance criterion | Answered by | Green at |
> |---|---|---|
> | `--json` prints the rows as a JSON array | `test/report.test.ts` | merge |
> | Without the flag the table is unchanged | `test/report.test.ts` | merge |
> | The README shows the flag | Run the README's example on a real report | by hand |
>
> ## Left for later
> None.

A step's *Outcome*, from a pull request that changes only tests:

> ## Outcome
> The report tests build their rows with the report's own builder, so a
> new column no longer needs a helper kept in step.
>
> This is step 2 of 3 from #40. After #42, a row with a missing column
> fails the types in every report test, and until then one passes
> unnoticed in four files.

## Running it here

Replace each line with this repo's own. Leave out a line the repo has
nothing for.

- **Template:** the pull request template's path, such as
  `.github/pull_request_template.md`.
- **Readers:** who merges, and any review that reads the body and not the
  diff.
- **Records:** what the repo calls its design records and written rules,
  and where they are.
- **Green at:** what answers a row at `merge`, such as the command CI runs
  on a pull request, and at `deploy`, such as a check the deploy runs.
- **More:** anything else a body here must carry, such as a preview link
  for a changed page.
