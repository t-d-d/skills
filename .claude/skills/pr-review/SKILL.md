---
name: pr-review
description: The checklist governor's PR review reads for this repo's pull requests. Use to review a pull request here by hand.
metadata:
  # A copy of a governor example. To update it, read https://github.com/t-d-d/gh-governor/blob/main/examples/setup.md
  credits:
    - skill: pr-review
      url: "https://github.com/t-d-d/gh-governor/blob/482ccd5e4f2dc56b7a8efe92153c431ec299cc64/examples/loops/pr-review/SKILL.md"
---

# PR review

Read the pull request's description, its changed files and the tickets it
closes, then answer each test in order. The review sees no diff, so the
description is the evidence. Governor decides tests 1, 7 and 8 in code
before the model reads anything, and the model answers tests 2 to 6.

## The checklist

1. **Every ticket it closes is open, claimed and allowed.** One that is
   closed, carries neither the claim label nor a label pickup excludes, or
   breaks a `prReview.tickets` rule fails. So does one another open pull
   request also closes. Governor checks this in code.

2. **The description says what the change does, and that is what the
   tickets it closes asked for.** It says what is true after the merge that
   was not before, and who gains. "Cleaner" or "more consistent" alone
   names no gain, and fails. Where the pull request is one step of longer
   work, it says which step, what follows, and what this step leaves worse
   until then.

3. **What it adds or removes needs nobody but the author.** A new secret,
   a paid service, a wider permission, a setting only the owner can change,
   or a dropped safety check fails.

4. **Where it departs from a ticket it closes, it says why.** Doing less
   than a ticket asks, with a reason, passes. Work the tickets did not ask
   for, with no reason given, fails.

5. **It answers every acceptance criterion of every ticket it closes.**
   Each criterion is met by a named test or check, or left with the reason
   test 4 asks for. A criterion only the owner can check after the merge
   may say so. A second table under a line that says "Beyond the issue"
   answers no criterion: each row whose check runs after the merge names
   the open issue that will run it. A pull request that closes no issue has no table, and passes
   this test when it says so.

6. **It leaves no loose end.** Anything it found and did not do is an
   issue it names, or it says there is none.

7. **No changed file is on the human-only list** (`prReview.humanOnly`).
   Governor checks this in code, and a pull request changing one waits for
   a person.

8. **No required check is red on its head.** Governor checks this in code,
   and a push that turns the check green meets it.

## The answer

- **`success`** for a pull request that meets every test and is one of the
  kinds "Running it here" lets merge unread. Its reason says which kind,
  and what in the description shows it.
- **`neutral`** for a pull request that meets every test and is none of
  those kinds. Its reason is one sentence: what it buys, then what it
  costs. Also for a first failed test no edit to the description can meet,
  naming that test.
- **`failure`** for a first failed test an edit to the description can
  meet, naming the test and the edit.

## Running it here

- **Description:** `.github/pull_request_template.md`. Outcome answers
  test 2, Adds / removes test 3, Drift test 4, Verification test 5 and
  Left for later test 6.
- **Kinds that merge unread:** two, each said so in the description.
  - A change that simplifies the code and changes no behaviour.
  - A correction of a behaviour nobody chose. It meets all five of these:
    - The old behaviour was not a decision. It is one only where a ticket
      the pull request closes, or its description, says someone asked
      for it.
    - The new behaviour gives nothing up. The ticket says what was wrong
      or lacking in the old one, and the Outcome names no loss or added
      cost. A trade of one thing for another is not a correction.
    - Nothing outside this repo is named as reading the old behaviour.
    - It changes nothing else: no new option, setting or feature.
    - The Verification table names a test that failed on the old
      behaviour and passes now.
- **Owner-only things:** a secret, a repository setting, the repo's
  visibility, and the marketplace entry on a claude.ai account.
- **A change a copy would notice.** A pull request that changes a file
  under `skills/<name>/` other than a test, and whose "For a repo with a
  copy" says a copy has something to do or notices something, lists
  `skills/<name>/README.md` among its changed files and names the new
  `## Changes` entry by its heading. One that does not fails test 4, as a
  departure from README.md's "Writing a skill for this repo" that Drift
  does not explain.
