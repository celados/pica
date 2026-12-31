import type { Highlighter } from '@pierre/highlights/core'

/**
 * Colors the script with the CSS Custom Highlight API: tokens are painted over
 * the text (`::highlight(code-*)`), so no element is added per token. Loaded
 * with the script panel; if it fails, the script stays plain.
 */

/** Scope (or its first segments) → the `::highlight(code-<kind>)` it paints. */
const KINDS = new Map([
	['comment', 'comment'],
	['string', 'string'],
	['keyword', 'keyword'],
	['number', 'constant'],
	['boolean', 'constant'],
	['constant', 'constant'],
	['function', 'entity'],
	['type', 'entity'],
	['constructor', 'entity'],
])
const PREFIX = '--scope-'
const THEME = {
	name: 'scopes',
	appearance: 'light',
	cssVariables: true,
	style: {},
} as const

/** `var(--scope-keyword-import)` → `keyword`. */
function kindOf(color: string | undefined) {
	if (!color?.startsWith(`var(${PREFIX}`)) return undefined
	let scope = color.slice(`var(${PREFIX}`.length, -1)
	while (scope) {
		const kind = KINDS.get(scope)
		if (kind) return kind
		scope = scope.slice(0, Math.max(0, scope.lastIndexOf('-')))
	}
	return undefined
}

let loading: Promise<Highlighter> | undefined
function load() {
	return (loading ??= Promise.all([
		import('@pierre/highlights/core'),
		import('@pierre/highlights/langs/typescript'),
	]).then(([{ createHighlighter }, { default: typescript }]) =>
		createHighlighter({ langs: [typescript], themes: [THEME] }),
	))
}

/**
 * Paints `code` where it is on the page: each text node shows the code from its
 * offset on. Returns the cleanup, which takes the paint off again.
 */
export function highlight(code: string, shown: { node: Text; at: number }[]) {
	const painted: { kind: string; range: StaticRange }[] = []
	let stopped = false
	void load()
		.then((highlighter) => {
			if (stopped) return
			const { tokens } = highlighter.codeToTokens(code, {
				lang: 'typescript',
				theme: THEME,
				cssVariablePrefix: PREFIX,
			})
			for (const token of tokens.flat()) {
				const kind = kindOf(token.color)
				if (!kind) continue
				const end = token.offset + token.content.length
				for (const { node, at } of shown) {
					const from = Math.max(0, token.offset - at)
					const to = Math.min(node.length, end - at)
					if (from >= to) continue
					const range = new StaticRange({
						startContainer: node,
						startOffset: from,
						endContainer: node,
						endOffset: to,
					})
					const name = 'code-' + kind
					let paint = CSS.highlights.get(name)
					if (!paint) CSS.highlights.set(name, (paint = new Highlight()))
					paint.add(range)
					painted.push({ kind: name, range })
				}
			}
		})
		.catch(() => {})
	return () => {
		stopped = true
		for (const { kind, range } of painted)
			CSS.highlights.get(kind)?.delete(range)
	}
}
