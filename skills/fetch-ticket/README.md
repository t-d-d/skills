# Fetch a ticket

A skill a session runs first when it is given a ticket.

## What it does

The session reads the ticket, its comments, its blockers, its parent and the issues the parent cites, and the written rules that bind the work. It stops, and says why in a comment, where the ticket is closed, held for a person, already has another session's pull request, or waits on an open blocker. Otherwise it states what the ticket delivers, its acceptance criteria, the rules that bind it, and any conflict, before it writes any code.

## When a session runs it

First, whenever a session is given an issue number, by a person or by a tool that starts sessions on tickets.

## What it needs

- The `gh` CLI, or another way for a session to read issues, their comments and their blocked-by links.
- A label that holds a ticket for a person.
- A line in a ticket's body that names its parent, where the repo files tickets under a parent.
- Written rules, and a way to list the ones that match a change. A repo with none drops step 6.

## Fitting it to a repo

- Rewrite its last section, "Running it here": how a session reaches GitHub, the hold label, the parent line and its label, and where the written rules live.
- In a repo with no written rules, take out step 6, the rules line under "Then state" and the "Written rules" line.
- Add this line to the repo's `CLAUDE.md`, so every session runs it:

  ```
  Given an issue number, run the `fetch-ticket` skill first.
  ```
