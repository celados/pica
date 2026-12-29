---
type: Guide
title: pica guide
description: Generate with a script that can be run again, find past work with SQL.
---

# guide.md

## A script

```js
// clip.js — run it with: pica repl clip.js
const still = await generate('fal:fal-ai/flux/schnell', {
	prompt: 'a paper boat on a pond',
})
const clip = await generate('fal:fal-ai/ltx-video/image-to-video', {
	prompt: 'the boat drifts away',
	image_url: still.result.images[0],
})
await clip.result.video.pull('./public/boat.mp4')
```

- Parameters and results are the model's own: `pica peek <model>…` first.
- The last expression is printed. A job prints its result with each file's `path`.
- A file goes in as `job.result.<field>`, `file('./photo.png')`,
  `file('https://…')` or `file('sha256:…')`.
- Independent generations: `await Promise.all([...])`.

## Plan before paying

Run `pica plan clip.js` (or `pica plan --code -`) before running a new, edited or
multi-step script—especially with video models or batches. It checks parameters,
shows every `generate()` in order (`hit`, `running`, `known` or `estimated`) with
its quote and bound, and checks the total against `perRunUsd` and what is left of
`perDayUsd`. It never submits, uploads, writes to the ledger or writes `pull` files.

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
| `ACCOUNT_REFUSED`, `KEY_MISSING`   | no    | A person fixes the key or the balance.                  |
| `PRICE_UNKNOWN`, `BUDGET_EXCEEDED` | no    | Ask the user before changing `pica.config.ts`.          |

`pica job.retry <attempt>` is the only way to pay for the same request twice. Use it
when the user agrees.

## Files

Results are stored on this machine at once, and `path` opens them. `pull` copies the
ones you want into the project: `job.pull()` for all of a job with its `result.json`,
`file.pull(path)` for one under your name. It never replaces a file Pica did not make.

`pica query` finds past work; `pica job.pull <job>` exports it without a script.
