import { isRecord } from '@celados/pica-core/pointer'

export type StatementInfo = {
	/** 0-based index into `ast.body`, matching `call.statement`. */
	index: number
	/** 1-based starting line number in the script. */
	line: number
	/** Top-level variable name bound by this statement, if there is one. */
	variable: string | null
	/** Standalone comment text on the line immediately above this statement. */
	comment: string | null
	nextCall?: (() => StatementInfo | undefined) | undefined
}

type AstLoc = {
	start?: { line?: number; column?: number }
	end?: { line?: number }
}

type AstNode = {
	type: string
	loc?: AstLoc | null
	[key: string]: unknown
}

const isAstNode = (value: unknown): value is AstNode =>
	isRecord(value) && typeof value.type === 'string'

const identifierName = (node: unknown): string | null =>
	isAstNode(node) && node.type === 'Identifier' && typeof node.name === 'string'
		? node.name
		: null

/** Extracts a single top-level binding name from a statement, or null. */
function variableOf(stmt: AstNode): string | null {
	if (stmt.type === 'VariableDeclaration' && Array.isArray(stmt.declarations)) {
		if (stmt.declarations.length !== 1) return null
		const decl = stmt.declarations[0]
		if (!isAstNode(decl)) return null
		const direct = identifierName(decl.id)
		if (direct !== null) return direct
		if (
			isAstNode(decl.id) &&
			decl.id.type === 'ArrayPattern' &&
			Array.isArray(decl.id.elements)
		) {
			const names = decl.id.elements
				.map(identifierName)
				.filter((name): name is string => name !== null)
			if (names.length === 1 && decl.id.elements.length === 1) return names[0]!
		}
		return null
	}
	if (
		stmt.type === 'ExpressionStatement' &&
		isAstNode(stmt.expression) &&
		stmt.expression.type === 'AssignmentExpression'
	) {
		return identifierName(stmt.expression.left)
	}
	return null
}

/**
 * Extracts a standalone comment on the line immediately above `line` (1-based),
 * ignoring lines that belong to the previous statement.
 */
function commentAbove(
	lines: readonly string[],
	line: number,
	prevEndLine: number,
): string | null {
	const aboveLine = line - 1
	if (aboveLine < 1 || aboveLine <= prevEndLine) return null
	const raw = lines[aboveLine - 1]?.trim() ?? ''
	if (raw.startsWith('//')) {
		const text = raw.slice(2).trim()
		return text || null
	}
	if (raw.startsWith('/*') && raw.endsWith('*/') && raw.length >= 4) {
		const text = raw.slice(2, -2).trim()
		return text || null
	}
	return null
}

// argc supplies the running statement, not a call-site id. Specialize only
// straight-line literals, where each slot is evaluated exactly once, in order.
// Any control flow, spread or helper invalidates the mapping for the whole list.
function directSites(stmt: AstNode, lines: string[], index: number) {
	let value: unknown =
		stmt.type === 'ExpressionStatement' ? stmt.expression : null
	let pattern: unknown
	if (
		stmt.type === 'VariableDeclaration' &&
		Array.isArray(stmt.declarations) &&
		stmt.declarations.length === 1
	) {
		const decl = stmt.declarations[0]
		if (!isAstNode(decl)) return
		value = decl.init
		pattern = decl.id
	} else if (isAstNode(value) && value.type === 'AssignmentExpression') {
		pattern = value.left
		value = value.right
	}
	if (isAstNode(value) && value.type === 'AwaitExpression')
		value = value.argument
	if (
		isAstNode(value) &&
		value.type === 'CallExpression' &&
		isAstNode(value.callee) &&
		value.callee.type === 'MemberExpression' &&
		!value.callee.computed &&
		identifierName(value.callee.object) === 'Promise' &&
		identifierName(value.callee.property) === 'all' &&
		Array.isArray(value.arguments) &&
		value.arguments.length === 1
	)
		value = value.arguments[0]
	if (!isAstNode(value)) return
	const sites: StatementInfo[] = []
	let boundary = stmt.loc?.start?.line ?? 0
	function add(expression: unknown, binding: unknown, above?: number) {
		if (isAstNode(expression) && expression.type === 'AwaitExpression')
			expression = expression.argument
		if (
			!isAstNode(expression) ||
			expression.type !== 'CallExpression' ||
			identifierName(expression.callee) !== 'generate' ||
			!simpleArgs(expression.arguments)
		)
			return false
		const line = expression.loc?.start?.line ?? 0
		if (!line) return false
		const variable = identifierName(binding)
		const start = isAstNode(binding) ? binding.loc?.start : null
		const bindingComment =
			variable &&
			start?.line &&
			!lines[start.line - 1]?.slice(0, start.column).trim()
				? commentAbove(lines, start.line, stmt.loc?.start?.line ?? 0)
				: null
		const comment =
			commentAbove(lines, line, boundary) ??
			(above ? commentAbove(lines, above, boundary) : null) ??
			bindingComment
		boundary = expression.loc?.end?.line ?? line
		sites.push({ index, line, variable, comment })
		return true
	}
	if (value.type === 'ArrayExpression' && Array.isArray(value.elements)) {
		const bindings =
			isAstNode(pattern) &&
			pattern.type === 'ArrayPattern' &&
			Array.isArray(pattern.elements)
				? pattern.elements
				: []
		for (const [i, item] of value.elements.entries()) {
			if (!add(item, bindings[i])) return
		}
	} else if (
		value.type === 'ObjectExpression' &&
		Array.isArray(value.properties)
	) {
		const bindings =
			isAstNode(pattern) &&
			pattern.type === 'ObjectPattern' &&
			Array.isArray(pattern.properties)
				? pattern.properties
				: []
		for (const prop of value.properties) {
			if (!isAstNode(prop) || prop.type !== 'Property' || prop.computed) return
			const key = identifierName(prop.key)
			const binding =
				key &&
				bindings.find(
					(p) => isAstNode(p) && !p.computed && identifierName(p.key) === key,
				)
			if (
				!add(
					prop.value,
					isAstNode(binding) ? binding.value : null,
					prop.loc?.start?.line,
				)
			)
				return
		}
	} else if (!add(value, pattern) || !sites[0]?.comment) return
	let cursor = 0
	return () => sites[cursor++]
}

function simpleArgs(value: unknown): boolean {
	if (Array.isArray(value)) return value.every(simpleArgs)
	if (!isAstNode(value)) return true
	if (
		[
			'CallExpression',
			'NewExpression',
			'AwaitExpression',
			'SpreadElement',
			'TaggedTemplateExpression',
			'FunctionExpression',
			'ArrowFunctionExpression',
		].includes(value.type)
	)
		return false
	return Object.values(value).every(simpleArgs)
}

export function nextSite(statement: StatementInfo | undefined) {
	return statement?.nextCall?.() ?? statement ?? null
}

/**
 * Extracts line, bound variable name and above-line comment for every
 * top-level statement in the program's Acorn AST (`ast.body`).
 */
export function extractStatements(code: string, ast: unknown): StatementInfo[] {
	if (!isAstNode(ast) || !Array.isArray(ast.body)) return []
	const lines = code.split(/\r?\n/u)
	const out: StatementInfo[] = []
	let prevEndLine = 0
	for (let index = 0; index < ast.body.length; index += 1) {
		const stmt = ast.body[index]
		if (!isAstNode(stmt)) continue
		const line = stmt.loc?.start?.line ?? 1
		const endLine = stmt.loc?.end?.line ?? line
		out.push({
			index,
			line,
			variable: variableOf(stmt),
			nextCall: directSites(stmt, lines, index),
			comment: commentAbove(lines, line, prevEndLine),
		})
		prevEndLine = endLine
	}
	return out
}

const MAX_PROMPT_TITLE = 60

/**
 * Node/group title per live-review §4: comment on the line above, else the
 * variable name, else the start of the prompt.
 */
export function titleOf(
	statement: StatementInfo | null,
	params: Record<string, unknown>,
): string | null {
	if (statement?.comment) return statement.comment
	if (statement?.variable) return statement.variable
	const prompt = params.prompt
	if (typeof prompt === 'string') {
		const clean = prompt.trim().replace(/\s+/gu, ' ')
		if (!clean) return null
		return clean.length > MAX_PROMPT_TITLE
			? `${clean.slice(0, MAX_PROMPT_TITLE - 1).trimEnd()}…`
			: clean
	}
	return null
}
