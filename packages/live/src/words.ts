import type { Step } from './protocol.ts'
export const zh = navigator.language.startsWith('zh')
export const t = (cn: string, en: string) => (zh ? cn : en)
export const usd = (nano: number) =>
	'$' +
	(nano / 1e9).toLocaleString('en-US', {
		minimumFractionDigits: 2,
		maximumFractionDigits: 6,
	})
export const elapsed = (ms: number) => {
	const seconds = Math.max(0, Math.floor(ms / 1000))
	return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}
export function generation(step: Step) {
	if (step.reused || step.started === null || step.ended === null) return ''
	const seconds = Math.max(0, Math.round((step.ended - step.started) / 1000))
	if (!seconds) return t('用时不到 1 秒', 'Took <1 s')
	return t('用时 ' + seconds + ' 秒', 'Took ' + seconds + ' s')
}
export function price(step: Step) {
	if (step.state === 'failed')
		return step.mayCharge
			? t('可能已扣费', 'Possibly charged')
			: t('没有扣费', 'No charge')
	if (step.reused)
		return step.state === 'done'
			? t('已有，不再付费', 'Reused, no charge')
			: t('已有任务', 'Existing job')
	if (step.cost !== null) return usd(step.cost)
	return step.quote === null
		? t('暂无报价', 'Unpriced')
		: t('约 ', '≈ ') + usd(step.quote)
}
export const model = (step: Step) => step.model.split('/').at(-1)!
export const file = (hash: string) => 'file/' + hash
