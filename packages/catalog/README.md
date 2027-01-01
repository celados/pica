---
type: Runbook
title: Pica model catalog builder and publisher
description: >
  How the public model catalog package is built, published to R2 (`celados-static`),
  refreshed by CI (`catalog.yml` for fal, `catalog-hf.yml` for Higgsfield), and
  recovered when alerts fire (`pica.catalog_stale`).
---

# `@celados/pica-catalog`

Private CI-only package that builds Pica's public model catalog (`fal` + `hf`)
and publishes it to Cloudflare R2 under
`https://static.celados.com/pica/catalog/v1/`. Nothing in this package is
imported by or bundled into `@celados/pica-cli`.

The [collector registry](src/collectors.ts) supplies credentials, transports and
progress reporting. Each provider exports its own free, incremental collector
through a separate `./catalog` entry point (see [fal](../fal/src/catalog.ts)
and [Higgsfield](../higgsfield/src/catalog.ts)). This host checks completeness
and publishes the shared snapshot. A private provider can keep its catalog
local or publish its own data without registering here.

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
  harmless: a paid request asks for the live one, and falls back to this only when
  fal turns the read away.
- **Higgsfield default credits**: Higgsfield can also change a model's credit
  price without changing its schema in `models_explore(list)`. Re-estimating
  every model on every run would add unnecessary traffic on the single CI
  account, so each 6-hour run estimates new and schema-changed models plus one
  quarter of the unchanged ones (chosen by UTC 6-hour slot: `00`, `06`, `12`,
  `18`). Every model's `defaultCredits` is re-read once a day, a failed estimate
  keeps the previous figure, and paid submissions still quote live via
  `estimate_*_cost`. Pass `--reestimate-all` to re-estimate every model in one
  run.
- **No change, no publish**: `generatedAt` and `popularityRank` alone do not count.
  Ranks move every hour, and every publish is a full download for every CLI.

## Higgsfield CI auth (private R2 token + MCP over HTTP)

CI runs `.github/workflows/catalog-hf.yml` every 6 hours on `celados-linux-light`
with no `mcpx`. It talks directly to `https://mcp.higgsfield.ai/mcp` over
Streamable HTTP via `@modelcontextprotocol/client`, restricting itself strictly
to free read-only tools (`models_explore`, `estimate_*_cost`).

- **Token storage**: one AES-256-GCM encrypted object (`higgsfield/oauth-token.enc`,
  `Cache-Control: no-store`) in a **dedicated private R2 bucket** — never
  `celados-static` (`R2TokenStore` rejects `celados-static`). The R2 token key
  has read/write access only to that private bucket. The 32-byte encryption key
  lives in the repository secret `HF_TOKEN_KEY` (base64 or 64-char hex, e.g.
  `openssl rand -base64 32`).
- **Why R2 and not KV**: Clerk rotates refresh tokens on every refresh and
  revokes the whole grant if a replaced refresh token is used again. R2 gives
  strong consistency and `If-Match` conditional PUTs.
- **Strict order**:
  1. Read encrypted token object (with ETag) from the private R2 bucket.
  2. If the access token has at least 30 minutes remaining, use it and refresh
     nothing.
  3. Otherwise refresh **once** against Clerk's token endpoint and write the
     re-encrypted object back immediately with `If-Match`.
  4. Only after that write succeeds, connect to MCP and collect. A lost race
     (`412`/`409`) stops the run, as does a write that failed three times — it never
     refreshes again with the old token.

### One-time sign-in (and recovery after a dead login)

Never copy a login from `mcpx`. The command registers a client of its own and
waits on loopback for the browser, so run it on the machine whose browser is
signed in to the account made for CI (Higgsfield grants self-registered clients
no device code, 2026-12-30). The key of the
private bucket (`celados-pica-catalog-auth`) and the encryption key come from the
vault item `pica / production / catalog-hf-login`; the repository secrets of the
same names hold copies for CI:

```sh
latch --profile agent run packages/catalog/hf-login.env.tpl -- bun run packages/catalog/src/main.ts --hf-login
```

Open the printed URL and approve; the command encrypts and stores the object.

### Before turning on `catalog-hf.yml`

1. **Two refreshes in a row against the real server, each read back from R2**:
   ```sh
   latch --profile agent run packages/catalog/hf-login.env.tpl -- bun run packages/catalog/src/main.ts --hf-refresh
   latch --profile agent run packages/catalog/hf-login.env.tpl -- bun run packages/catalog/src/main.ts --hf-refresh
   ```
   Both runs must print `Refreshed and verified Higgsfield token: etag=...` with
   distinct ETags.
2. **Compare what the new account sees with the published `hf` rows** (model
   count, schemas, and every model's `defaultCredits`), without publishing:
   ```sh
   latch --profile agent run packages/catalog/hf-login.env.tpl -- \
     bun run packages/catalog/src/main.ts --only hf --dry-run --reestimate-all --out /tmp/hf-compare
   ```
   Inspect `added`, `changed`, `gone`, and `models={"fal":...,"hf":...}`. If a
   free account sees fewer models, missing schemas, or missing credits, do not
   publish or enable `catalog-hf.yml`.

## Publishing by hand

### Dry-run (no R2 credentials required)

```sh
# fal (without FAL_KEY, keeps prices from the starting package)
bun run packages/catalog/src/main.ts --dry-run --only fal

# Higgsfield via local mcpx (requires a logged-in mcpx account)
HF_ACCOUNT=<account> bun run packages/catalog/src/main.ts --dry-run --only hf

# Higgsfield via CI's private R2 token (unset HF_ACCOUNT)
latch --profile agent run packages/catalog/hf-login.env.tpl -- bun run packages/catalog/src/main.ts --dry-run --only hf
```

Add `--out <dir>` to write `<sha256>.json.zst` and `latest.json` locally, and
`--seed <dir>` to start from a local seed directory instead of R2.

### Publish to R2

It reads `R2_ENDPOINT`, `R2_BUCKET` (`celados-static`), `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, plus `FAL_KEY` (for `fal`) or `HF_TOKEN_*` / `HF_ACCOUNT`
(for `hf`). Never type a key on the command line: keep a mapping file of vault
references (`cloudflare / celados / static-r2`) and put `latch run <file> --` in
front:

```sh
# Refresh fal on R2 (preserves hf rows)
bun run packages/catalog/src/main.ts --only fal

# Refresh hf on R2 using CI's private R2 token (preserves fal rows)
bun run packages/catalog/src/main.ts --only hf

# Refresh hf on R2 using local mcpx (preserves fal rows)
HF_ACCOUNT=<account> bun run packages/catalog/src/main.ts --only hf

# Publish a prebuilt seed directory (first upload)
bun run packages/catalog/src/main.ts --publish-dir <dir>
```

Pass `--force` only if a >20% vendor model/price drop is genuinely expected.

## pica.catalog_stale

Each vendor has its own workflow and its own crier alert series so one vendor's
failure neither hides nor resolves the other's:

| Workflow                                  | Schedule                  | Alert `key`       | Fires after            | Reminder cadence      |
| ----------------------------------------- | ------------------------- | ----------------- | ---------------------- | --------------------- |
| `.github/workflows/catalog.yml` (`fal`)   | Hourly (`17 * * * *`)     | `pica-catalog`    | 3 failed runs in a row | Every 24 runs (daily) |
| `.github/workflows/catalog-hf.yml` (`hf`) | Every 6h (`23 */6 * * *`) | `pica-catalog-hf` | 3 failed runs in a row | Every 4 runs (daily)  |

Both resolve automatically on the first succeeding run of their own workflow.

### Triage

1. Inspect the failed run linked in the alert (`gh run view <run_id> --log-failed`).
2. Identify the failure stage:
   - **Higgsfield dead login (`Higgsfield OAuth refresh failed` / `HTTP_UNAUTHORIZED` / `No Higgsfield token found`)**:
     old `hf` rows stay published untouched. Sign in again with the command in
     the alert's `next` field, then dispatch
     `gh workflow run catalog-hf.yml`.
   - **Higgsfield token ETag conflict (`lost If-Match race`)**:
     two writers touched the token object simultaneously. Wait a moment and
     re-run `gh workflow run catalog-hf.yml`; if the refresh token was already
     revoked, sign in again with `--hf-login`.
   - **fal 429 / 5xx during list or OpenAPI**: usually transient upstream rate
     limiting or outage. Trigger a manual dry-run (`gh workflow run catalog.yml -f dry_run=true`)
     or wait for the next hourly run; if fal lowered unauthenticated/keyed limits,
     increase `paceMs` in `packages/fal/src/catalog.ts`.
   - **Overwrite safety refusal (`Model count dropped sharply` / `Priced count dropped`)**:
     check whether the vendor deprecated a large batch of models or changed
     auth/format. If `FAL_KEY` expired (401/403), rotate `FAL_KEY`. If the drop
     is genuine, publish once by hand with `--force`.
   - **Pre-upload scrub refusal (`Refusing to publish catalog package with account/private data`)**:
     an upstream payload introduced a forbidden key or pattern; inspect the
     offending path in the log and fix the extractor before publishing.
   - **R2 401/403 or conditional PUT conflict**: check `R2_*` or `HF_TOKEN_R2_*`
     repository secrets, or re-run if another publisher raced.
3. Verify recovery by checking `https://static.celados.com/pica/catalog/v1/latest.json`
   (`generatedAt` recent) and confirming the workflow posts `resolved: true`.
