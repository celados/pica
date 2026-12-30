import { Button } from '@celados/glaze/button'
import { createMemo, For, Match, onSettled, Show, Switch } from 'solid-js'

import type { Media, Step } from './protocol.ts'

import { elapsed, file, price, t } from './words.ts'

type Item = { step: Step; media: Media | null; index: number }
export function items(steps: Step[]) {
	return steps
		.filter((s) => s.state === 'done')
		.flatMap((step): Item[] =>
			step.outputs.length
				? step.outputs.map((media, index) => ({ step, media, index }))
				: [{ step, media: null, index: 0 }],
		)
}

export function Viewer(props: {
	list: Item[]
	selected: Item
	choose: (item: Item) => void
	close: () => void
}) {
	let dialog!: HTMLDialogElement
	const position = createMemo(() =>
		props.list.findIndex(
			(i) =>
				i.step.id === props.selected.step.id &&
				i.index === props.selected.index,
		),
	)
	const step = () => props.selected.step
	const media = () => props.selected.media
	function move(offset: number) {
		const list = props.list
		props.choose(list[(position() + offset + list.length) % list.length]!)
	}
	onSettled(() => {
		dialog.showModal()
		return () => dialog.close()
	})
	return (
		<dialog
			ref={dialog}
			aria-label={t('查看', 'View')}
			onCancel={() => props.close()}
			onKeyDown={(e) => {
				if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
					e.preventDefault()
					move(e.key === 'ArrowLeft' ? -1 : 1)
				}
			}}
		>
			<div class="look">
				<div class="stage">
					<div class="view">
						<Show when={media()} fallback={<pre>{step().text}</pre>}>
							{(m) => (
								<Switch
									fallback={
										<a href={file(m().hash)} download>
											{t('下载', 'Download')} · {m().type} · {m().bytes} B
										</a>
									}
								>
									<Match when={m().type.startsWith('image/')}>
										<img src={file(m().hash)} alt={step().prompt} />
									</Match>
									<Match when={m().type.startsWith('video/')}>
										<video src={file(m().hash)} controls playsinline />
									</Match>
									<Match when={m().type.startsWith('audio/')}>
										<audio src={file(m().hash)} controls />
									</Match>
								</Switch>
							)}
						</Show>
					</div>
					<Show when={props.list.length > 1}>
						<nav class="film">
							<For each={props.list} keyed={false}>
								{(item, i) => (
									<button
										aria-current={position() === i ? 'true' : 'false'}
										onClick={() => props.choose(item())}
										aria-label={String(i + 1)}
									>
										<Show
											when={item().media?.type.startsWith('image/')}
											fallback={i + 1}
										>
											<img src={file(item().media!.hash)} alt="" />
										</Show>
									</button>
								)}
							</For>
						</nav>
					</Show>
				</div>
				<aside class="side">
					<div class="top">
						<Show when={props.list.length > 1}>
							<Button
								label="←"
								aria-label={t('上一张', 'Previous')}
								variant="secondary"
								size="compact"
								onClick={() => move(-1)}
							/>
							{position() + 1} / {props.list.length}
							<Button
								label="→"
								aria-label={t('下一张', 'Next')}
								variant="secondary"
								size="compact"
								onClick={() => move(1)}
							/>
						</Show>
						<Button
							label={t('关闭', 'Close')}
							size="compact"
							variant="secondary"
							onClick={props.close}
						/>
					</div>
					<h2>{step().title}</h2>
					<p class="words">{step().prompt}</p>
					<dl>
						<dt>{t('模型', 'Model')}</dt>
						<dd>{step().model}</dd>
						<For each={Object.entries(step().parameters)}>
							{(pair) => (
								<>
									<dt>{pair[0]}</dt>
									<dd>{pair[1]}</dd>
								</>
							)}
						</For>
						<dt>{t('花费', 'Cost')}</dt>
						<dd>{price(step())}</dd>
						<Show when={step().ended && step().started}>
							<dt>{t('用时', 'Time')}</dt>
							<dd>{elapsed(step().ended! - step().started!)}</dd>
						</Show>
						<Show when={media()}>
							{(m) => (
								<>
									<dt>{t('文件', 'File')}</dt>
									<dd>
										<a href={file(m().hash)} download>
											{m().type} · {m().bytes} B
										</a>
									</dd>
								</>
							)}
						</Show>
					</dl>
				</aside>
			</div>
		</dialog>
	)
}
