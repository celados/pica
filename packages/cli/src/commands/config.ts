import { defineBase, domainError, group } from '@celados/argc'
import { isRecord } from '@celados/pica-core/pointer'
import { detailOf, sanitizeError } from '@celados/pica-fal/client'
import { mcpxCall } from '@celados/pica-higgsfield/mcpx'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as v from 'valibot'

import type { PicaConfig } from '../config/define.ts'

import { openFiles, readConfig } from '../bench.ts'
import { findSharedConfig } from '../config/load.ts'
import { R2Storage } from '../files/r2.ts'
import { dataDir } from '../paths.ts'
import { mask, placeOf, readSecret } from '../secrets.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

const CONFIG_FILE = 'pica.config.ts'
const FAL_CHECK_URL =
	'https://api.fal.ai/v1/models/pricing?endpoint_id=fal-ai/flux/schnell'
const CHECK_TIMEOUT_MS = 15_000
const MCPX_LIST_TIMEOUT_MS = 10_000
const HF_ACCOUNT_RE = /^[\w.@-]+$/u

type McpxAccount = { name: string; status: string }

type CheckEntry =
	| { id: string; status: 'ok' }
	| { id: string; status: 'error'; reason: string; action: string }

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

/** Reads configured Higgsfield accounts from `mcpx account.list "{ server: 'higgsfield' }"`. */
async function listHiggsfieldAccounts(bin = 'mcpx'): Promise<McpxAccount[]> {
	return await new Promise<McpxAccount[]>((resolve) => {
		let settled = false
		const finish = (accounts: McpxAccount[]) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(accounts)
		}

		let child: ReturnType<typeof spawn>
		try {
			child = spawn(bin, ['account.list', "{ server: 'higgsfield' }"], {
				env: { ...process.env, NO_COLOR: '1', ARGC_HARNESS: 'none' },
				stdio: ['ignore', 'pipe', 'pipe'],
			})
		} catch {
			finish([])
			return
		}

		const timer = setTimeout(() => {
			child.kill('SIGTERM')
			finish([])
		}, MCPX_LIST_TIMEOUT_MS)
		timer.unref()

		const chunks: Buffer[] = []
		child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
		child.once('error', () => finish([]))
		child.once('close', (code) => {
			if (code !== 0) {
				finish([])
				return
			}
			try {
				const parsed: unknown = Bun.YAML.parse(
					Buffer.concat(chunks).toString('utf8'),
				)
				const root =
					isRecord(parsed) && isRecord(parsed.output) ? parsed.output : parsed
				const server = isRecord(root) ? root.higgsfield : null
				const rawAccounts = isRecord(server) ? server.accounts : null
				if (!isRecord(rawAccounts)) {
					finish([])
					return
				}
				const out: McpxAccount[] = []
				for (const [name, status] of Object.entries(rawAccounts)) {
					if (!HF_ACCOUNT_RE.test(name)) continue
					out.push({ name, status: String(status) })
				}
				finish(out)
			} catch {
				finish([])
			}
		})
	})
}

function renderConfigFile(args: {
	includeFal: boolean
	hfAccounts: readonly McpxAccount[]
}): string {
	const imports = ['definePica']
	if (args.includeFal) imports.push('fal')
	if (args.hfAccounts.length > 0) imports.push('higgsfield')

	const lines: string[] = []
	if (args.includeFal) {
		lines.push(`\t\tfal({ apiKey: 'env:FAL_KEY' }),`)
	}
	if (args.hfAccounts.length > 0) {
		lines.push(
			'\t\t// usdPerCredit: divide your Higgsfield plan price by the credits it includes.',
		)
		for (const account of args.hfAccounts) {
			lines.push(
				`\t\thiggsfield({ account: '${account.name}', usdPerCredit: 0.05 }),`,
			)
		}
	}

	return [
		`import { ${imports.join(', ')} } from '@celados/pica/config'`,
		'',
		'export default definePica({',
		'\tproviders: [',
		...lines,
		'\t],',
		"\toutDir: './pica-files',",
		'\tbudget: { perRunUsd: 5, perDayUsd: 20 },',
		'})',
		'',
	].join('\n')
}

const renderProjectFile = (
	shared: string,
) => `import { definePica } from '@celados/pica/config'

// Accounts and budget come from ${shared}.
// What is set here replaces them in this project.
export default definePica({
	outDir: './pica-files',
})
`

function writeStarter(target: string, content: string) {
	try {
		writeFileSync(target, content, { encoding: 'utf8', flag: 'wx' })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
		throw domainError('CONFIG_EXISTS', `${target} already exists.`, {
			hint: 'Edit it directly, or run `pica config.check` to verify it.',
		})
	}
}

async function checkFalAccount(
	account: Extract<PicaConfig['providers'][number], { kind: 'fal' }>,
	signal: AbortSignal,
): Promise<CheckEntry> {
	const id = `fal:${account.account}`
	let apiKey: string
	try {
		apiKey = await readSecret(account.apiKey, signal)
	} catch (error) {
		return {
			id,
			status: 'error',
			reason: mask(messageOf(error)),
			action: `Set the secret at ${placeOf(account.apiKey)}, or update apiKey in pica.config.ts (env:, file: or latch://).`,
		}
	}

	try {
		const response = await fetch(FAL_CHECK_URL, {
			headers: { Authorization: `Key ${apiKey}` },
			signal,
			redirect: 'error',
		})
		if (response.ok) return { id, status: 'ok' }
		const text = await response.text().catch(() => '')
		const detail = sanitizeError(detailOf(text), apiKey)
		if (response.status === 401 || response.status === 403) {
			return {
				id,
				status: 'error',
				reason: mask(
					detail
						? `fal refused the key (HTTP ${response.status}): ${detail}`
						: `fal refused the key (HTTP ${response.status})`,
				),
				action: `Replace the key at ${placeOf(account.apiKey)} and run \`pica config.check\`.`,
			}
		}
		return {
			id,
			status: 'error',
			reason: mask(
				detail
					? `fal pricing read failed (HTTP ${response.status}): ${detail}`
					: `fal pricing read failed (HTTP ${response.status})`,
			),
			action: 'Check network access to api.fal.ai and run `pica config.check`.',
		}
	} catch (error) {
		return {
			id,
			status: 'error',
			reason: mask(sanitizeError(error, apiKey)),
			action: 'Check network access to api.fal.ai and run `pica config.check`.',
		}
	}
}

async function checkHiggsfieldAccount(
	account: Extract<PicaConfig['providers'][number], { kind: 'hf' }>,
	signal: AbortSignal,
): Promise<CheckEntry> {
	const id = `hf:${account.account}`
	const call = mcpxCall({ account: account.account })
	const outcome = await call(
		'models_explore',
		{ action: 'list', limit: 1 },
		signal,
	)
	if (outcome.kind === 'ok') return { id, status: 'ok' }
	if (outcome.kind === 'not_run') {
		switch (outcome.reason) {
			case 'auth':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action: `Sign in to Higgsfield account "${account.account}" in mcpx (\`mcpx account.list "{ server: 'higgsfield' }"\`), then run \`pica config.check\`.`,
				}
			case 'missing':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action:
						'Install `mcpx` and configure the `higgsfield` MCP server, then run `pica config.check`.',
				}
			case 'connect':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action:
						'Check mcpx and network access, then run `pica config.check`.',
				}
			case 'invalid':
				return {
					id,
					status: 'error',
					reason: mask(outcome.message),
					action: `Check Higgsfield account "${account.account}" in pica.config.ts.`,
				}
			default: {
				const _exhaustive: never = outcome.reason
				return _exhaustive
			}
		}
	}
	return {
		id,
		status: 'error',
		reason: mask(outcome.message),
		action: `Check Higgsfield account "${account.account}" in mcpx (\`mcpx account.list "{ server: 'higgsfield' }"\`), then run \`pica config.check\`.`,
	}
}

async function checkR2Storage(
	storage: NonNullable<PicaConfig['storage']>,
	signal: AbortSignal,
): Promise<CheckEntry> {
	const id = storage.prefix
		? `r2:${storage.accountId}/${storage.bucket}/${storage.prefix}`
		: `r2:${storage.accountId}/${storage.bucket}`

	let accessKeyId: string
	try {
		accessKeyId = await readSecret(storage.accessKeyId, signal)
	} catch (error) {
		return {
			id,
			status: 'error',
			reason: mask(messageOf(error)),
			action: `Set the secret at ${placeOf(storage.accessKeyId)}, or update storage.accessKeyId in pica.config.ts.`,
		}
	}

	let secretAccessKey: string
	try {
		secretAccessKey = await readSecret(storage.secretAccessKey, signal)
	} catch (error) {
		return {
			id,
			status: 'error',
			reason: mask(messageOf(error)),
			action: `Set the secret at ${placeOf(storage.secretAccessKey)}, or update storage.secretAccessKey in pica.config.ts.`,
		}
	}

	const r2 = new R2Storage({
		accountId: storage.accountId,
		bucket: storage.bucket,
		prefix: storage.prefix,
		credentials: { accessKeyId, secretAccessKey },
	})
	try {
		await r2.check(signal)
		return { id: r2.id, status: 'ok' }
	} catch (error) {
		const reason = mask(messageOf(error))
		let action = `Check accountId, bucket "${storage.bucket}", and network access to R2.`
		if (/HTTP (?:401|403)/u.test(reason)) {
			action = `Check R2 credentials (${placeOf(storage.accessKeyId)}, ${placeOf(storage.secretAccessKey)}) and Object Read & Write permission on bucket "${storage.bucket}".`
		} else if (/HTTP 404/u.test(reason)) {
			action = `Check accountId "${storage.accountId}" and bucket "${storage.bucket}" in pica.config.ts.`
		}
		return { id: r2.id, status: 'error', reason, action }
	}
}

function checkLocalStorage(): CheckEntry {
	try {
		const local = openFiles()
		return { id: local.id, status: 'ok' }
	} catch (error) {
		return {
			id: `fs:${join(dataDir(), 'files')}`,
			status: 'error',
			reason: mask(messageOf(error)),
			action:
				'Check write permissions on PICA_HOME / XDG_DATA_HOME, then run `pica config.check`.',
		}
	}
}

export default group(
	{ description: 'Create and verify pica.config.ts for this project' },
	{
		init: base.command(
			{
				description:
					'Write a starter pica.config.ts from what this machine already has (FAL_KEY and mcpx Higgsfield accounts), or one over the shared ~/.pica/pica.config.ts when there is one. Refuses to overwrite an existing file.',
				input: v.object({}),
			},
			async () => {
				const target = join(process.cwd(), CONFIG_FILE)
				const shared = findSharedConfig()
				if (shared !== null) {
					writeStarter(target, renderProjectFile(shared))
					return {
						path: target,
						shared,
						todo: [
							'Only what differs in this project belongs here (outDir, budget, storage, providers); the rest comes from the shared file.',
						],
						next: 'pica config.check',
					}
				}

				const hasFalKey = Boolean(process.env.FAL_KEY?.trim())
				const hfAccounts = await listHiggsfieldAccounts()
				const includeFal = hasFalKey || hfAccounts.length === 0
				const content = renderConfigFile({ includeFal, hfAccounts })

				writeStarter(target, content)

				const providers = [
					...(includeFal ? ['fal:main'] : []),
					...hfAccounts.map((each) => `hf:${each.name}`),
				]
				const todo: string[] = []
				if (!hasFalKey && hfAccounts.length === 0) {
					todo.push(
						'Set FAL_KEY in your environment, or point apiKey in pica.config.ts at file:<path> or latch://…',
					)
				}
				if (hfAccounts.length > 0) {
					todo.push(
						'Set usdPerCredit for Higgsfield in pica.config.ts (your plan price divided by its credits; placeholder is 0.05).',
					)
					for (const account of hfAccounts) {
						if (account.status !== 'ready') {
							todo.push(
								`Sign in to Higgsfield account "${account.name}" in mcpx (currently: ${account.status}).`,
							)
						}
					}
				}
				todo.push(
					'Optional: add storage: r2(...) for a second copy and signed URLs (pica @doc.peek config.d.ts), and adjust budget / outDir.',
				)

				return {
					path: target,
					providers,
					todo,
					next: 'pica config.check',
				}
			},
		),
		check: base.command(
			{
				description:
					'Test every configured provider account and storage using free reads (plus one tiny probe object on R2). Exits 1 when nothing can generate.',
				input: v.object({}),
			},
			async () => {
				const loaded = await readConfig(process.cwd())

				const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
				const { config } = loaded
				const configLabel =
					loaded.paths.length > 0
						? loaded.paths
						: 'default (no pica.config.ts; using env:FAL_KEY)'

				const [providers, remoteStorage] = await Promise.all([
					Promise.all(
						config.providers.map(async (account) => {
							switch (account.kind) {
								case 'fal':
									return await checkFalAccount(account, signal)
								case 'hf':
									return await checkHiggsfieldAccount(account, signal)
								default: {
									const _exhaustive: never = account
									return _exhaustive
								}
							}
						}),
					),
					config.storage
						? checkR2Storage(config.storage, signal)
						: Promise.resolve(null),
				])

				const localStorage = checkLocalStorage()
				const storage: CheckEntry[] = remoteStorage
					? [localStorage, remoteStorage]
					: [localStorage]

				const localOk = localStorage.status === 'ok'
				const anyProviderOk = providers.some((each) => each.status === 'ok')
				if (!localOk || !anyProviderOk) {
					throw domainError(
						'NOTHING_READY',
						!localOk
							? 'Local file storage is not writable; nothing can generate.'
							: 'No configured provider account can generate.',
						{
							hint: !localOk
								? 'Fix write permissions for local storage above, then run `pica config.check`.'
								: 'Fix at least one provider account above, then run `pica config.check`.',
							config: configLabel,
							providers,
							storage,
						},
					)
				}

				return {
					config: configLabel,
					providers,
					storage,
				}
			},
		),
	},
)
