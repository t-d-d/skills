---
name: fetch-ticket
description: "Gather everything needed to work on a GitHub issue: its body, labels, blockers, the parent issue and the issues it points to, and the written rules that bind it. Run first whenever given an issue number."
argument-hint: "<issue-number>"
---

# Fetch a ticket

Gather context for the issue you were given. Read § Running it here first:
it names, for this repo, what the steps below describe by purpose.

1. **Fetch the issue**: title, body, state and labels.
   `gh api repos/{owner}/{repo}/issues/<number>`.
2. **Stop if it is not yours to start.** That means it is closed, it
   carries the label that holds a ticket for a person, or another session's
   pull request for it is already open. Say which in a comment on the
   issue, and stop. If the open pull request is your own, carry on with it.
3. **Check the blockers.** The issue's dependencies list them
   (`gh api repos/{owner}/{repo}/issues/<number>/dependencies/blocked_by`),
   and nothing else does: a blocker named in the body is not one. Fetch
   each one's state. The list leaves out a blocker you cannot see, but the
   issue's `issue_dependencies_summary.blocked_by` from step 1 still counts
   it, so where that count is more than the open ones you found, an open
   blocker is hidden from you. If any is open, say so in a comment on the
   issue and stop. A closed
   Human chore records its result in its closing comment. Read it when the
   issue says it needs that result.
4. **Read the comments** for anything the body does not already say. A
   well-written issue has nothing new there.
5. **Follow the links.** Read the parent issue the body names, and every
   issue it cites. Decisions live in issues, not in the repo.
6. **Check the written rules** and read every one that matches the work.

Then state, before writing any code:

- what the issue delivers, in one or two sentences
- its acceptance criteria, copied exactly
- the rules that bind it
- anything in the issue that conflicts with a rule or with the parent.
  If there is a conflict, report it in a comment on the issue and stop.

## Running it here

Replace each line with this repo's own.

- **GitHub:** how a session here reaches GitHub, such as a skill to read
  before the first `gh` command. Leave the line out where plain `gh` works.
- **Hold label:** the label that keeps a ticket for a person, such as
  `mode: human`.
- **Parent:** the line in a ticket's body that names its parent, such as
  `Parent PRD: #N`, and the label the parent carries.
- **Written rules:** where the repo keeps them, and the skill or command
  that lists which ones match a change.
