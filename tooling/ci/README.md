---
type: Reference
title: Waiting for GitHub Actions
description: tooling/ci/wait.ts blocks until a pull request's checks, or a commit's on main, have settled; ends at once on a merge conflict, and prints why a failed job failed.
---

# tooling/ci

```sh
bun tooling/ci/wait.ts --pr 33            # after a push
bun tooling/ci/wait.ts --commit <sha>     # after a merge: CI and, when due, Release
```

Run it in the background: its exit wakes you. Do not poll, and do not use
`gh pr checks --watch` or `gh run watch`: neither notices a conflict, and
Actions never starts on a conflicted pull request, so they wait for nothing.

| Exit | Meaning                                                              |
| ---- | -------------------------------------------------------------------- |
| 0    | every workflow passed and it merges cleanly, or it is already merged |
| 1    | a workflow failed; the failing step's last lines are printed         |
| 2    | not settled within `--timeout` (28 minutes)                          |
| 3    | closed without merging                                               |
| 5    | conflicts with its base: merge the base in, push, wait again         |
| 64   | bad arguments                                                        |

A pull request is followed with `gh event listen` (a preview: gh 2.108 or
newer and an enabled account), which reports checks, pushes, merges and
conflicts as they happen. An event only means "read again". It also reads once
a minute, because GitHub works out conflicts only when asked; without the
stream, every 20 seconds. Commits have no event stream and are always read
every 20 seconds.

A push during the wait moves it to the new commit. Taken from Delta's
`tooling/pr`, without its merge queue: here nothing merges by itself.
