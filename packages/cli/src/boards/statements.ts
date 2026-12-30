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
}

type AstLoc = {
	start?: { line?: number }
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
