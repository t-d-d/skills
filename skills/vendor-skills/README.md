# Vendored skills

A skill for copying a skill from another repo, updating a copy, and sending a change upstream. It needs nothing beyond git.

## Changes

### 2026-12-15: an update reads changes made before the skill's folder moved

**What changed.** Where the upstream skill's folder moved within its repo after the pin, "Update a copy" finds the new path from the renames since the pin, reads what changed over every path the folder had, and moves the path in the credit's URL along with the pin. Before, it sent a session to `git log --follow`, which cannot find where a gone folder went, and read only one path, so it could miss a change and skip its change log entry.

**What a copy does.** Nothing.

**What to expect.** An update of a copy whose upstream folder moved takes the changes made before the move as well as after it.

### 2026-12-15: a copy pinned before the log takes entries by ancestry

**What changed.** Where a copy was pinned before the upstream skill kept a change log, "Update a copy" takes an entry only where its change is among the commits since the pin, by ancestry, whatever the entry's date. Before, it skipped every entry dated before the pin's date, so it could skip a change that was pushed before the pin and merged after it.

**What a copy does.** Nothing.

**What to expect.** The first update of a copy after its upstream skill starts a change log may apply an entry dated before the copy's pin.

### 2026-12-13: a copy whose comment names another procedure is left to it

**What changed.** "Update a copy" leaves a copy whose comment above `credits:` names another procedure, and lists it as left. "Edit a copy" sends a session to that procedure before it edits such a copy. A copy whose comment points at this skill, or names no procedure, is this skill's, as before. "Copy a skill" replaces any comment the upstream file had above `credits:`.

**What a copy does.** Nothing.

**What to expect.** An update leaves alone a copy whose comment names another procedure, and lists it as left.

### 2026-12-13: an unattended update raises issues only on its own upstream

**What changed.** The prompt in "Keep copies current" names an owner, and a run with nobody watching raises an issue upstream only on that owner's repos. It lists any other copy's change in its pull request, or in an issue in its own repo where it raises no pull request, for a person to send. "Send a change upstream" points to that limit.

**What a copy does.**

1. Where the repo has a schedule for "Keep copies current", add to its prompt the sentence on sending changes upstream from that section, with the GitHub owner whose repos its runs may raise issues on in place of `<owner>`.

**What to expect.** A weekly run raises no issue on another author's repo. Changes for those repos appear in its pull request or in an issue in the repo.

### 2026-12-13: copies are kept current on a schedule

**What changed.** A new section, "Keep copies current", runs "Update a copy" over every copy on a schedule and gives the prompt the schedule holds. "Update a copy" raises one pull request for all the copies, none where nothing changed, and no second one while an earlier one is open. It raises no issue where an open one already carries the change, upstream or in its own repo, and raises the issue in its own repo where it cannot write upstream. "Copy a skill" ends by setting up the schedule.

**What a copy does.**

1. Where the repo has copies and no schedule for them, set one up that runs weekly with the prompt in "Keep copies current", using any scheduler that starts sessions for the repo, such as a gh-governor periodic, a scheduled task or a scheduled workflow.

**What to expect.** A pull request each week in which an upstream skill changed, and none in a week in which nothing did.

### 2026-12-12: "Update a copy" reads the upstream change log

**What changed.** "Update a copy" applies the entries in the upstream skill's `## Changes` that were added since the pin, oldest first, and its pull request names each entry it applied. "Send a change upstream" asks for the entry a change needs.

**What a copy does.** Nothing.

**What to expect.** The next update of each copy lists, in its pull request, the change log entries it applied.
