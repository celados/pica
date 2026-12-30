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
pica query --sql "SELECT spec('fal:fal-ai/flux/schnell')"   # a model's own parameters
pica run --code - < hero.js               # generate; run it again to pick it up
pica query --sql "SELECT id, prompt, cost_usd FROM jobs"
```

Another vendor is one TypeScript file you write: `pica @doc.peek extension.d.ts` has
the types and an example, and `pica config.check` tests it offline.

Status: fal and Higgsfield, extensions, the model catalog, `plan`, `run`, the review
page, `job.*`, `query` and R2 work. Pica Cloud is the next phase of
[the proposal](docs/proposals/2026-12-29-pica-standalone.md).

## Install

`hq tool.update "{ tools: ['pica'] }"`, or [`install.sh`](install.sh): the latest
release as one Bun bundle in `~/.local/bin`. The team's accounts are in
`~/workspace/config/pica/pica.config.ts`, linked from `~/.pica/pica.config.ts`.

Raising `version` in [`packages/cli/package.json`](packages/cli/package.json) on `main`
releases it ([`release.yml`](.github/workflows/release.yml)); wait for it with
[`tooling/ci`](tooling/ci/README.md). The CLI of the cloud
service in Delta is installed as `pica-cloud`.

## Packages

- [`packages/core`](packages/core) (`@celados/pica-core`): job identity, file
  references, schema validation and rendering, USD pricing, media probing, and the
  `Provider` and `Storage` contracts. Pure functions over Web APIs.
- [`packages/fal`](packages/fal) (`@celados/pica-fal`): the fal provider: queue,
  uploads, native schemas, request lookup, webhooks, billing, and price formulas for
  endpoints whose unit price alone cannot quote a request.
- [`packages/higgsfield`](packages/higgsfield) (`@celados/pica-higgsfield`): the
  Higgsfield provider, through an account signed in to `mcpx`.
- [`packages/catalog`](packages/catalog): collects the model catalog in CI and
  publishes it.
- [`packages/cli`](packages/cli): the `pica` command.

Pica Cloud (organizations, credits, the web pages) lives in Delta's `apps/pica`.

## Develop

```sh
bun install
bun run check   # format, lint, types, dead code, build, tests
bun run start query --sql "SELECT spec('fal:bytedance/seedream/v5.5/text-to-image')"
```
