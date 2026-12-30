/** Dollars with every digit that counts: a limit of $0.005 is not "$0.01". */
export function formatUsd(nanoUsd: number): string {
	if (nanoUsd === 0) return '$0'
	const [whole, digits = ''] = (nanoUsd / 1e9)
		.toFixed(6)
		.replace(/0+$/u, '')
		.split('.')
	return `$${whole}.${digits.padEnd(2, '0')}`
}
