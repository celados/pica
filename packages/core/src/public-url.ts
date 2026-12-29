function parseIpv4(host: string): [number, number, number, number] | null {
	if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)) return null
	const parts = host.split('.').map(Number)
	if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
	return [parts[0]!, parts[1]!, parts[2]!, parts[3]!]
}

function isPrivateOrReservedIpv4([a, b, c]: [
	number,
	number,
	number,
	number,
]): boolean {
	if (a === 0 || a === 10 || a === 127 || a >= 224) return true
	if (a === 100 && b >= 64 && b <= 127) return true
	if (a === 169 && b === 254) return true
	if (a === 172 && b >= 16 && b <= 31) return true
	if (a === 192 && b === 168) return true
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
	if (a === 198 && (b === 18 || b === 19)) return true
	return false
}

function isPrivateOrReservedIpv6(raw: string): boolean {
	const host = raw.toLowerCase()
	if (
		host === '::' ||
		host === '::1' ||
		host === '0:0:0:0:0:0:0:0' ||
		host === '0:0:0:0:0:0:0:1'
	)
		return true
	// IPv4-mapped IPv6: ::ffff:a.b.c.d or WHATWG-normalized ::ffff:7f00:1
	const mapped = /^::ffff:([0-9a-f.:]+)$/u.exec(host)
	if (mapped) {
		const tail = mapped[1]!
		const v4 = parseIpv4(tail)
		if (v4) return isPrivateOrReservedIpv4(v4)
		const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(tail)
		if (hexPair) {
			const hi = parseInt(hexPair[1]!, 16)
			const lo = parseInt(hexPair[2]!, 16)
			return isPrivateOrReservedIpv4([
				(hi >>> 8) & 0xff,
				hi & 0xff,
				(lo >>> 8) & 0xff,
				lo & 0xff,
			])
		}
		return true
	}
	const firstGroup = host.split(':')[0] ?? ''
	const firstWord = parseInt(firstGroup || '0', 16)
	if (Number.isNaN(firstWord)) return true
	// fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
	if ((firstWord & 0xfe00) === 0xfc00) return true
	if ((firstWord & 0xffc0) === 0xfe80) return true
	if ((firstWord & 0xffc0) === 0xfec0) return true
	if ((firstWord & 0xff00) === 0xff00) return true
	return false
}

function isPrivateOrReservedHost(hostname: string): boolean {
	const bare = hostname
		.toLowerCase()
		.replace(/\.+$/u, '')
		.replace(/^\[|\]$/gu, '')
	if (!bare) return true
	if (
		bare === 'localhost' ||
		bare.endsWith('.localhost') ||
		bare.endsWith('.local') ||
		bare.endsWith('.internal') ||
		bare.endsWith('.arpa')
	)
		return true
	if (bare.includes(':')) return isPrivateOrReservedIpv6(bare)
	const ipv4 = parseIpv4(bare)
	if (ipv4) return isPrivateOrReservedIpv4(ipv4)
	// Reject bare single-label hostnames (e.g. `https://metadata/`); public hosts have a dot.
	if (!bare.includes('.')) return true
	return false
}

/** Whether a string is a syntactically valid, public `https://` URL (SSRF-safe). */
export function isSafePublicHttpsUrl(value: string): boolean {
	if (!value.startsWith('https://')) return false
	try {
		const url = new URL(value)
		if (url.protocol !== 'https:' || url.hostname.length === 0) return false
		if (url.username || url.password) return false
		return !isPrivateOrReservedHost(url.hostname)
	} catch {
		return false
	}
}
