---
name: stamped-tests
description: Replaced by the `stamped-tasks` skill, which stamps slow tests as this one did, and builds whose outputs the repo commits. Use `stamped-tasks`.
---

# Stamped tests

This skill is now [`stamped-tasks`](../stamped-tasks/SKILL.md). Follow that one.

It stamps a slow test as this skill did, with the same script name, config file and `.stamps/` folder. It also stamps a build whose outputs the repo commits. The script and its test are in that folder and no longer in this one.

A repo with a copy of this skill updates to `stamped-tasks`. Its `README.md`, under "Coming from `stamped-tests`", lists what the repo changes.
