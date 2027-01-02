/** Advice for whoever wrote the program, not for whoever runs it. */
const FOR_THE_PROGRAMMER =
	/\s*For more information, pass `verbose: true` in the second argument to fetch\(\)/u

/** What went wrong, in words for a person. */
export const messageOf = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error)).replace(
		FOR_THE_PROGRAMMER,
		'',
	)
