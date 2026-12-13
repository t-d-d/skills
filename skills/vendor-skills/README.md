# Vendored skills

A skill for copying a skill from another repo, updating a copy, and sending a change upstream. It needs nothing beyond git.

## Changes

### 2026-12-13: copies are kept current on a schedule

**What changed.** A new section, "Keep copies current", runs "Update a copy" over every copy on a schedule and gives the prompt the schedule holds. "Update a copy" raises one pull request for all the copies, none where nothing changed, and no second one while an earlier one is open. It raises no issue where an open one already carries the change, upstream or in its own repo. A run with nobody watching raises an issue only on an upstream its prompt names, lists any other change for a person to send, and raises the issue in its own repo where it cannot write upstream. "Copy a skill" ends by setting up the schedule.

**What a copy does.**

1. Where the repo has copies and no schedule for them, set one up that runs weekly with the prompt in "Keep copies current", with the repo's own upstream owner in place of `<owner>`, using any scheduler that starts sessions for the repo, such as a gh-governor periodic, a scheduled task or a scheduled workflow.

**What to expect.** A pull request each week in which an upstream skill changed, and none in a week in which nothing did.

### 2026-12-12: "Update a copy" reads the upstream change log

**What changed.** "Update a copy" applies the entries in the upstream skill's `## Changes` that were added since the pin, oldest first, and its pull request names each entry it applied. "Send a change upstream" asks for the entry a change needs.

**What a copy does.** Nothing.

**What to expect.** The next update of each copy lists, in its pull request, the change log entries it applied.
