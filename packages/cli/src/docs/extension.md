---
type: Guide
title: Your own provider
description: Add a vendor Pica does not have, in one TypeScript file. A whole example, and how to check it for free.
---

# extension.md

Pica keeps the money safe (one paid request, recovery, budgets, downloads); the file
only says how this vendor's API works. Read `pica @doc.peek extension.d.ts` as written. Use `--expand` only with a named type.

1. Write it from the vendor's API document. Copy real answers from there into `samples`.
2. Add it to `providers` in `pica.config.ts`.
3. `pica config.check "{ offline: true }"` runs your functions against your samples: no key,
   no network. Without `offline` it also reads each account's balance, free.
4. `pica plan` quotes a request. The first `pica run` should be the cheapest one the
   vendor has: samples cannot prove the document is right.

```ts
import { defineProvider, file, output, v } from '@celados/pica/extension'

export const acme = defineProvider({
	prefix: 'acme',
	name: 'Acme Studio',
	settings: { apiKey: 'secret' },
	baseUrl: 'https://api.acme.example/v1',
	headers: ({ apiKey }) => ({ authorization: `Bearer ${apiKey}` }),
	models: [
		{
			id: 'draw',
			name: 'Acme Draw',
			description: 'Generates an image from a prompt and optional reference.',
			task: 'text-to-image',
			input: v.object({
				prompt: v.pipe(v.string(), v.description('Prompt text.')),
				quality: v.optional(v.picklist(['standard', 'hd'])),
				image_url: v.optional(file('Optional reference image.')),
			}),
			output: v.object({
				image_url: file(),
			}),
			example: { prompt: 'a ceramic lantern' },
			price: ({ input }) => ({
				credits: input.quality === 'hd' ? 20 : 10,
				bound: 'exact',
			}),
		},
	],
	upload: async (file, { http }) => {
		const res = (await http.postForm('/files', { file })) as {
			data: { file_token: string }
		}
		return res.data.file_token
	},
	submit: ({ model, input }) => ({
		path: `/generations/${model}`,
		json: input,
	}),
	label: 'external_task_id',
	answer: ({ status, body }) => {
		const b = body as {
			code?: number
			message?: string
			data?: { task_id?: string }
		}
		if (status === 200 && b.code === 0 && b.data?.task_id) {
			return { kind: 'accepted', id: b.data.task_id }
		}
		if (b.code === 4001) {
			return { kind: 'rejected', message: b.message ?? 'invalid input' }
		}
		if (b.code === 4002) {
			return { kind: 'busy', message: b.message ?? 'busy' }
		}
		if (b.code === 4003) {
			return { kind: 'account', message: b.message ?? 'account refused' }
		}
		return undefined
	},
	poll: async ({ id }, { http }) => {
		const res = (await http.get(`/tasks/${id}`)) as {
			data: {
				status: string
				message?: string
				credits_consumed?: number
				output?: { image_url: string }
			}
		}
		const { data } = res
		if (data.status === 'queued' || data.status === 'running') {
			return { kind: 'waiting' }
		}
		if (data.status === 'failed' || data.status === 'expired') {
			return { kind: 'failed', message: data.message ?? data.status }
		}
		if (data.status === 'success' && data.output?.image_url) {
			return {
				kind: 'done',
				data: { image_url: output(data.output.image_url) },
				credits: data.credits_consumed,
			}
		}
		return undefined
	},
	find: async ({ sentAt }, { http }) => {
		const res = (await http.get('/tasks/history', {
			query: { since: sentAt.toISOString() },
		})) as { data: { items: { task_id: string; external_task_id?: string }[] } }
		return res.data.items.map((item) => ({
			id: item.task_id,
			label: item.external_task_id,
		}))
	},
	balance: async ({ http }) => {
		const res = (await http.get('/account/balance')) as {
			data: { credits: number; plan?: string }
		}
		return { credits: res.data.credits, plan: res.data.plan }
	},
	samples: {
		upload: { code: 0, data: { file_token: 'tok_sample_1' } },
		answer: {
			accepted: { status: 200, body: { code: 0, data: { task_id: 't_1' } } },
			rejected: { status: 200, body: { code: 4001, message: 'bad prompt' } },
			busy: { status: 200, body: { code: 4002, message: 'rate limited' } },
			account: { status: 200, body: { code: 4003, message: 'no credits' } },
		},
		poll: {
			waiting: { code: 0, data: { status: 'running' } },
			failed: { code: 0, data: { status: 'failed', message: 'blocked' } },
			expired: {
				code: 0,
				data: { status: 'expired', message: 'file expired' },
			},
			done: {
				code: 0,
				data: {
					status: 'success',
					credits_consumed: 10,
					output: {
						image_url:
							'https://cdn.acme.example/t_1.png?Signature=abc&Expires=9999',
					},
				},
			},
		},
		find: {
			body: {
				code: 0,
				data: {
					items: [{ task_id: 't_1', external_task_id: 'sample-attempt-1' }],
				},
			},
			label: 'sample-attempt-1',
			id: 't_1',
		},
		balance: { code: 0, data: { credits: 250, plan: 'pro' } },
	},
})
```

```ts
// pica.config.ts
import { definePica } from '@celados/pica/config'

import { acme } from './acme.ts'

export default definePica({
	providers: [acme({ apiKey: 'env:ACME_KEY', usdPerCredit: 0.01 })],
})
```

- `input` and `output` accept Valibot schemas (`v`, `file()`, `v.pipe(v.string(), v.url())` for non-delivery links) or plain JSON Schema objects (for OpenAPI). Schemas only describe: no `transform` or async, and `v.optional(x, def)` never fills values into requests.
- An answer you do not recognise: return `undefined`. Pica never pays again on a guess.
- 403 and 429 also come from proxies: go by the vendor's own code in the body.
- `poll` is asked again when a download address has expired: return the fresh ones.

## MCP providers

If the vendor is registered in `mcpx`, use `mcp` instead of `baseUrl` / `settings` / `headers` (the two channels are mutually exclusive). Logins stay in `mcpx`; every call names the account explicitly.

```ts
export const studio = defineProvider({
	prefix: 'studio',
	name: 'Studio MCP',
	mcp: {
		server: 'studio', // registered mcpx server name
		url: 'https://api.studio.example/mcp', // shown in hints only
		probe: { tool: 'list_tasks', input: { page_size: 1 } }, // free read before paying
		free: ['create_upload', 'get_task', 'export_model'], // paid tools are forbidden here
	},
	models: [
		{
			id: 'text-to-3d',
			tool: 'create_model', // paid tool, called once by Pica
			// ...name, description, task, input, output, example, price
		},
	],
	upload: async (file, { mcp, put }) => {
		const grant = (await mcp('create_upload', { name: file.name })) as {
			upload_url: string
			key: string
		}
		await put(grant.upload_url, file)
		return grant.key
	},
	submit: ({ input }) => input, // tool arguments only; Pica writes `label`
	label: 'idempotency_key',
	answer: (reply) => {
		/* reply is { ok: true, value } or { ok: false, message } */
	},
	poll: async ({ id }, { mcp }) => {
		/* return { kind: 'no_answer', message } if a post-generation step like export fails */
	},
	lookup: async ({ label, tool }, { mcp }) => {
		/* exact key lookup; return { id } or null (never resends on null) */
	},
	samples: {
		/* each call matches exact { tool, input } → { value } | { error } */
	},
})
```

In `pica.config.ts`, pass `{ account: 'my-mcpx-account', usdPerCredit: … }` (`account` is required). Full MCP types and `samples` shape: `pica @doc.peek extension.d.ts`.

## A catalog that changes without a code release

For an HTTP API with many models, replace `models` with **one** `catalog`.
Keep the submission, response and polling functions on the provider. A new
model using the same protocol then needs only a new catalog row.

- Use `catalog: { file: import.meta.dir + '/models.json' }` for a local export.
- Use `catalog: { url: 'https://example.org/models.json' }` for the same array
  published by your team. Pica reads it without sending your provider key.
- Use `catalog: { key: 'text-v1', async collect({ http }) { … } }` for a free,
  authenticated listing. Return the same array. Accounts are tried in order
  until one supplies the listing. Use a different prefix for a different model namespace.
  Change the non-secret key when the mapping changes.

To reuse a collector in your own CI, run
`pica catalog.export --provider studio --out models.json`. Check access rights
and contents before sharing. Other users can select that file or its URL.
Pica never uploads it.

A local file or hosted response contains plain JSON, with bare model IDs and
native JSON Schema. Resolve OpenAPI references before exporting. Mark file fields with `format: "file"`. Never put executable
code, secrets or signed addresses in a catalog.

```json
[
	{
		"id": "studio/draw",
		"name": "Draw",
		"task": "text-to-image",
		"input": {
			"type": "object",
			"required": ["prompt"],
			"properties": { "prompt": { "type": "string" } }
		}
	}
]
```

The first read loads the catalog. Remote sources refresh in the background
after `ttlMs` (one hour by default). A missing ID checks its own source at
most once a minute. Failed updates keep the last good copy. `PICA_OFFLINE=1`
disables catalog downloads. It does not disable live quotes or generation.

`unitPrice` and `unit` describe a listing. For a request-specific price,
implement `async quote({ model, input, files, listPrice }, { http })` on
the provider. Only make free reads here. Return an amount with its bound,
or null for an unknown price. A quoted estimate is never a guaranteed cap.
A list price alone does not authorize spending.

See `pica @doc.peek 'extension.d.ts::{CatalogEntry,ExtensionCatalog,HttpExtensionDefinition}'`
and the [WaveSpeed example](https://github.com/celados/pica/tree/main/examples/wavespeed).
