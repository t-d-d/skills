---
name: pre-push
description: "Catch up to origin/main, run the repo's checks on the merged tree, have the diff reviewed with code-review, then push and raise or update the pull request. Run before every push."
---

# Pre-push

Order: catch up, check, review, push. A check only counts against the
merged tree. § Running it here names this repo's checks, its written
rules and who merges.

## 1. Catch up

`git fetch origin main`, merge it in, and resolve conflicts until
`git diff --check` is clean. Don't squash for its own sake. On a branch
you have not pushed yet, you may rebase when commits back each other out
or churn the same lines. On a branch already pushed, merge and do not
rebase: a rebase there needs a force push, and many repos refuse one.

## 2. Run the checks on the merged tree

- The repo's check command if you touched code. For a docs-only change,
  skip it.
- Where the repo has written rules, re-read each one that matches a path
  in your diff (`git diff --name-only origin/main...HEAD`). Confirm the
  diff keeps every rule in it.
- If the diff changes what a rule means, the pull request carries what
  that takes in this repo. A change of wording only needs nothing.

## 3. Review the diff

Commit your work before the review starts, so the working tree is
clean and anything in it afterwards came from the review. If you cannot
commit yet, save `git diff` to a file outside the repo and note the
untracked files `git status` lists. That is your own work, and the
review must not cost you it.

The session that wrote the code does not review it. Start one sub-agent
with a fresh context, give it no part of this conversation, and have it
run the `code-review` skill at `high` over `git diff origin/main...HEAD`
and report its findings back to you, changing no file. Without that
range the skill reviews only the commits since the last push, or
compares against a local `main` that step 1 did not update. This holds
whatever the skill would do at that level: if it would run its review
angles inline in the session that calls it, that session is the
sub-agent, not yours. If you cannot start a sub-agent, stop and say so:
do not review your own diff and push.

When it reports, run `git status` and revert only what is new since the
review started. With a clean tree before it, that is every change. With
uncommitted work, it is any file not in your note, and in a file you had
changed, whatever differs from the diff you saved. Your own work stays.
At high effort the skill also reports findings it is
unsure of. It reads neither the issue nor the repo's written rules.
Judge each finding against both, and make the fixes you keep yourself.

If the skill is not available, start two sub-agents with a fresh context
over the same range, one for correctness and one for conventions and test
quality. Give both the issue text and the written rules from step 2.
Commit or note your work before they start, as above, and afterwards
revert only what they left. Judge their findings and apply the ones you
fix yourself.

The review does not make two checks. Make them yourself over the same
diff:

- A comment the diff adds that states an invariant, such as "keep in
  sync with" or "must match", describes a check nothing runs. Replace it
  with a test, a type or a lint rule that fails when the two sides
  drift, or have the comment say why no check can see it.
- A change to a field another reader shares, such as a stored attribute,
  a wire or log field, or a pattern another tool matches, is checked
  against the field's other readers and writers. Search for the name it
  has on the wire, in every language the repo holds: a search for the
  code's own identifier stops at those boundaries. A reader it breaks is
  fixed here or filed.

Every finding ends one of three ways:

- **Dismissed** as wrong. Dismiss a finding that names a failure only
  after you have traced it through the code or run it, and it did not
  happen. Saying it is wrong, or pointing at a line, is not enough.
- **Fixed** in this branch.
- **Filed** as an issue, when it is real but the branch did not cause it,
  or it is too big for a review fix. File it before pushing and link it
  under *Left for later*, saying that it is real and why it waits, so
  nobody reads it as declined. A finding that exists only in a pull
  request body is lost at merge.

If you fixed code, commit the fixes and run the check command again.
If that second run of the check command fails, and the fix it needs
changes the design rather than a line or two, that fix goes back through
the review.

## 4. Push

Run `git fetch origin main`. If it fails, run it again, up to three
tries in all. If the third try fails, stop: do not push, and report the
fetch's error.

After a fetch that succeeded, run `git merge-base --is-ancestor
origin/main HEAD` as a separate command with no `git push` in it. Read
this test only after a fetch that succeeded: a failed fetch leaves
`origin/main` where it was. Exit 0 means main has not moved: go on to
the push. Exit 1 means it moved: go back to step 1 and merge it in.
Then, if the new commits from main touch any file your diff touches, or
the merge had conflicts, run step 2 and step 3 again, the checks and the
review. If they touch no such file, skip both. Either way, come back to
the start of this step.

Then push, in this order:

- **Draft:** if the pull request is already open and ready, set it to
  draft. If it is open and in draft because this session set it to
  draft, in this run of the step or an earlier one, and has not set it
  back to ready since, leave it in draft: Ready sets it back. Any other
  draft, leave in draft and do not set ready in this step: a person, or
  another session, may be holding it. This includes a draft left by a
  session that was cut off between Draft and Ready, because nothing on
  the pull request tells that draft from one someone is holding. Say
  that the pull request is in draft, that this session did not set it
  to draft, and that someone has to set it ready or say who holds it.
  Say it where § Running it here says, and in your reply.
- **Push** the branch. Never push to main.
- **Description:** if the pull request is open, run the `pr-description`
  skill over the final diff and update its title and body, while it is
  still in draft. A review that starts on ready then reads the new
  description.
- **Ready:** if this session set the pull request to draft, in this run
  of the step or an earlier one, and has not set it back to ready since,
  set it back to ready. A draft the Draft bullet left alone is not one
  of these. This is the last thing the step does. Do it once every
  run you started on the branch is green at the head you pushed, and,
  where the pull request check runs on a draft, once that check is green
  too. Where the check does not run on a draft, or no check runs on the
  pull request, the runs you started are all you wait for, and where
  § Running it here does not say, take it that the check does not run
  on a draft. Where you started no run either, set it ready straight
  after the description.

The session does not end with a pull request it set to draft still in
draft, even when it stops on a run it cannot make green.

## 5. Raise the pull request

- Raise a new pull request ready for review, not draft. This is about
  raising one. It does not let you set ready a draft step 4 left alone.
- Raise it only once every run you started on the branch is green at the
  head you raise. A red run is a fix and a re-run, a cancelled one is a
  re-run, and a new push needs its runs again.
- Title and body: the `pr-description` skill. An existing pull request
  had its description rewritten in step 4, before it was set ready.
- Confirm the pull request is mergeable. Where a check runs on the pull
  request, wait for it. If it is red, fix it and push again. Finish only
  when it is green.
- Do not merge it.

## Running it here

Replace each line with this repo's own. Leave out a line the repo has
nothing for.

- **Checks:** the command that runs the repo's checks, such as
  `npm run gate`, and any check one kind of change needs beyond it.
- **Written rules:** where they are, and what lists the ones that match a
  diff, such as the `constraints` skill and `docs/constraints/`. Also
  what a change to a rule's meaning takes, such as a link to the issue
  where the owner agreed it.
- **Pull request check:** the check to wait for, by name, or that none
  runs on a pull request. Also whether it runs on a draft.
- **Draft and ready:** how a session sets an open pull request to draft
  and back to ready, such as a REST call where `gh pr ready` is refused.
  The session sets ready, before it ends, a pull request it set to
  draft, as step 4 says. Also where a session reports a draft it left
  alone, such as a comment on the pull request, where nobody reads a
  session's replies.
- **Who merges:** such as the owner, or a review that merges what passes.
- **More:** anything else a push here needs, such as a run to start on
  the branch, or another way a finding may end.
