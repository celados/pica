/**
 * An error in an extension author's code before the send gate (thrown error or
 * invalid return value). Stops this turn without recording a failed attempt
 * and without retrying as "busy" (which would repeat uploads).
 */
export class ExtensionAuthorError extends Error {
	override name = 'ExtensionAuthorError'
}

export const isAuthorError = (error: unknown): error is ExtensionAuthorError =>
	error instanceof ExtensionAuthorError

/**
 * A transient network, HTTP or local-file I/O error inside an extension's
 * pre-gate upload or read path. Before the gate these are retried as busy.
 */
export class ExtensionNetworkError extends Error {
	override name = 'ExtensionNetworkError'
	readonly status: number | undefined

	constructor(message: string, status?: number) {
		super(message)
		this.status = status
	}
}

/**
 * Recovery attempted against a different `baseUrl` than the one recorded in
 * `wire` when the attempt was sent. Stops immediately instead of polling or
 * claiming from another service.
 */
export class AddressMismatchError extends Error {
	override name = 'AddressMismatchError'
}

export const isAddressMismatchError = (
	error: unknown,
): error is AddressMismatchError => error instanceof AddressMismatchError
