---
type: Guide
title: pica guide
description: Generate with a script that can be run again, find past work with SQL.
---

# guide.md

## Setup

Run `pica config.init` to write a `pica.config.ts` from what this machine already
has (`FAL_KEY` and `mcpx` Higgsfield accounts), then `pica config.check` to verify
every account and storage with free reads. Accounts a whole team or machine shares
go into `~/.pica/pica.config.ts`; a project's own file then holds only what differs.
Without either, `FAL_KEY` in the environment is enough to start.

Both files are plain TypeScript to read and edit; `pica @doc.peek config.d.ts` has all
options, including R2. `pica query --sql "SELECT * FROM config"` shows what applies in the
current folder and which file says so.

## Find a model and its parameters

The `fal` and `hf` model catalog (`models`, `model_fields`, `examples`,
`models_fts`) downloads once on first use into `$XDG_CACHE_HOME/pica` and
refreshes in the background when over an hour old. Use `spec(id)` inside
`pica query` to find models **and** read their TypeScript `Params`/`Response`
declarations in one command:

```sh
# Find quotable image-to-video models and print their declarations in one step
pica query --sql "SELECT id, spec(id) AS decl FROM models WHERE task = 'image-to-video' AND quotable = 1 ORDER BY popularity_rank LIMIT 3"

# The cheapest models for a task across fal and hf, by what one default call costs
pica query --sql "SELECT id, name, default_usd FROM models WHERE task = 'image-to-video' AND default_usd IS NOT NULL ORDER BY default_usd LIMIT 20"

# Full-text search across both vendors (names, descriptions, tags, examples)
pica query --sql "SELECT m.id, m.name, m.task, m.default_usd FROM models_fts f JOIN models m ON m.id = f.id WHERE models_fts MATCH 'upscale' ORDER BY f.rank LIMIT 10"

# Check which fields a model accepts (e.g. a mask)
pica query --sql "SELECT m.id, f.path, f.enum_values FROM models m JOIN model_fields f ON f.model = m.id WHERE m.makes LIKE '%image%' AND f.dir = 'params' AND (f.path LIKE '%mask%' OR f.enum_values LIKE '%mask%') LIMIT 10"
```

- `task = 'image-to-image'` also holds filters and upscalers. Models that edit by
  instruction take text too: `takes LIKE '%image%' AND takes LIKE '%text%' AND makes LIKE '%image%'`.
- `retires_at` is set when the vendor has announced the end of a model; `replacement`
  names the next one.
- When you already know the model id: `SELECT spec('fal:fal-ai/flux/schnell')`. One
  query prints at most 10 models' declarations.
- `snapshot_at` dates the public snapshot when loaded. Extensions can refresh
  independently. An unavailable source is listed in the query notice.
  A listing price alone never authorizes a paid request.
- `takes` / `makes` list media in and out for finding only.
- Compare prices by `default_usd`: one call with default parameters, `hf` credits
  counted at `usdPerCredit` of `pica.config.ts`. `unit_price` is per `unit` and says
  little by itself. No `default_usd` but `quotable = 1`: the parameters decide it,
  and `pica plan` prices a real request. `quotable = 0`: nobody can say, and Pica
  does not send it unless `budget.allowUnpriced` names it.
- All tables and copyable examples: `pica query --help`. One table: `SELECT sql FROM
  sqlite_schema WHERE name = 'models'`.

## A script

```js
// clip.js — run it with: pica run --code - < clip.js
const still = await generate('fal:fal-ai/flux/schnell', {
	prompt: 'a paper boat on a pond',
})
const clip = await generate('fal:fal-ai/ltx-video/image-to-video', {
	prompt: 'the boat drifts away',
	image_url: still.result.images[0],
})
await clip.result.video.pull('./public/boat.mp4')
```

- Parameters and results are the model's own: read `SELECT spec('<id>')` first.
- The last expression is printed. A job prints its result with each file's `path`.
- A file goes in as `job.result.<field>`, `file('./photo.png')`,
  `file('https://…')` or `file('sha256:…')`.
- Independent generations: `await Promise.all([...])`.

## Providers

- `fal:<endpoint>` needs a key; `hf:<model>` (Higgsfield) needs an account signed in
  to `mcpx`. Both, and several accounts of one, are declared in `pica.config.ts`.
- With several accounts the next one gets a request only when the one before certainly
  refused it. The result belongs to all of them.
- `pica query --sql "SELECT * FROM accounts"` reads what is left on each account now, in
  dollars (`fal`) or credits (`hf`), and why one is not ready. `accounts.id` joins
  `spend.provider`.
- A Higgsfield request whose answer is lost cannot be found again by Pica: it stops
  with `CHECK_BY_HAND` instead of paying twice.
- Add another vendor in `pica.config.ts` with `pica @doc.peek extension.md`.

## Plan before paying

Run `pica plan --code - < clip.js` before running a new, edited or
multi-step script—especially with video models or batches. It checks parameters,
shows every `generate()` in order (`hit`, `running`, `known` or `estimated`) with
its quote, bound and where each step's files come from, and checks the total
against `perRunUsd` and what is left of `perDayUsd`. It never submits, uploads,
writes to the ledger or writes `pull` files.

- After the first job that is not done yet, later steps are `estimated` and receive
  file placeholders only (counts from params or defaults).
- If the script reads text, numbers or an unknown array length that does not exist
  yet, `plan` exits 0 with what it planned so far and names the field that stopped it.

## Running it again

A request is recorded before it is sent, by model, parameters, file contents and
`take`. Asking for the same one again returns what is there.

- `PENDING`: the time of one command is over (85 s; `PICA_WAIT_SECONDS`), the job
  goes on at the provider. Run the command in the hint, as it is.
- Any change in a prompt, a space included, is another job and is paid for. Keep the
  script in a file and run that file; do not write it out again.
- Another picture from the same prompt: `generate(model, params, { take: 1 })`.

## When it stops

| Code                               | Paid? | What to do                                              |
| ---------------------------------- | ----- | ------------------------------------------------------- |
| `INVALID_PARAMS`                   | no    | Fix the parameter it names.                             |
| `JOB_FAILED`                       | maybe | Change the input or the model; the script may catch it. |
| `PENDING`                          | once  | Run the same again.                                     |
| `UNKNOWN_SUBMIT`                   | maybe | Run the same again: it looks for the request.           |
| `CHECK_BY_HAND`                    | maybe | Look at the account's history on the provider's site.   |
| `ACCOUNT_REFUSED`, `KEY_MISSING`   | no    | A person fixes the key, the balance or an old Pica.     |
| `PRICE_UNKNOWN`, `BUDGET_EXCEEDED` | no    | Ask the user before changing `pica.config.ts`.          |

`pica job.retry --attempt <attempt>` is the only way to pay for the same request twice. Use it
when the user agrees.

## Files

Results are stored on this machine at once, and `path` opens them. With `storage: r2(...)`
in `pica.config.ts`, results are also copied to R2 after they are safe locally (never
failing a job if R2 is down, caught up on later runs), restored from R2 if missing
locally, and signed so vendors read them without an upload.

`pull` copies the ones you want into the project: `job.pull()` for all of a job with
its `result.json`, `file.pull(path)` for one under your name. It never replaces a file
Pica did not make, and one run puts no two things at one path: give each job its own folder.

`pica query` finds past work; `pica job.pull --jobs <job>` exports it without a script.

## Watch and review a script

`plan` prints a local link with the prices. `run` prints its link on
stderr before the first step and again in the result. Share it only with the
person at this machine. Each link stays on that script, even after a rerun.
Use `pica live` (with the same `--board`, if named) to open the latest one again.
The local viewer stops after 30 idle minutes. Set `PICA_LIVE=0` to disable it.

To ask a person before paying, first run `pica plan --code - < clip.js` and
share the link. Then run `pica plan --review --code - < clip.js`. Matching
content keeps their marks. To ask them to choose among finished results,
use `pica run --review --code - < clip.js` (this pays before waiting).
They can pick, drop, leave a note, or approve without marks. The page itself
never runs code. Without `--review` neither command waits.

- If a background command can wake you up, give it time with
  `PICA_WAIT_SECONDS=1800` and wait for its result.
- Otherwise, on `REVIEW_PENDING` or `REVIEW_UNAVAILABLE` follow the printed
  `pica live --review rev_…` command. Repeat that command as needed. It never
  executes the script, and returns the same answer after collection.
- If the person answers in chat, you can continue. Check unsent notes with
  `pica query --sql "SELECT * FROM reviews WHERE taken_at IS NULL"`.
  Until collection they can still withdraw a handover.

After making the requested edits you can run directly. Plan again before
adding paid steps, including steps beyond the point where a plan stopped.
A second `plan --review` after collection asks the person again.
