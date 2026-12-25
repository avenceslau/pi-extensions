---
name: correct
description: Makes the mistakes agents keep repeating in a repository impossible, or caught by a check that fails.
license: MIT
disable-model-invocation: true
---

# Correct

The user keeps correcting agents in this repository for the same mistakes. Change the repository so the next agent can't make them. Any text after this skill is what to focus on; without it, cover the whole repository.

Assume every contributor is an agent that sees only the files it opened, copies the nearest example, and takes the shortest path that compiles. Design the repository so a change that looks right from one file is right for the whole repository.

"Agent instruction files" below means the repository's `AGENTS.md` (or its equivalent, such as `CLAUDE.md`) and the user's global one, plus the rules the `pi-extensions` package applies in every repository: its hygiene rules (`extensions/hygiene/traits/`) and the agents its post-change audit runs (`agents/`). `pi list` prints where the package is installed.

## Find the mistake classes

First, read recent commits, reverts, review comments, agent instruction files, and comments that explain workarounds. Group the mistakes into classes. A class counts once it has happened twice.

## Fix each class at the highest level that works

1. **Eliminate it with architecture.** Give each piece of state one owner and each task one supported way. Hide internals so the wrong import fails. Replace hand-synced lists with one source of truth. Delete old ways and dead code an agent would copy.
2. **Enforce it with types so the bad state can't be written.** If bad code still compiles, add a lint or CI check whose error names the file, type, or function to use instead. If the pattern is already common, fail only when a change adds more.
3. **Test the behavior.** Fix or delete any test that still passes when the behavior it checks breaks, or that fails when only the internals change.
4. **Write docs or agent rules last, only for judgment calls.** Nothing fails when an agent skips them.

A lint belongs in the repository's own linter, so it runs in CI and for every contributor. The hygiene rules and the audit run only in Pi sessions: propose a change there, in the `pi-extensions` repository, when the same mistake happens across repositories, and don't count it as a CI check. A hygiene rule or audit agent that relies on a model's judgment is an agent rule (level 4), not a lint.

## Fix and prove

Then fix the most frequent classes now, one commit each. Prove each new check fails on a real past mistake. Run the same command locally and in CI. Exceptions go on the offending line with a reason, an expiry date, and a human's approval.

## Keep the rule table

Last, keep a table in the repository's `AGENTS.md` (or its equivalent) that pairs each rule with what enforces it. When the user corrects you, fix the mistake and add the rule. If the rule was already there and nothing enforces it, that's a repeat, so fix it at the highest level in the same change. Drop a rule once its mistake can't happen.

**Reply:** each class with its evidence, the level you picked, and why a higher level didn't work.

---

Adapted from [`correct` in backnotprop/pstack](https://github.com/backnotprop/pstack/blob/main/skills/correct/SKILL.md), copyright 2026 Lauren Tan, under the MIT license in `LICENSE`.
