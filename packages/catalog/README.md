---
type: Runbook
title: Pica model catalog builder and publisher
description: >
  How the public model catalog package is built, published to R2 (`celados-static`),
  refreshed by CI, and recovered when alerts fire (`pica.catalog_stale`).
---

# `@celados/pica-catalog`

Private CI-only package that builds Pica's public model catalog (`fal` + `hf`)
and publishes it to Cloudflare R2 under
`https://static.celados.com/pica/catalog/v1/`. Nothing in this package is
imported by or bundled into `@celados/pica-cli`.

## Package layout

- `pica/catalog/v1/<sha256>.json.zst` — immutable zstd-compressed JSON snapshot
  (`Cache-Control: public, max-age=31536000, immutable`). Contains every active
  model's metadata, fields, examples, and native `inputSchema` / `outputSchema`.
- `pica/catalog/v1/latest.json` — mutable pointer written **last** with a
  conditional PUT (`If-Match` on the ETag read at start, or `If-None-Match: *`
  on initial seed), `Cache-Control: no-cache`:
  `{ format: 1, sha256, size, generatedAt, url, models: { fal, hf } }`.

Every store read, write, list and delete enforces the `pica/catalog/` key prefix
in one place (`src/store.ts#assertCatalogKey`), because the R2 key can write the
bucket. After publishing, old `.json.zst` files beyond the newest 30 are pruned
(never deleting the package named in `latest.json`).

## Incremental rules and pricing cadence

- **Schemas**: fetched only for new models or models whose list `updated_at`
  moved (`fal`), or whose inline schema in `models_explore(list)` changed (`hf`).
  A failed read never erases a known schema or price.
- **Drops**: a model is marked gone only after the vendor's active list reached
  its final page. A cut-short or rate-limited list drops nothing and exits
  non-zero without publishing.
- **fal prices**: they can change without `updated_at`, so they need a rhythm of
  their own. `GET /v1/models/pricing` takes 50 endpoints a request but only about
  ten requests a minute per key (measured 2026-12-30), and live quotes share that
  limit. Each hourly run therefore reads the prices of new and changed models and
  of a 24th of the others: every price is read once a day. An older price is
  harmless, a paid request is always quoted live.
- **No change, no publish**: `generatedAt` and `popularityRank` alone do not count.
  Ranks move every hour, and every publish is a full download for every CLI.

## Publishing by hand

### Dry-run (no R2 credentials required)

```sh
# fal (without FAL_KEY, keeps prices from the starting package)
bun run packages/catalog/src/main.ts --dry-run --only fal

# Higgsfield (requires a logged-in mcpx account)
HF_ACCOUNT=<account> bun run packages/catalog/src/main.ts --dry-run --only hf
```

Add `--out <dir>` to write `<sha256>.json.zst` and `latest.json` locally, and
`--seed <dir>` to start from a local seed directory instead of R2.

### Publish to R2

It reads `R2_ENDPOINT`, `R2_BUCKET` (`celados-static`), `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, plus `FAL_KEY` (for `fal`) or `HF_ACCOUNT` (for `hf`).
Never type a key on the command line: keep a mapping file of vault references
(`cloudflare / celados / static-r2`) and put `latch run <file> --` in front:

```sh
# Refresh fal on R2 (preserves hf rows)
bun run packages/catalog/src/main.ts --only fal

# Refresh hf on R2 (preserves fal rows; runnable unattended on a host with mcpx)
HF_ACCOUNT=<account> bun run packages/catalog/src/main.ts --only hf

# Publish a prebuilt seed directory (first upload)
bun run packages/catalog/src/main.ts --publish-dir <dir>
```

Pass `--force` only if a >20% vendor model/price drop is genuinely expected.

## pica.catalog_stale

Triggered by `.github/workflows/catalog.yml` when the hourly fal catalog refresh
fails 3 consecutive times (and re-emitted every 24 runs while the outage lasts;
resolved automatically on the first succeeding run).

### Triage

1. Inspect the failed run linked in the alert (`gh run view <run_id> --log-failed`).
2. Identify the failure stage:
   - **fal 429 / 5xx during list or OpenAPI**: usually transient upstream rate
     limiting or outage. Trigger a manual dry-run (`gh workflow run catalog.yml -f dry_run=true`)
     or wait for the next hourly run; if fal lowered unauthenticated/keyed limits,
     increase `paceMs` in `packages/catalog/src/fal.ts`.
   - **Overwrite safety refusal (`Model count dropped sharply` / `Priced count dropped`)**:
     check whether fal deprecated a large batch of endpoints or `/v1/models/pricing`
     changed auth/format. If `FAL_KEY` expired (401/403), rotate the repository
     secret `FAL_KEY`. If the drop is genuine, publish once by hand with `--force`.
   - **Pre-upload scrub refusal (`Refusing to publish catalog package with account/private data`)**:
     an upstream payload introduced a forbidden key or pattern; inspect the
     offending path in the log and fix the extractor before publishing.
   - **R2 401/403 or conditional PUT conflict**: check `R2_*` repository secrets
     (`celados-static` Object Read & Write) or re-run if another publisher raced.
3. Verify recovery by checking `https://static.celados.com/pica/catalog/v1/latest.json`
   (`generatedAt` recent) and confirming the workflow posts `resolved: true`.
