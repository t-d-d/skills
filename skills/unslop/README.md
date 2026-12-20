# Unslop

A skill that cuts AI tells from prose: filler, stock vocabulary, mannered phrasing and punctuation habits. It came from pstack in cursor/plugins, and its credit pins the commit.

## What it does

The session scans a piece of writing for the numbered patterns, rewrites it, and cuts what adds no fact. Other skills cite the rules by number.

## When a session runs it

On any prose a reviewer or another agent will read: pull request descriptions, issue bodies, docs, commit messages and chat replies.

## What it needs

Nothing.

## Changes

Newest first.

### 2026-12-20: each rule is one line, and the process is one paragraph

**What changed.** The skill takes pstack's shorter text. Each rule is now one or two sentences, with fewer examples and shorter word lists, and the rule numbers stay the same. The "Process" and "Patterns to detect and fix" headings and the per-group headings are gone: the steps, this repo's self-audit included, are one paragraph at the top, and the rules follow the paragraphs this repo added.

**What a copy does.**
1. Where the repo's own text names the "Process" or "Patterns to detect and fix" section, point it at the skill as a whole, or at a rule by its number.

**What to expect.** The skill is about half as long. A rule cited by number means what it meant before.
