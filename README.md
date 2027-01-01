---
type: Reference
title: pica
description: >
  Generate images, video, audio and 3D from a script an agent writes: your own provider
  key, local files, and a local ledger that never pays twice for the same request.
---

# pica

A command line tool that lets an agent make images, video, audio and 3D models, and
pays for each request once.

The agent finds a model with SQL and writes a short script. Running the script again
reuses what is done, picks up what is still being made, and sends only what is new.

![The review page of a finished run: three candidate stills, an edited one and a video, joined by lines, four of them marked Reused, no charge](docs/assets/canvas.webp)

## Install

Pica runs on [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`).

```sh
curl -fsSL https://raw.githubusercontent.com/celados/pica/main/install.sh | sh
export FAL_KEY=…    # https://fal.ai/dashboard/keys
```

That puts one file, `pica`, in `~/.local/bin`; the same command upgrades it. There is no
account with us: requests go from your machine to the provider, with your key and at the
provider's price. The one thing Pica downloads from us is the public model catalog.

Then tell your agent to run `pica --help`. It is written for agents, and enough to start.

## Use

```js
// hero.js
const still = await generate('fal:bytedance/seedream/v5.5/text-to-image', {
	prompt: 'A small bookshop on a rainy night, seen from across the street',
	image_size: 'landscape_16_9',
})
await still.pull('./public/hero')
still
```

```sh
pica plan --code - < hero.js      # free: what it would reuse, send and cost
pica run --code - < hero.js       # the only command that pays; run it again to pick it up
pica query --sql "SELECT id, prompt, cost_usd FROM jobs"
```

- **Find a model**: `pica query --sql "SELECT id, default_usd FROM models WHERE task =
  'image-to-video' ORDER BY default_usd LIMIT 5"`. `SELECT spec('<id>')` prints its own
  parameters and result as TypeScript; nothing is renamed between vendors.
- **Limits**: $5 a run and $20 a day until `pica.config.ts` says otherwise, checked before
  anything is sent. A request without a price is not sent.
- **Look and choose**: `plan` and `run` print a link to a page on your machine. With
  `--review` the command waits for your picks and notes and hands them to the agent.
- **An answer that got lost** is never sent again on its own. Pica asks the vendor for it,
  and stops for a person when the vendor cannot say.

"Once" means once per machine: the ledger is a local file.

## Vendors

- **fal**: a key, as above.
- **Higgsfield**: an account signed in to [`mcpx`](https://github.com/celados/mcpx);
  `pica config.init` finds it.
- **Any other**: one TypeScript file you write, over HTTP or an MCP server. `pica @doc.peek
  extension.md` has an example, and `pica config.check "{ offline: true }"` tests it.
  For a changing HTTP catalog, [the WaveSpeed example](examples/wavespeed) shows how
  to list models with your own key, quote a request and deliver the result. You can
  also publish the model list as JSON on disk or on your own server.

`pica config.init` writes a `pica.config.ts` for accounts, limits and folders, and for a
second copy of your files in your own R2 bucket. `pica @doc.list` lists all the guides.

## Packages

- [`packages/cli`](packages/cli): the `pica` command.
- [`packages/core`](packages/core): job identity, file references, schema validation, USD
  pricing, media probing, and the `Provider` and `Storage` contracts. Pure functions over
  Web APIs.
- [`packages/fal`](packages/fal), [`packages/higgsfield`](packages/higgsfield): the two
  built-in providers, each with separate runtime and catalog entry points. [`packages/mcpx`](packages/mcpx): paid calls through `mcpx`.
- [`packages/live`](packages/live): the review page.
- [`packages/catalog`](packages/catalog): runs the built-in collectors in CI and publishes the public snapshot.
- [`packages/testkit`](packages/testkit): simulated vendors, and the contract every
  provider passes.

The reasons behind the design are in [`docs/proposals`](docs/proposals), in Chinese.

## Develop

```sh
bun install
bun run check     # format, lint, types, dead code, build, tests; nothing is paid
bun run mutants   # breaks the safeguards one at a time: every break must be noticed
bun run start query --sql "SELECT spec('fal:bytedance/seedream/v5.5/text-to-image')"
```

Raising `version` in [`packages/cli/package.json`](packages/cli/package.json) on `main`
releases it ([`release.yml`](.github/workflows/release.yml)).

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
