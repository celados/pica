---
type: Reference
title: pica
description: >
  Generate images, video and audio from code an agent writes: your own provider key,
  local files, and a local ledger that never pays twice for the same request.
---

# pica

An agent queries models and past work with SQL, and generates with a script.
Running the script again reuses what is done and picks up what is not.

Status: the ledger and executor exist (`packages/cli/src/ledger`, `src/run`), but only
`pica peek <model>` is a command yet; the design and its phases are in
[the proposal](docs/proposals/2026-12-29-pica-standalone.md). Until phase 4 the
`pica` on team machines is still the one in Delta (`apps/pica/cli`).

## Packages

- [`packages/core`](packages/core) (`@celados/pica-core`): the model catalog, input
  and output schemas, USD pricing, media probing, and the `Provider` and `Storage`
  contracts. Pure functions over Web APIs.
- [`packages/fal`](packages/fal) (`@celados/pica-fal`): fal's queue, webhook, catalog
  and billing protocol, and how each curated model maps onto it.
- [`packages/cli`](packages/cli): the `pica` command.

Pica Cloud (organizations, credits, the web pages) lives in Delta's `apps/pica`.

## Develop

```sh
bun install
bun run check   # format, lint, types, dead code, build, tests
bun run start peek pica/bytedance/seedream-5.5
```
