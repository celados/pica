import * as v from 'valibot'

import { acceptSecret, isUnknownRef } from '../secrets.ts'

export const Usd = v.pipe(v.number(), v.finite(), v.minValue(0))

/** `env:`, `file:` or `latch://`, or the key itself. */
export const Secret = v.pipe(
	v.string(),
	v.trim(),
	v.check((value) => value !== '', 'is empty'),
	v.check(
		(value) => !isUnknownRef(value),
		'can be read from env:, file: or latch://, or be the key itself',
	),
	v.transform(acceptSecret),
)
