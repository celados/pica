import type { CatalogSnapshot } from '@celados/pica-core/catalog'

import { isRecord } from '@celados/pica-core/pointer'

// Pre-upload scrub gate: the published catalog package is public on
// static.celados.com, so no account name, secret, quote_ref, unlim/free_gens
// payload, or account workspace/folder id may ever reach the final bytes.

const ALWAYS_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
	'account',
	'quote_ref',
	'unlim',
	'free_gens',
	'user_id',
])

const CONTEXTUAL_ID_KEYS: ReadonlySet<string> = new Set([
	'workspace_id',
	'folder_id',
	'preset_session_id',
	'drama_ads_id',
])

const QUOTE_REF_VALUE_RE = /\bquote:[A-Za-z0-9_.-]{4,}/u
const RAW_FORBIDDEN_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
	{ label: 'quote_ref key', pattern: /"quote_ref"\s*:/u },
	{ label: 'free_gens key', pattern: /"free_gens"\s*:/u },
	{ label: 'unlim object', pattern: /"unlim"\s*:\s*\{/u },
]

/**
 * Schema property definitions like `{ not: {}, errorMessage: '...' }` or
 * `{ type: 'string', description: '...' }` describe parameter rules rather than
 * leaking an account's own workspace/folder id.
 */
function isSchemaDefinitionNode(value: unknown): boolean {
	if (!isRecord(value)) return false
	if (isRecord(value.not)) return true
	if (typeof value.type === 'string' || Array.isArray(value.type)) {
		if (typeof value.default === 'string' && value.default.trim().length > 0) {
			return false
		}
		if (typeof value.const === 'string' && value.const.trim().length > 0) {
			return false
		}
		return true
	}
	return false
}

function scanValue(
	value: unknown,
	path: string,
	inSchemaProperties: boolean,
	violations: string[],
): void {
	if (typeof value === 'string') {
		if (QUOTE_REF_VALUE_RE.test(value)) {
			violations.push(`quote reference value at ${path}`)
		}
		return
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			scanValue(value[i], `${path}[${i}]`, false, violations)
		}
		return
	}
	if (!isRecord(value)) return

	for (const [key, child] of Object.entries(value)) {
		const childPath = path ? `${path}.${key}` : key
		if (ALWAYS_FORBIDDEN_KEYS.has(key)) {
			if (!(inSchemaProperties && isSchemaDefinitionNode(child))) {
				violations.push(`forbidden key "${key}" at ${childPath}`)
			}
		} else if (CONTEXTUAL_ID_KEYS.has(key)) {
			if (!(inSchemaProperties && isSchemaDefinitionNode(child))) {
				violations.push(`account/workspace key "${key}" at ${childPath}`)
			}
		}
		const childInProps =
			key === 'properties' &&
			(path.endsWith('.inputSchema') ||
				path.endsWith('.outputSchema') ||
				path.includes('.inputSchema.') ||
				path.includes('.outputSchema.'))
		scanValue(child, childPath, childInProps, violations)
	}
}

/**
 * Verifies the final serialized catalog JSON contains no account identifiers,
 * secrets, quote references, or account-scoped Higgsfield/workspace fields.
 * Throws before any bytes are uploaded.
 */
export function assertNoAccountData(args: {
	jsonText: string
	snapshot: CatalogSnapshot
	forbiddenValues?: readonly string[]
}): void {
	const violations: string[] = []
	const lowerJson = args.jsonText.toLowerCase()

	for (const secret of args.forbiddenValues ?? []) {
		const trimmed = secret.trim()
		if (trimmed.length < 4) continue
		if (lowerJson.includes(trimmed.toLowerCase())) {
			violations.push('configured account or secret string appeared in payload')
		}
	}

	for (const check of RAW_FORBIDDEN_PATTERNS) {
		if (check.pattern.test(args.jsonText)) {
			violations.push(`forbidden ${check.label} appeared in serialized bytes`)
		}
	}

	scanValue(args.snapshot, '', false, violations)

	if (violations.length > 0) {
		throw new Error(
			`Refusing to publish catalog package with account/private data: ${violations.slice(0, 5).join('; ')}`,
		)
	}
}
