import { Button } from '@celados/glaze/button'
import {
	LightboxPortal,
	LightboxBackdrop,
	LightboxContent,
	LightboxSlide,
	LightboxSlides,
	LightboxClose,
	LightboxItem,
	LightboxNext,
	LightboxPrevious,
	useLightboxContext,
} from '@celados/glaze/primitives/lightbox'
import {
	SegmentedControl,
	SegmentedControlItem,
} from '@celados/glaze/segmented-control'
import {
	createMemo,
	createSignal,
	createEffect,
	For,
	Show,
	onSettled,
	lazy,
	Loading,
} from 'solid-js'

import type { Step, Output } from './protocol.ts'

import { Asset, Download, preview } from './asset.tsx'
import {
	cards,
	format,
	gltf,
	kind,
	primary,
	target,
	type CardItem,
} from './assets.ts'
import { controls, type Controls } from './controls.ts'
import { Actions, type Desk } from './review.tsx'
import { Wax } from './wax.tsx'
import { elapsed, file, model, price, t } from './words.ts'

import './viewer.css'

const Formats = lazy(async () => ({
	default: (await import('./formats.tsx')).Formats,
}))
type Item = CardItem & { group: string }
type Props = { desk: Desk; groups: { id: string; steps: Step[] }[] }
export function poster(item: CardItem) {
	if (kind(primary(item.candidate)) !== 'model') return
	const image = (f: Output) =>
		kind(f) === 'image' &&
		!/(?:texture|base_color|normal_map|roughness|metallic)/iu.test(f.pointer)
	return (
		item.candidate?.attachments.find(image) ?? item.step.attachments.find(image)
	)
}
function Source(props: { media: Output }) {
	const [source, show] = createSignal('')
	const [copied, copy] = createSignal(false)
	onSettled(() => {
		const stop = new AbortController()
		void fetch(file(props.media.hash), { signal: stop.signal })
			.then((r) => r.text())
			.then((text) => {
				if (!stop.signal.aborted) show(text)
			})
			.catch(() => {})
		return () => stop.abort()
	})
	return (
		<Show when={source()}>
			<details>
				<summary>{t('SVG 源码', 'SVG source')}</summary>
				<Button
					size="compact"
					variant="secondary"
					label={copied() ? t('已复制', 'Copied') : t('复制', 'Copy')}
					onClick={() =>
						void navigator.clipboard.writeText(source()).then(() => copy(true))
					}
				/>
				<pre>{source()}</pre>
			</details>
		</Show>
	)
}
function Details(props: { item: Item; media: Output | null; version: number }) {
	const step = () => props.item.step
	const attachments = () => [
		...(props.item.candidate?.attachments ?? []),
		...step().attachments,
	]
	return (
		<aside class="details" data-ramka-no-pull="">
			<h2>{step().title || model(step())}</h2>
			<Show when={step().prompt && step().prompt !== step().title}>
				<p>{step().prompt}</p>
			</Show>
			<dl>
				<dt>{t('模型', 'Model')}</dt>
				<dd>{step().model}</dd>
				<For each={Object.entries(step().parameters)} keyed={(e) => e[0]}>
					{(entry) => (
						<>
							<dt>{entry()[0]}</dt>
							<dd>{entry()[1]}</dd>
						</>
					)}
				</For>
			</dl>
			<Show when={props.item.candidate?.versions[props.version]?.formats}>
				{(formats) => (
					<Show
						when={formats().length > 1}
						fallback={
							<Download media={formats()[0]} name={formats()[0].pointer} />
						}
					>
						<Loading fallback={<Download media={formats()[0]} />}>
							<Formats files={formats()} />
						</Loading>
					</Show>
				)}
			</Show>
			<Show
				when={props.media && format(props.media) === 'SVG' && props.media.hash}
				keyed
			>
				{(_hash) => <Source media={props.media!} />}
			</Show>
			<Show when={attachments().length}>
				<h3>{t('附件', 'Attachments')}</h3>
				<For each={attachments()} keyed={(m) => m.hash}>
					{(m) => (
						<div>
							<span>{m().pointer}</span>
							<Download media={m()} name={m().pointer} />
						</div>
					)}
				</For>
			</Show>
			<Show when={step().text}>
				<pre>{step().text}</pre>
			</Show>
		</aside>
	)
}
function Transport(props: { c: Controls; video: boolean; frame: number }) {
	const time = () => props.c.time()
	return (
		<div class="transport" data-ramka-no-pull="">
			<Button
				variant="ghost"
				size="compact"
				label={time().playing ? t('暂停', 'Pause') : t('播放', 'Play')}
				onClick={() => props.c.toggle()}
			/>
			<time>{elapsed(time().time * 1000)}</time>
			<input
				type="range"
				min="0"
				max="1000"
				aria-label={t('进度', 'Position')}
				value={(1000 * time().time) / (time().length || 1)}
				onInput={(e) =>
					props.c.seek(
						(e.currentTarget.valueAsNumber * time().length) / 1000,
						time().playing,
					)
				}
			/>
			<time>{elapsed(time().length * 1000)}</time>
			<Show when={props.video}>
				<Button
					variant="ghost"
					size="compact"
					label="‹"
					aria-label={t('上一帧', 'Previous frame')}
					onClick={() => props.c.seek(time().time - props.frame)}
				/>
				<Button
					variant="ghost"
					size="compact"
					label="›"
					aria-label={t('下一帧', 'Next frame')}
					onClick={() => props.c.seek(time().time + props.frame)}
				/>
				<Button
					variant="ghost"
					size="compact"
					label={props.c.muted() ? t('有声', 'Unmute') : t('静音', 'Mute')}
					onClick={() => props.c.mute(!props.c.muted())}
				/>
			</Show>
			<Button
				variant={props.c.loop() ? 'secondary' : 'ghost'}
				size="compact"
				aria-pressed={props.c.loop() ? 'true' : 'false'}
				label={t('循环', 'Loop')}
				onClick={() => props.c.repeat(!props.c.loop())}
			/>
		</div>
	)
}
function Toolbar(props: { c: Controls; model: boolean }) {
	const zoom = () => (props.model ? props.c.pose().zoom : props.c.view().zoom)
	const info = () => props.c.info()
	function pixel() {
		const img = document.querySelector<HTMLImageElement>(
			'.pair[aria-current=true] img,[data-ramka-item][data-active] img',
		)
		if (img?.naturalWidth && img.clientWidth)
			props.c.pan(0, 0, img.naturalWidth / img.clientWidth)
	}
	return (
		<>
			<Show when={props.model}>
				<SegmentedControl
					size="compact"
					value={props.c.pose().mode}
					aria-label={t('显示方式', 'Shading')}
					onValueChange={(mode) => {
						if (mode) props.c.turn({ mode })
					}}
				>
					<SegmentedControlItem
						value="material"
						label={t('材质', 'Material')}
					/>
					<SegmentedControlItem value="clay" label={t('素模', 'Clay')} />
					<SegmentedControlItem value="wire" label={t('线框', 'Wire')} />
				</SegmentedControl>
				<Show when={info().clips.length}>
					<Show when={info().clips.length > 1}>
						<select
							value={props.c.pose().clip}
							onChange={(e) =>
								props.c.turn({ clip: Number(e.currentTarget.value) })
							}
							aria-label={t('动画', 'Animation')}
						>
							<For each={info().clips}>
								{(name, i) => <option value={i()}>{name}</option>}
							</For>
						</select>
					</Show>
					<Button
						variant="ghost"
						size="compact"
						label={
							props.c.pose().animate ? t('暂停', 'Pause') : t('动画', 'Animate')
						}
						onClick={() => props.c.turn({ animate: !props.c.pose().animate })}
					/>
				</Show>
			</Show>
			<Button
				variant="ghost"
				size="compact"
				label="−"
				aria-label={t('缩小', 'Zoom out')}
				onClick={() => props.c.zoom(0.8, props.model)}
			/>
			<Button
				variant="ghost"
				size="compact"
				label={Math.round(zoom() * 100) + '%'}
				aria-label={t('重置缩放', 'Reset zoom')}
				onClick={() => props.c.zoom(0, props.model)}
			/>
			<Button
				variant="ghost"
				size="compact"
				label="+"
				aria-label={t('放大', 'Zoom in')}
				onClick={() => props.c.zoom(1.25, props.model)}
			/>
			<Show when={!props.model}>
				<Button
					variant="ghost"
					size="compact"
					label="1:1"
					aria-label={t('原始像素', 'Actual pixels')}
					onClick={pixel}
				/>
			</Show>
		</>
	)
}
function Gallery(props: { desk: Desk; list: Item[] }) {
	const box = useLightboxContext()
	const item = () => props.list[box.activeIndex()] ?? props.list[0]!
	const step = () => item().step
	const group = createMemo(() =>
		props.list.filter((i) => i.group === item().group),
	)
	const [compare, setCompare] = createSignal(false)
	const [details, setDetails] = createSignal(
		localStorage.getItem('pica-details') === 'open',
	)
	const [versions, setVersions] = createSignal<Record<string, number>>({})
	const version = (i: Item) => versions()[i.id] ?? 0
	const media = (i: Item) => preview(i.candidate, version(i))
	const type = createMemo(() => kind(media(item())))
	const canCompare = () =>
		group().length > 1 &&
		type() !== 'other' &&
		group().every(
			(i) =>
				kind(media(i)) === type() && (type() !== 'model' || gltf(media(i)!)),
		)
	const comparing = createMemo(() => compare() && canCompare())
	const key = createMemo(() =>
		comparing()
			? item().group +
				'/' +
				group()
					.map((i) => version(i))
					.join(':')
			: item().id + '/' + version(item()),
	)
	let resume: ReturnType<Controls['snapshot']> | undefined
	const session = createMemo(() => {
		key()
		return controls(resume)
	})
	function toggleCompare() {
		resume = session().snapshot()
		setCompare(!comparing())
		queueMicrotask(() => {
			resume = undefined
		})
	}
	const mark = (i: Item) => props.desk.find(target(i.step, i.index))?.verdict
	const playable = () => type() === 'audio' || type() === 'video'
	const frame = () => 1 / (media(item())?.fps || 30)
	const modelView = () => type() === 'model'
	const zoomable = () => type() === 'image' || modelView()
	const title = (i: Item) => i.step.title || model(i.step)
	const pick = (i: Item) => {
		if (i.group !== item().group) setCompare(false)
		box.navigate(props.list.indexOf(i), 'button')
	}
	function inspect() {
		localStorage.setItem('pica-details', details() ? 'closed' : 'open')
		setDetails(!details())
	}
	function shortcut(e: KeyboardEvent) {
		if (
			e.defaultPrevented ||
			e.ctrlKey ||
			e.altKey ||
			e.metaKey ||
			e.isComposing ||
			(e.target instanceof HTMLInputElement &&
				(e.target.type !== 'range' || e.key.startsWith('Arrow'))) ||
			e.target instanceof HTMLSelectElement
		)
			return
		const key = e.key.toLowerCase(),
			c = session()
		if (key === 'escape') {
			if (comparing()) toggleCompare()
			else if (c.view().zoom !== 1 || c.pose().zoom !== 1)
				c.zoom(0, modelView())
			else return
		} else if (key === 'i') inspect()
		else if (key === 'n')
			document.querySelector<HTMLButtonElement>('.decide .note')?.click()
		else if ((key === 'p' || key === 'x') && !e.repeat)
			props.desk.toggle(
				target(step(), item().index),
				key === 'p' ? 'pick' : 'drop',
			)
		else if (key === 'c' && canCompare()) toggleCompare()
		else if (
			key === ' ' &&
			playable() &&
			(!(e.target instanceof HTMLButtonElement) || !!e.target.closest('.strip'))
		)
			c.toggle()
		else if ((key === ',' || key === '.') && type() === 'video')
			c.seek(c.time().time + (key === '.' ? 1 : -1) * frame())
		else if (['+', '=', '-', '0'].includes(key) && zoomable())
			c.zoom(key === '0' ? 0 : key === '-' ? 0.8 : 1.25, modelView())
		else if (key.startsWith('arrow') && c.view().zoom > 1) {
			const v = c.view()
			c.pan(
				v.x + (key === 'arrowleft' ? 0.06 : key === 'arrowright' ? -0.06 : 0),
				v.y + (key === 'arrowup' ? 0.06 : key === 'arrowdown' ? -0.06 : 0),
			)
		} else if (comparing() && (key === 'arrowleft' || key === 'arrowright')) {
			const list = group()
			pick(
				list[
					(list.indexOf(item()) +
						list.length +
						(key === 'arrowleft' ? -1 : 1)) %
						list.length
				]!,
			)
		} else return
		e.preventDefault()
	}
	let strip!: HTMLElement
	createEffect(box.activeIndex, (n) => {
		const button = strip?.children[n]
		if (button instanceof HTMLElement)
			strip.scrollLeft =
				button.offsetLeft - (strip.clientWidth - button.clientWidth) / 2
	})
	return (
		<LightboxContent
			aria-label={t('查看', 'View')}
			class="gallery"
			onKeyDown={shortcut}
		>
			<header class="tools">
				<b>
					{title(item())}{' '}
					<small>
						{group().indexOf(item()) + 1} / {group().length}
					</small>
				</b>
				<div class="settings">
					<Show when={(item().candidate?.versions.length ?? 0) > 1}>
						<SegmentedControl
							size="compact"
							overflow="scroll"
							aria-label={t('版本', 'Version')}
							value={String(version(item()))}
							onValueChange={(v) =>
								setVersions({ ...versions(), [item().id]: Number(v) })
							}
						>
							<For each={item().candidate?.versions} keyed={false}>
								{(v, index) => (
									<SegmentedControlItem
										value={String(index)}
										label={v().label}
									/>
								)}
							</For>
						</SegmentedControl>
					</Show>
					<Show
						when={zoomable() && (!modelView() || session().info().faces > 0)}
					>
						<div class="adjustments">
							<Toolbar c={session()} model={modelView()} />
						</div>
					</Show>
				</div>
				<Show when={canCompare()}>
					<Button
						size="compact"
						variant={comparing() ? 'secondary' : 'ghost'}
						label={
							comparing() ? t('退出比较', 'Single view') : t('比较', 'Compare')
						}
						onClick={toggleCompare}
					/>
				</Show>
				<Button
					size="compact"
					variant={details() ? 'secondary' : 'ghost'}
					label={t('详情', 'Details')}
					onClick={inspect}
				/>
				<LightboxClose aria-label={t('关闭', 'Close')}>×</LightboxClose>
			</header>
			<div class={{ workspace: true, expanded: details() }}>
				<div class="stage">
					<div class="viewport">
						<LightboxSlides
							style={{
								'--first': String(media(props.list[0]!)?.ratio ?? 1.65),
								'--last': String(media(props.list.at(-1)!)?.ratio ?? 1.65),
							}}
							class={comparing() ? 'slides concealed' : 'slides'}
							preload={1}
							aria-label={t('结果', 'Results')}
						>
							<For each={props.list} keyed={(i) => i.id}>
								{(i, n) => (
									<LightboxSlide
										class="slide"
										style={{ '--ratio': String(media(i())?.ratio ?? 1.65) }}
									>
										<LightboxItem itemId={i().id} index={n()}>
											{(state) => (
												<div
													ref={state.morphRef}
													class="large"
													style={{
														'--ratio': String(media(i())?.ratio ?? 1.65),
													}}
												>
													<Show when={!comparing()}>
														<Show
															when={
																state.active || kind(media(i())) === 'image'
															}
															fallback={
																<Asset
																	media={media(i())}
																	poster={poster(i())}
																	small
																	text={i().step.text}
																/>
															}
														>
															<Asset
																media={media(i())}
																controls={state.active ? session() : undefined}
																selected={state.active}
																text={i().step.text}
																scope={i().candidate?.scope}
															/>
														</Show>
														<Wax id={i().id} mark={mark(i())} w={760} h={480} />
													</Show>
												</div>
											)}
										</LightboxItem>
									</LightboxSlide>
								)}
							</For>
						</LightboxSlides>
						<Show
							when={comparing()}
							fallback={
								<Show when={props.list.length > 1}>
									<LightboxPrevious
										class="prev"
										aria-label={t('上一个', 'Previous')}
									>
										‹
									</LightboxPrevious>
									<LightboxNext class="next" aria-label={t('下一个', 'Next')}>
										›
									</LightboxNext>
								</Show>
							}
						>
							<div
								class={{ comparison: true, tracks: type() === 'audio' }}
								data-ramka-no-pull=""
							>
								<For each={group()} keyed={(i) => i.id}>
									{(i, n) => (
										<div
											class="pair"
											aria-current={item().id === i().id ? 'true' : 'false'}
											onPointerDown={() => pick(i())}
										>
											<div
												class="pairMedia"
												style={{ '--ratio': String(media(i())?.ratio ?? 1.65) }}
											>
												<Asset
													media={media(i())}
													controls={session()}
													selected={item().id === i().id}
													text={i().step.text}
													scope={i().candidate?.scope}
												/>
												<Wax id={i().id} mark={mark(i())} w={380} h={240} />
											</div>
											<button onClick={() => pick(i())}>
												{n() + 1}　{title(i())}
												{type() === 'audio' && item().id === i().id
													? t(' · 正在听', ' · Listening')
													: ''}
											</button>
										</div>
									)}
								</For>
							</div>
						</Show>
					</div>
					<div class="bottom">
						<Show when={playable()}>
							<Transport
								frame={frame()}
								video={type() === 'video'}
								c={session()}
							/>
						</Show>
						<p class="caption">
							{step().title || step().prompt.slice(0, 60)}{' '}
							<span>
								{price(step())}
								{step().ended && step().started
									? ' · ' + elapsed(step().ended! - step().started!)
									: ''}
								{modelView() && session().info().faces
									? ' · ' +
										session().info().faces.toLocaleString() +
										t(' 面', ' faces')
									: ''}
							</span>
						</p>
						<div class="decide">
							<Actions
								desk={props.desk}
								step={step()}
								target={target(step(), item().index)}
								large
							/>
							<Show when={props.desk.error()}>
								<p role="alert">{props.desk.error()}</p>
							</Show>
						</div>
						<Show when={props.list.length > 1}>
							<nav class="strip" ref={strip} data-ramka-no-pull="">
								<For each={props.list} keyed={(i) => i.id}>
									{(i, n) => (
										<button
											class={{
												boundary:
													n() > 0 &&
													props.list[n() - 1]?.step.id !== i().step.id,
											}}
											aria-label={title(i()) + ' ' + (n() + 1)}
											aria-current={i().id === item().id ? 'true' : 'false'}
											onClick={() => pick(i())}
										>
											<Asset
												media={preview(i().candidate)}
												poster={poster(i())}
												small
												text={i().step.text}
											/>
											<Wax id={i().id} mark={mark(i())} w={60} h={40} />
										</button>
									)}
								</For>
							</nav>
						</Show>
					</div>
				</div>
				<Show when={details()}>
					<Details
						item={item()}
						media={media(item())}
						version={version(item())}
					/>
				</Show>
			</div>
		</LightboxContent>
	)
}

export function Viewer(props: Props) {
	const list = createMemo<Item[]>((prev) => {
		const next = props.groups.flatMap((g) =>
			g.steps
				.filter((s) => s.state === 'done')
				.flatMap(cards)
				.map((i) => ({ ...i, group: g.id })),
		)
		const remaining = new Map(next.map((i) => [i.id, i]))
		const kept = (prev ?? []).flatMap((i) => {
			const current = remaining.get(i.id)
			remaining.delete(i.id)
			return current ? [current] : []
		})
		return [...kept, ...remaining.values()]
	})
	return (
		<LightboxPortal>
			<LightboxBackdrop class="scrim" />
			<Gallery desk={props.desk} list={list()} />
		</LightboxPortal>
	)
}
