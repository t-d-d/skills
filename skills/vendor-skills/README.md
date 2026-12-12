# Vendored skills

A skill for copying a skill from another repo, updating a copy, and sending a change upstream. It needs nothing beyond git.

## Changes

### 2026-12-12: "Update a copy" reads the upstream change log

**What changed.** "Update a copy" applies the entries in the upstream skill's `## Changes` that were added since the pin, oldest first, and its pull request names each entry it applied. "Send a change upstream" asks for the entry a change needs.

**What a copy does.** Nothing.

**What to expect.** The next update of each copy lists, in its pull request, the change log entries it applied.
