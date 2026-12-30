import { Button } from '@celados/glaze/button'
import {
	createEffect,
	createMemo,
	createSignal,
	For,
	Match,
	onSettled,
	Show,
	Switch,
} from 'solid-js'

import type { Media, Step } from './protocol.ts'

import { synchronize } from './playback.ts'
import { Actions, type Desk } from './review.tsx'
import { Wax } from './wax.tsx'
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

function target(item: Item) {
	return {
		seq: Number(item.step.id),
		pointer:
			item.step.outputs.length > 1
				? item.step.outputs[item.index]!.pointer
				: null,
	}
}
function Playback(props: { stage: () => HTMLElement; count: number }) {
	const [playing, setPlaying] = createSignal(false)
	const [duration, setDuration] = createSignal(0)
	let bar!: HTMLInputElement
	let controls: ReturnType<typeof synchronize>
	createEffect(
		() => props.count,
		() => {
			const clips = Array.from(
				props.stage().querySelectorAll<HTMLVideoElement>('.pair video'),
			)
			controls = synchronize(
				clips,
				(active, time, length) => {
					setPlaying(active)
					setDuration(length)
					bar.value = String((time / length) * 1000)
				},
				!matchMedia('(prefers-reduced-motion: reduce)').matches,
			)
			return () => controls.dispose()
		},
	)
	return (
		<div class="play">
			<button disabled={!duration()} onClick={() => controls.toggle()}>
				{playing() ? t('暂停', 'Pause') : t('播放', 'Play')}
			</button>
			<input
				ref={bar}
				disabled={!duration()}
				aria-label={t('进度', 'Playback position')}
				type="range"
				min="0"
				max="1000"
				value="0"
				onInput={(e) =>
					controls.seek((e.currentTarget.valueAsNumber * duration()) / 1000)
				}
			/>
			<span>{elapsed(duration() * 1000)}</span>
		</div>
	)
}

export function Viewer(props: {
	desk: Desk
	list: Item[]
	selected: Item
	choose: (item: Item) => void
	close: () => void
}) {
	const [compare, setCompare] = createSignal(false)
	const canCompare = () =>
		props.list.length > 1 &&
		props.list.every(
			(i) =>
				i.media?.type.startsWith('image/') ||
				i.media?.type.startsWith('video/'),
		)
	const mark = (item: Item) => props.desk.find(target(item))?.verdict
	let stage!: HTMLDivElement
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
				if (
					e.target instanceof HTMLInputElement ||
					e.metaKey ||
					e.altKey ||
					e.ctrlKey
				)
					return
				const key = e.key.toLowerCase()
				if (key === 'c' && canCompare()) setCompare(!compare())
				if ((key === 'p' || key === 'x') && !e.repeat)
					props.desk.toggle(
						target(props.selected),
						key === 'p' ? 'pick' : 'drop',
					)
				if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
					e.preventDefault()
					move(e.key === 'ArrowLeft' ? -1 : 1)
				}
			}}
		>
			<div class="look">
				<div ref={stage} class="stage">
					<div class={{ view: true, compare: compare() }}>
						<Show
							when={compare()}
							fallback={
								<>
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
													<div class="focusMedia">
														<img src={file(m().hash)} alt={step().prompt} />
														<Wax
															id={step().id}
															mark={mark(props.selected)}
															w={510}
															h={345}
														/>
													</div>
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
								</>
							}
						>
							<For each={props.list} keyed={false}>
								{(item, i) => (
									<button
										class="pair"
										aria-current={position() === i ? 'true' : 'false'}
										onClick={() => props.choose(item())}
									>
										<Show
											when={item().media?.type.startsWith('image/')}
											fallback={
												<video
													src={file(item().media!.hash)}
													muted
													playsinline
													preload="metadata"
												/>
											}
										>
											<img
												src={file(item().media!.hash)}
												alt={item().step.prompt}
											/>
										</Show>
										<Wax id={String(i)} mark={mark(item())} w={210} h={145} />
									</button>
								)}
							</For>
						</Show>
					</div>
					<Show
						when={
							compare() &&
							props.list.some((item) => item.media?.type.startsWith('video/'))
						}
					>
						<Playback count={props.list.length} stage={() => stage} />
					</Show>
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
										<Wax id={String(i)} mark={mark(item())} w={72} h={46} />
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
					<Show when={canCompare()}>
						<Button
							variant="secondary"
							size="compact"
							label={
								compare()
									? t('单张查看', 'Single view')
									: t('并排比较', 'Side by side')
							}
							onClick={() => setCompare(!compare())}
						/>
					</Show>
					<h2>{step().title}</h2>
					<Show when={props.desk.error()}>
						<p role="alert">{props.desk.error()}</p>
					</Show>
					<Actions
						desk={props.desk}
						step={step()}
						target={target(props.selected)}
						large
					/>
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
