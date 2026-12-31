import { Button } from '@celados/glaze/button'
import { IconRotateCcw, IconX } from '@celados/glaze/icons'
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
	LightboxThumbnail,
	LightboxThumbnailStrip,
	LightboxThumbnailStripTrack,
	useLightboxContext,
} from '@celados/glaze/primitives/lightbox'
import {
	SegmentedControl,
	SegmentedControlItem,
} from '@celados/glaze/segmented-control'
import { isRecord } from '@celados/pica-core/pointer'
import {
	createMemo,
	createSignal,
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
import { description } from './layout.ts'
import { pager } from './pager.ts'
import { Actions, type Desk } from './review.tsx'
import { Scroll } from './scroll.tsx'
import { Wax } from './wax.tsx'
import { file, model, price, t, generation } from './words.ts'

import './viewer.css'

const Transport = lazy(async () => ({
	default: (await import('./transport.tsx')).Transport,
}))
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
function fields(text: string) {
	try {
		const value: unknown = JSON.parse(text)
		if (isRecord(value)) {
			const entries = Object.entries(value)
			if (entries.length && entries.every(([, v]) => typeof v !== 'object'))
				return entries.map(([key, v]) => ({ key, value: String(v) }))
		}
	} catch {
		/* Plain text is already presented on the stage. */
	}
	return null
}
function Details(props: { item: Item; media: Output | null; version: number }) {
	const step = () => props.item.step
	const extra = createMemo(() => fields(step().text ?? ''))
	const attachments = () => [
		...(props.item.candidate?.attachments ?? []),
		...step().attachments,
	]
	return (
		<Scroll class="details" label={t('详情', 'Details')} data-ramka-no-pull="">
			<div class="fields">
				<Show when={step().prompt}>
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
					when={
						props.media && format(props.media) === 'SVG' && props.media.hash
					}
					keyed
				>
					{(_hash) => <Source media={props.media!} />}
				</Show>
				<Show when={attachments().length}>
					<h3>{t('附件', 'Attachments')}</h3>
					<For each={attachments()} keyed={(m) => m.hash}>
						{(m) => (
							<div class="attachment">
								<Show when={kind(m()) === 'image'}>
									<img loading="lazy" src={file(m().hash)} alt="" />
								</Show>
								<div>
									<span>{m().pointer.slice(1)}</span>
									<Download media={m()} name={m().pointer} />
								</div>
							</div>
						)}
					</For>
				</Show>
				<Show
					when={
						step().text &&
						(props.media ||
							step().text?.startsWith('{') ||
							step().text?.startsWith('['))
					}
				>
					<Show when={extra()} fallback={<pre>{step().text}</pre>}>
						<For each={extra()} keyed={(f) => f.key}>
							{(f) => (
								<div>
									<span>{f().key}</span>
									<p>{f().value}</p>
								</div>
							)}
						</For>
					</Show>
				</Show>
			</div>
		</Scroll>
	)
}
function Toolbar(props: { c: Controls; model: boolean }) {
	const info = () => props.c.info()
	const scale = () => props.c.fit() * props.c.view().zoom
	const native = () => Math.abs(scale() - 1) < 0.0001
	const action = () =>
		native() ? t('适合窗口', 'Fit to window') : t('原始大小', 'Actual pixels')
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
			<Show
				when={props.model}
				fallback={
					<Button
						variant="ghost"
						size="compact"
						title={action()}
						aria-label={action()}
						label={Math.round(scale() * 100) + '%'}
						onClick={() => props.c.pan(0, 0, native() ? 1 : 1 / props.c.fit())}
					/>
				}
			>
				<Button
					variant="ghost"
					size="compact"
					leadingIcon={IconRotateCcw}
					aria-label={t('复位', 'Reset view')}
					title={t('复位 · 0', 'Reset view · 0')}
					onClick={() => props.c.zoom(0, true)}
				/>
			</Show>
			<Button
				variant="ghost"
				size="compact"
				label="+"
				aria-label={t('放大', 'Zoom in')}
				onClick={() => props.c.zoom(1.25, props.model)}
			/>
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
	const siblings = createMemo(() => group().map((i) => i.step))
	const diff = (i: Item) => description(i.step, siblings())
	const boundary = (n: number) =>
		n > 0 && props.list[n - 1]?.group !== props.list[n]?.group
	/** The group being compared: turning to another one leaves the comparison. */
	const [compare, setCompare] = createSignal<string | null>(null)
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
	const comparing = createMemo(() => compare() === item().group && canCompare())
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
		setCompare(comparing() ? null : item().group)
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
	const pick = (i: Item) => box.navigate(props.list.indexOf(i), 'button')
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
			e.target instanceof HTMLSelectElement ||
			e.target instanceof HTMLTextAreaElement
		)
			return
		const key = e.key.toLowerCase(),
			c = session()
		if (key === 'escape') {
			// Innermost first: leaving a comparison while zoomed would carry the zoom
			// along, and the arrow keys would then pan instead of turning the page.
			if (c.view().zoom !== 1 || c.pose().zoom !== 1) c.zoom(0, modelView())
			else if (comparing()) toggleCompare()
			else return
		} else if (key === 'i') inspect()
		else if (key === 'n')
			document
				.querySelector<HTMLButtonElement>(
					comparing() ? '.pair[aria-current=true] .note' : '.bottom .note',
				)
				?.click()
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
		else if (key === 'm' && type() === 'video' && !e.repeat) c.mute(!c.muted())
		else if (key === 'l' && playable() && !e.repeat) c.repeat(!c.loop())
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
	const pages = pager()
	let drift = 0
	/**
	 * The one owner of the wheel: scrolling turns the page, pinching zooms, and
	 * whatever is zoomed in or longer than the screen scrolls first.
	 */
	function wheel(e: WheelEvent) {
		// Glaze reads a trackpad moving vertically as pull to close. Here it turns
		// the page, as a mouse wheel does.
		e.stopPropagation()
		const at = e.target
		if (!(at instanceof Element) || !at.closest('.stage')) return
		// A note being written belongs to this page.
		if (document.querySelector('.note[aria-expanded="true"]')) return
		const c = session(),
			unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? innerHeight : 1,
			dx = e.deltaX * unit,
			dy = e.deltaY * unit
		// Browsers report a trackpad pinch as a wheel with Ctrl held.
		if (e.ctrlKey || e.metaKey) {
			e.preventDefault()
			if (zoomable())
				c.zoom(Math.exp(-Math.max(-30, Math.min(30, dy)) * 0.01), modelView())
			return
		}
		const surface = at.closest('.picture, canvas')
		if (surface && modelView() && c.pose().zoom > 1) {
			e.preventDefault()
			pages.hold(dy, e.timeStamp)
			const p = c.pose()
			c.turn({
				x: p.x - (dx * 0.005) / p.zoom,
				y: p.y + (dy * 0.005) / p.zoom,
			})
			return
		}
		if (surface && !modelView() && c.view().zoom > 1) {
			e.preventDefault()
			pages.hold(dy, e.timeStamp)
			const v = c.view()
			c.pan(v.x - dx / surface.clientWidth, v.y - dy / surface.clientHeight)
			return
		}
		for (
			let el: Element | null = at;
			el && !el.matches('.viewport, .stage');
			el = el.parentElement
		) {
			const room =
				dy > 0 ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop
			if (
				Math.abs(dy) > Math.abs(dx) &&
				room > 1 &&
				/auto|scroll/u.test(getComputedStyle(el).overflowY)
			) {
				pages.hold(dy, e.timeStamp)
				return
			}
		}
		if (at.closest('.strip') && Math.abs(dx) > Math.abs(dy)) {
			// The strip has nothing to scroll: it follows the fingers one
			// thumbnail at a time, and the row glides under the frame.
			e.preventDefault()
			pages.hold(dy, e.timeStamp)
			if (dx * drift < 0) drift = 0
			drift += dx
			const steps = Math.trunc(drift / 66)
			drift -= steps * 66
			const last = props.list.length - 1
			const to = props.list.indexOf(item()) + steps
			const next = props.list[Math.max(0, Math.min(last, to))]
			if (steps && next) pick(next)
			return
		}
		const step = pages.turn(dx, dy, e.timeStamp)
		if (step === undefined) return
		e.preventDefault()
		if (!step) return
		const list = comparing() ? group() : props.list
		const next = list[list.indexOf(item()) + step]
		if (next) pick(next)
	}
	return (
		<LightboxContent
			aria-label={t('查看', 'View')}
			class="gallery"
			ref={(el: HTMLElement) =>
				el.addEventListener('wheel', wheel, { capture: true, passive: false })
			}
			onKeyDown={shortcut}
		>
			<header class="tools">
				<b>
					{title(item())}{' '}
					<Show when={group().length > 1}>
						<small>
							{group().indexOf(item()) + 1} / {group().length}
						</small>
					</Show>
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
				<LightboxClose aria-label={t('关闭', 'Close')}>
					<IconX />
				</LightboxClose>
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
										class={boundary(n()) ? 'slide boundary' : 'slide'}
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
							<div class="comparison" data-ramka-no-pull="">
								<Scroll class="all" fill>
									<div class={{ pairs: true, tracks: type() === 'audio' }}>
										<For each={group()} keyed={(i) => i.id}>
											{(i, n) => (
												<div
													class="pair"
													aria-current={item().id === i().id ? 'true' : 'false'}
													onPointerDown={() => pick(i())}
													onFocusIn={() => {
														if (item().id !== i().id) pick(i())
													}}
												>
													<div
														class="pairMedia"
														style={{
															'--ratio': String(media(i())?.ratio ?? 1.65),
														}}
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
													<button
														class="pairLabel"
														onClick={() => pick(i())}
														title={diff(i())}
													>
														<b>{n() + 1}</b>
														<Show when={diff(i())}>
															<span>{diff(i())}</span>
														</Show>
														<Show when={type() === 'audio'}>
															{item().id === i().id
																? t('正在听', 'Listening')
																: t('切换试听', 'Listen')}
														</Show>
													</button>
													<div class="decide">
														<Actions
															desk={props.desk}
															step={i().step}
															target={target(i().step, i().index)}
															large
															candidate
														/>
													</div>
												</div>
											)}
										</For>
									</div>
								</Scroll>
							</div>
						</Show>
					</div>
					<div class="bottom">
						<Show when={playable()}>
							<Loading fallback={<div class="transport" />}>
								<Transport
									frame={frame()}
									video={type() === 'video'}
									c={session()}
								/>
							</Loading>
						</Show>
						<Show when={!comparing()}>
							<p class="caption">
								<Show when={diff(item())}>
									<span title={diff(item())}>{diff(item())}</span>
								</Show>
								<small>
									{[
										price(step()),
										generation(step()),
										modelView() && session().info().faces
											? session().info().faces.toLocaleString() +
												t(' 面', ' faces')
											: '',
									]
										.filter(Boolean)
										.join(' · ')}
								</small>
							</p>
							<div class="decide">
								<Actions
									desk={props.desk}
									step={step()}
									target={target(step(), item().index)}
									large
									candidate={group().length > 1}
								/>
							</div>
						</Show>
						<Show when={props.desk.error()}>
							<p role="alert">{props.desk.error()}</p>
						</Show>
						<Show when={props.list.length > 1}>
							<LightboxThumbnailStrip class="strip" data-ramka-no-pull="">
								<LightboxThumbnailStripTrack
									class="track"
									aria-label={t('全部结果', 'All results')}
								>
									<For each={props.list} keyed={(i) => i.id}>
										{(i, n) => (
											<LightboxThumbnail
												index={n()}
												class={boundary(n()) ? 'thumb boundary' : 'thumb'}
												aria-label={title(i()) + ' ' + (n() + 1)}
											>
												<Asset
													media={preview(i().candidate)}
													poster={poster(i())}
													small
													text={i().step.text}
												/>
												<Badge item={i()} />
												<Wax id={i().id} mark={mark(i())} w={60} h={40} />
											</LightboxThumbnail>
										)}
									</For>
								</LightboxThumbnailStripTrack>
								<span class="current" aria-hidden="true" />
							</LightboxThumbnailStrip>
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
