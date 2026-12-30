import { latch } from '@celados/argc-latch'
import { env, file } from '@celados/argc/ref'

const RESOLVERS = { 'env:': env(), 'file:': file(), 'latch://': latch() }

const resolverOf = (ref: string) =>
	Object.entries(RESOLVERS).find(([scheme]) => ref.startsWith(scheme))?.[1]

const seen = new Set<string>()

/** `vault://…` and the like: meant as a reference, but nothing here reads it. */
export const isUnknownRef = (value: string) =>
	/^[a-z][\w+.-]*:\/\//iu.test(value) && !resolverOf(value)

/** A key written out in the config is allowed; `mask` hides it from the start. */
export function acceptSecret(value: string): string {
	if (!resolverOf(value)) seen.add(value)
	return value
}

/** Where a key is set, to tell the user: its reference, or the config itself. */
export const placeOf = (value: string) =>
	resolverOf(value) ? value : 'pica.config.ts'

/** The key a config names or holds; from then on `mask` hides it. */
export async function readSecret(
	ref: string,
	signal: AbortSignal,
): Promise<string> {
	const resolver = resolverOf(ref)
	if (!resolver) return acceptSecret(ref)
	const [answer] = await resolver.read([ref], { signal }).catch(() => [])
	const value = answer?.found ? answer.value.trim() : ''
	if (!value) throw new Error(`The key at ${ref} cannot be read.`)
	seen.add(value)
	return value
}

/** Text with every secret read so far taken out. */
export function mask(text: string): string {
	let out = text
	for (const value of seen) out = out.replaceAll(value, '[secret]')
	return out
}
