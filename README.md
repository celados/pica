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

```sh
export FAL_KEY=…                       # or a reference in pica.config.ts
pica peek fal:fal-ai/flux/schnell      # the model's own parameters
pica repl hero.js                      # generate; run it again to pick it up
pica query "SELECT id, prompt, cost_usd FROM jobs"
```

Status: `peek`, `repl`, `job.*` and `query` work with fal. The model catalog, `plan`,
R2 and Pica Cloud are the next phases of
[the proposal](docs/proposals/2026-12-29-pica-standalone.md). Until the last one the
`pica` on team machines is still the one in Delta (`apps/pica/cli`).

## Packages

- [`packages/core`](packages/core) (`@celados/pica-core`): job identity, file
  references, schema validation and rendering, USD pricing, media probing, and the
  `Provider` and `Storage` contracts. Pure functions over Web APIs.
- [`packages/fal`](packages/fal) (`@celados/pica-fal`): the fal provider: queue,
  uploads, native schemas, request lookup, webhooks, billing, and price formulas for
  endpoints whose unit price alone cannot quote a request.
- [`packages/cli`](packages/cli): the `pica` command.

Pica Cloud (organizations, credits, the web pages) lives in Delta's `apps/pica`.

## Develop

```sh
bun install
bun run check   # format, lint, types, dead code, build, tests
bun run start peek fal:bytedance/seedream/v5.5/text-to-image
```
