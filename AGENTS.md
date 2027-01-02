# pica

- Before changing task identity, the ledger, a provider or storage contract, or the
  commands → [the proposal](docs/proposals/2026-12-29-pica-standalone.md): decisions
  and their reasons. Change it in the same commit when one no longer holds.
- **Never pay twice by accident.** A submit whose answer was lost is never resent
  automatically, and nothing written in a script may force a paid retry.
- **`packages/core` and `packages/fal` run in Bun, Workers and Convex**: Web APIs
  only, no `bun:*` or `node:*`, no credits, organizations or accounts.
- **A provider's parameters and results stay its own**: no renaming, merging or
  filling in defaults. Only files are unified, as `File`. Curated models belong to
  Pica Cloud, in Delta.
- **Tests never call a paid endpoint.** A live check is run by hand, with a budget.
- Never print or log a secret. In a config, a reference (`env:`, `file:`, `latch://`)
  or the key itself: where to keep it is the user's own choice.
- `bun run check` is the whole gate. After changing the executor, the ledger, a
  provider or their tests, also run `bun run mutants`: it breaks one safeguard at
  a time and every one must be noticed. A new safeguard gets a line there.
- **A bug is closed only when a loop turned red on the old code** → [reliability](docs/reliability.md):
  the loops, which one should have stopped it, and the list of what got past. A test for
  the one example is not enough.
- A vendor fake is never more lenient than the vendor, and what it expects is written by
  hand or recorded, never read from the code under test.
- **A new provider passes `providerContract`** (`packages/testkit`) before anything
  is paid through it. A failing simulated world replays with `PICA_SEED=<n>`.
- After changing money, receipts or retries, read what `bun run automutants <file> <tests>`
  lists: lines that no test would miss.
- After changing help, hints, tables or commands, run `bun run exam`: two agents that
  know nothing do real tasks for a few cents. Read `calls.jsonl` of what they missed
  or did in a roundabout way; fix what the tool said, not the task.
- After a push or a merge, wait with `bun tooling/ci/wait.ts --pr <n>` (or `--commit
  <sha>`) in the background → [tooling/ci](tooling/ci/README.md). It also ends on a
  merge conflict, where the checks would never start. Never poll.
- Every input has a name: no positional arguments.
- This repository is public: no customer, account or machine names in code, commits,
  issues or pull requests, and no other project's internals.
- On a Celados machine: TypeScript rules → `~/workspace/docs/guide/typescript.md`;
  argc CLIs → `~/workspace/.agents/skills/argc-celados/SKILL.md`.
