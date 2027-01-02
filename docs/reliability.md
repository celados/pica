---
type: Reference
title: Reliability
description: >
  The loops that keep Pica honest, what each one is for, and every bug that got past
  them with the loop that now stops its kind. Read it before you close a bug.
---

# Reliability

Two facts decide most of it: the vendor is not what we think it is, and a person only
has our words to go by. `bun test` proves the code does what we believe; the loops below
ask whether that belief is true, and whether it holds everywhere.

## The loops

| Loop             | Asks                                                       | Where                                              | When                                                  |
| ---------------- | ---------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------- |
| Recorded schemas | Does the vendor take what we send?                         | `packages/higgsfield/src/rehearsal.ts`, both fakes | every test; live every 6 hours (`catalog-hf.yml`)     |
| Sweep            | Does it hold for every model, not five?                    | `bun run sweep`                                    | each pull request, daily                              |
| Fault matrix     | Every call × every bad answer: money, words, recovery      | `packages/cli/test/faults.test.ts`                 | every test                                            |
| Simulated worlds | Crashes, lost answers, races: never paid twice             | `packages/cli/test/run.oracle.test.ts`             | every test                                            |
| A stranger       | Does the released binary work today, against the real fal? | `packages/cli/test/released.ts`                    | daily (`daily.yml`)                                   |
| Mutants          | Would a test notice if this safeguard went?                | `bun run mutants`                                  | each pull request                                     |
| Cold exam        | Can one who knows nothing do real work with it?            | `bun run exam`                                     | by hand, after a change to help or hints; a few cents |
| Automutants      | Which lines does no test notice? A list to read            | `bun run automutants <file> <tests>`               | by hand, after a change to money, receipts or retries |

What a cell of the fault matrix holds to:

- **Money.** Nothing is paid twice, and what was not sent is not called paid.
- **Words.** The vendor's own words reach the person; a program's never do.
- **Recovery.** Once the vendor works, the same script does. Only the vendor's clear
  verdict on this very request is final.

## Closing a bug

1. Find the loop that should have stopped it, and make that loop red on the old code.
2. Fix the cause. Look for the same mistake elsewhere: the loop now shows it.
3. Add a line below, and a mutant if a safeguard was added.

One more example in a test is not a loop. A bug that no loop can see wants a new one, or
a sentence here on why that is not worth it.

## What got past

| Found               | What a person saw                                                                | Broken belief                                     | Stopped now by                |
| ------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------- |
| 2027-01 #56         | Higgsfield made nothing at all: a new required field                             | A fake that takes anything is a vendor            | Recorded schemas              |
| 2027-01             | "Already paid" when nothing was sent                                             | A failure before the gate reads like one after it | Fault matrix                  |
| 2027-01             | "No price, allow it" when the vendor had said what was wrong                     | Only the status matters                           | Fault matrix                  |
| 2027-01             | `null is not an object` as the reason                                            | An answer with 200 is JSON                        | Fault matrix                  |
| 2027-01             | A sign-in page or half a file, stored for good as the picture                    | 200 means the file                                | Fault matrix                  |
| 2027-01             | A paid image written down as $0, so the daily limit let more through             | No file found, nothing to pay                     | Sweep                         |
| 2027-01             | A timeout that mentioned "concurrent" was sent again                             | A word in a message is a verdict                  | `higgsfield.test.ts`, mutant  |
| 2027-01             | A pull through a link replaced an input, and the next run paid again             | A path is a file                                  | `escapes.test.ts`, mutant     |
| 2027-01             | A shared config that moved took its budget with it                               | What cannot be read is not there                  | `escapes.test.ts`, mutant     |
| 2027-01             | A plan left out a job that the run then paid for                                 | A stand-in for an array need not look like one    | `escapes.test.ts`, mutant     |
| 2027-01             | A broken copy in R2 was never mended                                             | What is there is whole                            | `files.test.ts`, mutant       |
| 2027-01             | `images[0].url` was undefined, so the second step failed once the first was paid | A plan that stops early has nothing to say        | `escapes.test.ts`, mutant     |
| 2027-01             | Paid files of 200 models not seen when fal sends only an address                 | Every address ends in an extension                | Sweep                         |
| 2027-01             | "State image_size" for a model that refuses it                                   | One advice fits all models                        | Sweep                         |
| 2027-01             | Four jobs side by side on credits for one; three stopped for a person            | A balance read before is still there              | `higgsfield.test.ts`, mutant  |
| 2027-01             | Two jobs pulled into one folder, one of them gone                                | What Pica wrote may be replaced                   | `escapes.test.ts`, mutant     |
| 2027-01             | A key beside the config not found from a folder below                            | A path is from where I stand                      | `escapes.test.ts`, mutant     |
| 2027-01             | A PNG the vendor calls a JPEG, saved as `.jpg` and refused as `painting.png`     | A vendor knows what it sends                      | `escapes.test.ts`, mutant     |
| 2027-01             | The installer gave up when a download broke halfway                              | `curl --retry` tries again                        | A stranger, `escapes.test.ts` |
| 2026-12 #49 #50 #52 | A one-sided range as `~14142`; a price but `quotable = 0`; $0 by default         | Five models stand for 1,700                       | Sweep                         |

## Not covered, on purpose

- What only a paid job can show: that a receipt, a status and a bill still look as
  recorded. By hand before a release that touches a provider; a daily one needs a budget
  from the owner.
- How the viewer feels under a hand. Its logic has tests; its gestures do not.
