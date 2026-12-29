import { latch } from '@celados/argc-latch'
import { env, file } from '@celados/argc/ref'

const RESOLVERS = { 'env:': env(), 'file:': file(), 'latch://': latch() }

const resolverOf = (ref: string) =>
	Object.entries(RESOLVERS).find(([scheme]) => ref.startsWith(scheme))?.[1]

export const isSecretRef = (value: string) => resolverOf(value) !== undefined

const seen = new Set<string>()

/** Reads a secret, and from then on `mask` hides it. */
export async function readSecret(
	ref: string,
	signal: AbortSignal,
): Promise<string> {
	const resolver = resolverOf(ref)
	if (!resolver)
		throw new Error('A key must be a reference: env:, file: or latch://.')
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
