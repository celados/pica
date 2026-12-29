/** SHA-256 over text (UTF-8) or bytes, as lowercase hex. Web Crypto only. */
export async function sha256Hex(
	data: string | Uint8Array<ArrayBuffer>,
): Promise<string> {
	const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
