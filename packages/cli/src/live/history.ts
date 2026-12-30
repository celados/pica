import type { Database } from 'bun:sqlite'

import { parse } from 'acorn'

import { extractStatements } from '../boards/statements.ts'

// Parse the already masked display text. No evaluation, config or raw code.
function statements(code: string) {
	try {
		const ast = parse(code, {
			ecmaVersion: 'latest',
			sourceType: 'module',
			allowReturnOutsideFunction: true,
			locations: true,
		})
		const info = extractStatements(code, ast)
		return ast.body.map((stmt, index) => {
			const { line, comment, variable } = info[index]!
			const start = comment
				? code.lastIndexOf('\n', code.lastIndexOf('\n', stmt.start - 1) - 1) + 1
				: stmt.start
			return {
				index,
				start,
				end: stmt.end,
				line: comment ? line - 1 : line,
				title: comment || variable,
			}
		})
	} catch {
		// Redaction and REPL-only syntax can make the displayed code unparseable.
		return null
	}
}

export function sourceMapOf(code: string, previous: string | null) {
	const old = previous === null ? null : statements(previous)
	const counts = new Map<string, number>()
	for (const s of old ?? []) {
		const key = previous!.slice(s.start, s.end)
		counts.set(key, (counts.get(key) ?? 0) + 1)
	}
	return (statements(code) ?? []).map((s) => {
		const key = code.slice(s.start, s.end)
		const remaining = counts.get(key) ?? 0
		if (remaining) counts.set(key, remaining - 1)
		return { ...s, fresh: old !== null && remaining === 0 }
	})
}

/** Same clock as the elapsed time on a finished card, one sample per successful attempt. */
export function typicalTime(db: Database, model: string) {
	const samples = db
		.query<{ ms: number }, [string]>(`SELECT a.settled_at-a.claimed_at AS ms
 FROM attempts a JOIN jobs j ON a.job_id=j.id
 WHERE j.model=? AND a.state='done' AND a.settled_at>=a.claimed_at
 ORDER BY ms`)
		.all(model)
	if (samples.length < 3) return null
	return (
		(samples[Math.floor((samples.length - 1) / 2)]!.ms +
			samples[Math.floor(samples.length / 2)]!.ms) /
		2
	)
}
