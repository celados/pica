const sortKeys = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(sortKeys)
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
		)
	}
	return value
}

/** JSON with sorted keys: the same value always serializes the same way. */
export const canonical = (value: unknown) => JSON.stringify(sortKeys(value))
