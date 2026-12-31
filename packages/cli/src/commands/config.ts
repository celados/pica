import { defineBase, domainError, group } from '@celados/argc'
import { isRecord } from '@celados/pica-core/pointer'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as v from 'valibot'

import type { PicaConfig } from '../config/define.ts'
import type {
	Vendor,
	VendorAccount,
	VendorCheckEntry,
} from '../vendors/vendor.ts'

import { openFiles, readConfig } from '../bench.ts'
import { R2Storage } from '../files/r2.ts'
import { dataDir, findSharedConfig } from '../paths.ts'
import { mask, placeOf, readSecret } from '../secrets.ts'
import { requireVendor } from '../vendors/vendor.ts'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

const CONFIG_FILE = 'pica.config.ts'
// The first call to a Higgsfield account opens its session: 22 s measured.
const CHECK_TIMEOUT_MS = 40_000
const MCPX_LIST_TIMEOUT_MS = 10_000
const HF_ACCOUNT_RE = /^[\w.@-]+$/u

type McpxAccount = { name: string; status: string }

type CheckEntry = VendorCheckEntry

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

type ExtensionCheckSummary = {
	prefix: string
	status: 'ok' | 'error'
	passed: readonly string[]
	not_checked?: readonly string[]
	failed?: readonly { check: string; message: string }[]
}

async function checkExtensions(
	accounts: readonly VendorAccount[],
	vendors: readonly Vendor[],
): Promise<ExtensionCheckSummary[]> {
	const seen = new Set<string>()
	const out: ExtensionCheckSummary[] = []
	for (const account of accounts) {
		if (seen.has(account.kind)) continue
		seen.add(account.kind)
		const vendor = requireVendor(vendors, account.kind)
		if (!vendor.selfCheck) continue
		const report = await vendor.selfCheck()
		out.push({
			prefix: report.prefix,
			status: report.ok ? 'ok' : 'error',
			passed: report.passed,
			...(report.notChecked.length > 0
				? { not_checked: report.notChecked }
				: {}),
			...(report.failed.length > 0 ? { failed: report.failed } : {}),
		})
	}
	return out
}

export async function checkVendorAccounts(
	accounts: readonly VendorAccount[],
	signal: AbortSignal,
	vendors: readonly Vendor[],
): Promise<CheckEntry[]> {
	return await Promise.all(
		accounts.map(
			async (account) =>
				await requireVendor(vendors, account.kind).check(account, signal),
		),
	)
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
				input: v.object({
					offline: v.optional(
						v.pipe(
							v.boolean(),
							v.description(
								'Only load the config and test each extension against its own samples: no key, no network. Exits 1 when one fails',
							),
						),
						false,
					),
				}),
			},
			async ({ input }) => {
				const loaded = await readConfig(process.cwd())
				if (input.offline) {
					const extensions = await checkExtensions(
						loaded.config.providers,
						loaded.vendors,
					)
					const failed = extensions.filter((each) => each.status === 'error')
					if (failed.length > 0)
						throw domainError(
							'EXTENSION_FAILED',
							`Failed the offline self-check: ${failed.map((each) => each.prefix).join(', ')}.`,
							{
								hint: 'Fix what `failed` names, then run it again.',
								config: loaded.paths,
								extensions,
							},
						)
					return {
						config: loaded.paths,
						extensions,
						next: 'pica config.check (reads each account, free)',
					}
				}

				const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
				const { config } = loaded
				const configLabel =
					loaded.paths.length > 0
						? loaded.paths
						: 'default (no pica.config.ts; using env:FAL_KEY)'

				const [rawProviders, extensions, remoteStorage] = await Promise.all([
					checkVendorAccounts(config.providers, signal, loaded.vendors),
					checkExtensions(config.providers, loaded.vendors),
					config.storage
						? checkR2Storage(config.storage, signal)
						: Promise.resolve(null),
				])

				const failedExtByPrefix = new Map(
					extensions
						.filter((ext) => ext.status === 'error')
						.map((ext) => [ext.prefix, ext]),
				)
				const providers: CheckEntry[] = rawProviders.map((entry, idx) => {
					const prefix = config.providers[idx]?.kind
					const failedExt = prefix ? failedExtByPrefix.get(prefix) : undefined
					if (!failedExt || entry.status === 'error') return entry
					const firstFailure = failedExt.failed?.[0]?.message ?? 'check failed'
					return {
						id: entry.id,
						status: 'error',
						reason: `Extension "${prefix}" failed offline self-check: ${firstFailure}`,
						action:
							'Fix the self-check failure(s) in `extensions` and run `pica config.check`.',
					}
				})

				const localStorage = checkLocalStorage()
				const storage: CheckEntry[] = remoteStorage
					? [localStorage, remoteStorage]
					: [localStorage]

				const localOk = localStorage.status === 'ok'
				const anyProviderOk = providers.some((each) => each.status === 'ok')
				const extField = extensions.length > 0 ? { extensions } : {}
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
							...extField,
							storage,
						},
					)
				}

				return {
					config: configLabel,
					providers,
					...extField,
					storage,
				}
			},
		),
	},
)
