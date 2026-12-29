import { canonical } from './canonical.ts'
import { sha256Hex } from './digest.ts'
import { isFileRef, replaceValues } from './file.ts'

/** What someone asked for: the same request is the same job, whoever asks. */
export type JobRequest = {
	/** With its provider: `fal:bytedance/seedance-2.5`. */
	model: string
	/** As the caller wrote it, each file as a `FileRef`; no default added or removed. */
	input: Record<string, unknown>
	/** Which draw of the same input; 0 unless the caller wants another one. */
	take: number
}

export type JobIdentity = {
	/** `job_` and 130 bits of the identity: the same job has the same id everywhere. */
	id: string
	identity: string
	/** The input as it is stored: sorted keys, a file reduced to its hash. */
	input: string
}

/** Bump only when equal requests must stop being the same job. */
const IDENTITY_VERSION = 1

const BASE32 = '0123456789abcdefghjkmnpqrstvwxyz'
const ID_CHARS = 26

const base32Of = (hex: string) => {
	let bits = BigInt(`0x${hex}`) >> BigInt(256 - ID_CHARS * 5)
	let out = ''
	for (let i = 0; i < ID_CHARS; i++) {
		out = BASE32[Number(bits & 31n)] + out
		bits >>= 5n
	}
	return out
}

export async function identityOf(request: JobRequest): Promise<JobIdentity> {
	const input = replaceValues(request.input, (value) =>
		isFileRef(value) ? { $file: value.$file } : undefined,
	)
	const identity = await sha256Hex(
		canonical({
			v: IDENTITY_VERSION,
			model: request.model,
			input,
			take: request.take,
		}),
	)
	return {
		id: `job_${base32Of(identity)}`,
		identity,
		input: canonical(input),
	}
}
