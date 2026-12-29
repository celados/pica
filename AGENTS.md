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
- Secrets are references (`env:`, `file:`, `latch://`), never values, in config,
  output or logs.
- `bun run check` is the whole gate.
- Team TypeScript rules → `~/workspace/docs/guide/typescript.md`; argc CLIs →
  `~/workspace/.agents/skills/argc-celados/SKILL.md`.
