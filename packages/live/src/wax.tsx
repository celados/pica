import { For, Show } from 'solid-js'

import type { Mark } from './protocol.ts'
export function Rough() {
	return (
		<svg
			width="0"
			height="0"
			style={{ position: 'absolute' }}
			aria-hidden="true"
		>
			<filter id="rough" x="-5%" y="-5%" width="110%" height="110%">
				<feTurbulence
					type="fractalNoise"
					baseFrequency=".9"
					numOctaves="2"
					seed="4"
					result="n"
				/>
				<feDisplacementMap in="SourceGraphic" in2="n" scale="3.2" />
			</filter>
		</svg>
	)
}
function lines(key: string, mark: Mark['verdict'], W: number, H: number) {
	let seed = [...key].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7)
	const r = (n: number) =>
		((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5) * n
	const c = 20
	const d =
		mark === 'pick'
			? [
					`M${W * 0.34 + r(16)} ${7 + r(5)} C${W * 0.12} ${5 + r(5)} ${5 + r(4)} ${6} ${5 + r(4)} ${c + 10} L${6 + r(5)} ${H - c - 6} Q${6 + r(4)} ${H - 5} ${c + 12} ${H - 6 + r(4)} L${W - c - 8} ${H - 5 + r(5)} Q${W - 4} ${H - 5} ${W - 6 + r(4)} ${H - c - 8} L${W - 5 + r(5)} ${c + 6} Q${W - 6} ${5} ${W - c - 14} ${6 + r(4)} L${W * 0.24 + r(20)} ${11 + r(4)}`,
				]
			: [
					`M${W * 0.13 + r(14)} ${H * 0.16 + r(10)} Q${W * 0.46} ${H * 0.44 + r(14)} ${W * 0.87 + r(14)} ${H * 0.85 + r(10)}`,
					`M${W * 0.86 + r(14)} ${H * 0.14 + r(10)} Q${W * 0.54} ${H * 0.5 + r(14)} ${W * 0.14 + r(14)} ${H * 0.87 + r(10)}`,
				]

	return d
}
export function Wax(props: {
	id: string
	mark: Mark['verdict'] | undefined
	w: number
	h: number
}) {
	const W = () => props.w + 18,
		H = () => props.h + 18
	return (
		<Show when={props.mark}>
			<svg
				class="wax"
				viewBox={'0 0 ' + W() + ' ' + H()}
				preserveAspectRatio="none"
				aria-hidden="true"
			>
				<For each={lines(props.id, props.mark ?? null, W(), H())}>
					{(d) => <path pathLength="1" d={d} />}
				</For>
			</svg>
		</Show>
	)
}
