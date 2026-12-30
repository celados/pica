import { ReplError } from '@celados/argc-repl'

type AstNode = {
	type: string
	loc?: { start?: { line: number; column: number } } | null
	[key: string]: unknown
}

const isNode = (value: unknown): value is AstNode =>
	typeof value === 'object' &&
	value !== null &&
	typeof (value as { type?: unknown }).type === 'string'

const nameOf = (node: unknown) =>
	isNode(node) && node.type === 'Identifier' ? String(node.name) : null

/** What `x.name` or `x['name']` reads; null when it is worked out at run time. */
function memberOf(node: AstNode): string | null {
	if (!node.computed) return nameOf(node.property)
	const { property } = node
	return isNode(property) && property.type === 'Literal'
		? String(property.value)
		: null
}

const DATE_IS_FIXED = new Set(['parse', 'UTC', 'prototype'])

/** Why this use of a name makes a run differ from the last one; null when it does not. */
function changeOf(node: AstNode, parent: AstNode | null): string | null {
	const name = nameOf(node)
	const member =
		parent?.type === 'MemberExpression' && parent.object === node
			? parent
			: null
	// `{ Date: 1 }` and `x.Date` only share the name.
	if (
		(parent?.type === 'MemberExpression' &&
			parent.property === node &&
			!parent.computed) ||
		(parent?.type === 'Property' &&
			parent.key === node &&
			!parent.computed &&
			!parent.shorthand)
	)
		return null
	switch (name) {
		case 'Date': {
			const fixed =
				(member !== null && DATE_IS_FIXED.has(memberOf(member) ?? '')) ||
				(parent?.type === 'NewExpression' &&
					parent.callee === node &&
					(parent.arguments as unknown[]).length > 0) ||
				(parent?.type === 'BinaryExpression' &&
					parent.operator === 'instanceof')
			return fixed ? null : 'the clock'
		}
		case 'Math': {
			const read = member && memberOf(member)
			return read !== null && read !== 'random' ? null : 'random numbers'
		}
		case 'crypto':
			return 'random numbers'
		default:
			return null
	}
}

/**
 * A script is run again until its jobs are done, and must ask for the same
 * ones each time. A prompt that holds the time or a random number is another
 * job, and is paid for again.
 */
export function lintScript(ast: unknown): void {
	const visit = (node: AstNode, parent: AstNode | null): void => {
		const change = changeOf(node, parent)
		if (change !== null)
			throw new ReplError(
				'LINT_DENIED',
				`A script cannot use ${change}: it would ask for, and pay for, another job each time it is run.`,
				{
					input: true,
					hint: 'Write the value into the script. For another draw of the same input: generate(model, params, { take: 1 }).',
					line: node.loc?.start?.line ?? 1,
					column: (node.loc?.start?.column ?? 0) + 1,
				},
			)
		for (const value of Object.values(node))
			if (Array.isArray(value))
				value.filter(isNode).forEach((next) => visit(next, node))
			else if (isNode(value)) visit(value, node)
	}
	if (isNode(ast)) visit(ast, null)
}
