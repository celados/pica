import { Show } from 'solid-js'

import type { Output } from './protocol.ts'

import { kind, primary, type CardItem } from './assets.ts'

export function poster(item: CardItem) {
	if (kind(primary(item.candidate)) !== 'model') return
	const image = (f: Output) =>
		kind(f) === 'image' &&
		!/(?:texture|base_color|normal_map|roughness|metallic)/iu.test(f.pointer)
	return (
		item.candidate?.attachments.find(image) ?? item.step.attachments.find(image)
	)
}
export function Badge(props: { item: CardItem }) {
	const type = () => kind(primary(props.item.candidate))
	const count = () => props.item.candidate?.versions.length ?? 0
	return (
		<Show when={type() === 'model' || type() === 'video'}>
			<span class="count">
				{type() === 'model' ? '3D' : '▶'}
				{count() > 1 ? ' · ' + count() : ''}
			</span>
		</Show>
	)
}
