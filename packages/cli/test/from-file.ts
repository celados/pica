/** The input that runs a script file, as an agent gives it to `repl` or `plan`. */
export const fromFile = (path: string): string[] => [
	`{ code: { ref: 'file:${path}' } }`,
]
