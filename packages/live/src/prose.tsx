import { isRecord, valueAt } from '@celados/pica-core/pointer'
import { createMemo, For, Show, createEffect } from 'solid-js'

import { elapsed } from './words.ts'

type Line = { start: number; text: string }
function lines(value: unknown): Line[] {
	if (Array.isArray(value)) return value.flatMap(lines)
	if (!isRecord(value)) return []
	const start =
		value.start ?? value.start_time ?? value.startTime ?? value.start_ms
	const text = value.text ?? value.lyrics ?? value.line ?? value.content
	if (typeof start === 'number' && typeof text === 'string')
		return [{ start: start / ('start_ms' in value ? 1000 : 1), text }]
	return Object.values(value).flatMap(lines)
}
function content(text: string, scope = '') {
	let data: unknown = text
	try {
		data = JSON.parse(text)
	} catch {
		return { body: text, timed: [], json: false }
	}
	const local = scope ? valueAt(data, scope) : null
	const chosen = local?.found ? local.value : data
	const timed = lines(chosen)
	if (isRecord(chosen)) {
		const body =
			chosen.text ?? chosen.lyrics ?? chosen.description ?? chosen.transcript
		if (typeof body === 'string') return { body, timed, json: false }
	}
	return {
		body: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
		timed,
		json: typeof data === 'object',
	}
}
export function Prose(props: {
	text: string
	scope?: string
	compact?: boolean
	audio?: boolean
	time?: number
	seek?: (n: number) => void
}) {
	const parsed = createMemo(() => content(props.text, props.scope))
	const excerpt = () =>
		parsed().timed.length
			? parsed()
					.timed.map((l) => l.text)
					.join('\n')
			: parsed()
					.body.trim()
					.replace(/\n\s*\n/gu, '\n')
	const current = createMemo(() => {
		const time = props.time ?? -1
		return parsed().timed.findLastIndex((row) => row.start <= time)
	})
	let box!: HTMLDivElement
	createEffect(current, (index) => {
		const line = box.children[index]
		if (line instanceof HTMLElement)
			box.scrollTop =
				line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2
	})
	return (
		<div
			ref={box}
			class={{ prose: true, lyrics: props.audio ?? false }}
			data-ramka-no-pull=""
		>
			<Show when={!props.compact} fallback={<p class="excerpt">{excerpt()}</p>}>
				<Show
					when={parsed().timed.length}
					fallback={
						<Show when={!props.audio || !parsed().json}>
							<p class={{ json: parsed().json }}>{parsed().body}</p>
						</Show>
					}
				>
					<For each={parsed().timed} keyed={false}>
						{(line, i) => (
							<p class={{ line: true, singing: current() === i }}>
								<Show
									when={props.audio}
									fallback={<time>{elapsed(line().start * 1000)}</time>}
								>
									<button onClick={() => props.seek?.(line().start)}>
										{elapsed(line().start * 1000)}
									</button>
								</Show>
								{line().text}
							</p>
						)}
					</For>
				</Show>
			</Show>
		</div>
	)
}
