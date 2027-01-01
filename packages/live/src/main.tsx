import { Lightbox, LightboxTrigger } from '@celados/glaze/primitives/lightbox'
import { themes } from '@celados/glaze/tokens/themes.stylex'
import { render } from '@solidjs/web'
import * as stylex from '@stylexjs/stylex'
import {
	createMemo,
	createSignal,
	For,
	lazy,
	Loading,
	Match,
	onSettled,
	Show,
	Switch,
} from 'solid-js'

import type { Snapshot, Step } from './protocol.ts'
import type { Script as Panel } from './script.tsx'

import { Asset, preview } from './asset.tsx'
import { cards, target, kind, type CardItem } from './assets.ts'
import { Badge, poster } from './badge.tsx'
import { commonTitle, candidateCount } from './choices.ts'
import { createDesk, type Desk } from './desk.ts'
import { description, layout, cardLabel } from './layout.ts'
import { Actions, Handover, dropped } from './review.tsx'
import { Scroll } from './scroll.tsx'
import { Rough, Wax } from './wax.tsx'
import { elapsed, generation, model, price, t, usd, zh } from './words.ts'

import './viewer.css'
import '@stylexjs/stylex/sheet.css'
import './board.css'
import './review.css'

// Fetched as soon as the board is up, so that opening a picture never waits.
const Viewer = lazy(async () => ({
	default: (await import('./viewer.tsx')).Viewer,
}))

const styles = stylex.create({
	notice: {
		margin: '0 32px 12px',
		color: 'var(--soft)',
		fontSize: 13,
		marginInline: { default: 32, '@media (max-width: 760px)': 16 },
	},
	retry: { padding: 24, color: 'var(--soft)' },
})
const calm = matchMedia('(prefers-reduced-motion: reduce)')
const box = (b: { x: number; y: number; w: number; h: number }) => ({
	transform: `translate(${b.x}px,${b.y}px)`,
	width: b.w + 'px',
	'--h': b.h + 'px',
})
const hide = t('收起脚本', 'Hide script')
const reading = t('看脚本', 'View script')

function summary(page: Snapshot) {
	const plan = page.command === 'plan'
	const done = page.steps.filter((s) => s.state === 'done').length
	const failed = page.steps.filter((s) => s.state === 'failed').length
	const unknown = page.steps.filter((s) => s.state === 'unknown').length
	const left = page.steps.length - done - failed - unknown
	const spent = page.steps.reduce((n, s) => n + (s.cost ?? 0), 0)
	const paid = page.steps.filter(
		(s) => !s.reused && (s.state !== 'failed' || s.mayCharge),
	)
	const estimate = paid.reduce((n, s) => n + (s.cost ?? s.quote ?? 0), 0)
	const total =
		usd(estimate) +
		(paid.some((s) => s.cost === null && s.quote === null)
			? t(' + 未报价', ' + unpriced')
			: '')
	const status =
		page.status === 'killed' || page.status === 'interrupted'
			? t('运行中断', 'Interrupted')
			: page.status === 'budget'
				? t('已达预算上限', 'Budget reached')
				: page.status === 'error'
					? t('运行出错', 'Script failed')
					: plan
						? t(`${left} 项待生成`, `${left} planned`)
						: unknown
							? t('没收到回执', 'Receipt missing')
							: left
								? t(`还有 ${left} 项`, `${left} remaining`)
								: page.status === 'running'
									? t('运行中', 'Running')
									: t('全部结束', 'Finished')
	const detail =
		(plan
			? t('，还没花钱', ', nothing spent')
			: t(`，已出 ${done} 项`, `, ${done} ready`)) +
		(failed ? t(`，${failed} 项失败`, `, ${failed} failed`) : '')
	return {
		status,
		detail,
		money: plan ? t('约 ', '≈ ') + total : t('已花 ', 'Spent ') + usd(spent),
		limit:
			(!plan && left
				? t('预计共 ', 'Estimated ') + total + t('，', ', ')
				: '') +
			t('上限 ', 'Limit ') +
			usd(page.budget),
	}
}

function Card(props: {
	desk: Desk
	w: number
	h: number
	step: Step
	group: Step[]
	now: number
	item: CardItem
}) {
	const s = () => props.step
	const mark = () => target(s(), props.item.index)
	const label = () => cardLabel(s(), props.group)
	const ordinal = () =>
		props.group.flatMap(cards).findIndex((c) => c.id === props.item.id) + 1
	const media = () => preview(props.item.candidate)
	const [playing, setPlaying] = createSignal(false)
	const [duration, setDuration] = createSignal(0)
	let surface!: HTMLDivElement
	const message = () =>
		s().state === 'unknown'
			? t(
					'没收到回执。可能已扣费，Pica 不会自动重发',
					'Receipt missing. You may have been charged. Pica will not resend automatically.',
				)
			: (s().message ?? (description(s(), props.group) || s().prompt))
	return (
		<>
			<div class="frame">
				<Show
					when={s().state === 'done'}
					fallback={
						<div class="blank">
							<Show
								when={['failed', 'unknown', 'trouble'].includes(s().state)}
								fallback={<p title={s().prompt}>{message()}</p>}
							>
								<Scroll class="reason">
									<p>{message()}</p>
								</Scroll>
							</Show>
							<div class="now">
								<Switch>
									<Match when={s().state === 'waiting'}>
										{t('等上一步', 'Waiting for input')}
									</Match>
									<Match when={s().state === 'failed'}>
										{t('失败', 'Failed')}
									</Match>
									<Match
										when={s().state === 'running' || s().state === 'trouble'}
									>
										<b>{elapsed(props.now - (s().started ?? props.now))}</b>
										<Show when={s().typical !== null}>
											<span>
												{t('通常 ', 'Usually ')}
												{elapsed(s().typical!)}
											</span>
										</Show>
										<Show when={s().state === 'trouble'}>
											{t('读取有障碍', 'Read delayed')}
										</Show>
									</Match>
								</Switch>
							</div>
						</div>
					}
				>
					<div class="surface" ref={surface}>
						<LightboxTrigger
							class="open"
							itemId={props.item.id}
							aria-label={
								t('查看大图', 'Open result') +
								' · ' +
								(s().title || s().prompt) +
								' ' +
								ordinal() +
								(label() ? ' · ' + label()!.slice(0, 50) : '')
							}
							onClick={() => surface.querySelector('audio')?.pause()}
						>
							{(state) => (
								<div class="tile" ref={state.morphRef}>
									<Asset
										media={media()}
										poster={poster(props.item)}
										text={s().text}
										onSound={(playing, seconds) => {
											setPlaying(playing)
											setDuration(seconds)
										}}
									/>
									<Badge item={props.item} />
								</div>
							)}
						</LightboxTrigger>
						<Show when={kind(media()) === 'audio'}>
							<button
								class="audition"
								aria-label={
									playing() ? t('暂停', 'Pause') : t('试听', 'Listen')
								}
								onClick={() => {
									const clip = surface.querySelector('audio')
									if (clip?.paused) void clip.play().catch(() => {})
									else clip?.pause()
								}}
							>
								{playing() ? 'Ⅱ' : '▶'}　{elapsed(duration() * 1000)}
							</button>
						</Show>
					</div>
				</Show>
				<Wax
					id={s().id}
					mark={props.desk.find(mark())?.verdict}
					w={props.w}
					h={props.h}
				/>
			</div>
			<Show when={s().state === 'done' && label()}>
				{(label) => (
					<p class="candidateName" title={label()}>
						{label()}
					</p>
				)}
			</Show>
			<div class="cap">
				<Show when={props.group.some((other) => other.model !== s().model)}>
					<span class="m" title={s().model}>
						{model(s())}
					</span>
				</Show>
				<span class="c" title={s().reason ?? price(s())}>
					{price(s())}
				</span>
				<Show when={s().state === 'done' && generation(s())}>
					<span class="c t">{generation(s())}</span>
				</Show>
			</div>
			<Actions
				candidate={candidateCount(props.group) >= 2}
				desk={props.desk}
				step={s()}
				target={mark()}
			/>
		</>
	)
}
function Board(props: { page: Snapshot }) {
	const desk = createDesk(() => props.page)
	const [script, setScript] = createSignal(false)
	/** Loaded on first use, then kept so that it can slide out. */
	const [panel, setPanel] = createSignal<typeof Panel>()
	async function openScript() {
		const { Script } = await import('./script.tsx')
		setPanel(() => Script)
		setScript(true)
	}
	/** The panel is in the top layer: it steps aside for the large view. */
	const [viewing, setViewing] = createSignal(false)
	const [focus, setFocus] = createSignal<number | null>(null)
	let leaving: ReturnType<typeof setTimeout> | undefined
	/** Lets go a moment late: crossing the gap to the next one must not flash. */
	function highlight(statement: number | null) {
		clearTimeout(leaving)
		if (statement === null) leaving = setTimeout(() => setFocus(null), 120)
		else setFocus(statement)
	}
	const dim = (statement: number | null) =>
		script() && focus() !== null && focus() !== statement
	function point(statement: number | null) {
		if (!script()) return
		highlight(statement)
		if (statement !== null) {
			document
				.querySelector('.script [data-statement="' + statement + '"]')
				?.scrollIntoView({
					block: 'nearest',
					behavior: calm.matches ? 'instant' : 'smooth',
				})
		}
	}
	const heading = (steps: Step[]) =>
		props.page.source[steps[0]!.statement ?? -1]?.title ??
		commonTitle(steps) ??
		(steps.length > 1
			? t(steps.length + ' 张候选', steps.length + ' candidates')
			: model(steps[0]!))
	const closeScript = () => {
		clearTimeout(leaving)
		setFocus(null)
		setScript(false)
	}
	const [now, setNow] = createSignal(Date.now())
	const [room, setRoom] = createSignal(innerWidth - 64)
	const graph = createMemo(() => layout(props.page, room()))
	const facts = createMemo(() => summary(props.page))
	let board!: HTMLElement, main!: HTMLElement
	onSettled(() => {
		// The page itself does not scroll, so the keys need somewhere to go.
		board.focus({ preventScroll: true })
		let resize = 0
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(resize)
			resize = requestAnimationFrame(() =>
				setRoom(
					board.clientWidth -
						2 * parseFloat(getComputedStyle(main).paddingLeft),
				),
			)
		})
		observer.observe(board)
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => {
			cancelAnimationFrame(resize)
			observer.disconnect()
			clearInterval(timer)
			clearTimeout(leaving)
		}
	})
	return (
		<div class={{ live: true, coding: script() }}>
			<Rough />
			<Scroll
				class="board"
				sideways
				label={t('画布', 'Board')}
				viewport={(el) => {
					board = el
					el.tabIndex = -1
				}}
			>
				<header class="page">
					<div>
						<h1>{props.page.name}</h1>
						<p class="status" aria-live="polite">
							<b>{facts().status}</b>
							{facts().detail}
							<button
								aria-expanded={script() ? 'true' : 'false'}
								onClick={() => (script() ? closeScript() : void openScript())}
							>
								{script() ? hide : reading}
							</button>
							<Show when={props.page.latest}>
								{(id) => (
									<a href={'../' + id() + '/'}>
										{t('有更新的一版', 'A newer version exists')} →
									</a>
								)}
							</Show>
						</p>
					</div>
					<div class="money">
						<strong>{facts().money}</strong>
						<span>{facts().limit}</span>
						<Show when={dropped(props.page)}>
							<span>{dropped(props.page)}</span>
						</Show>
					</div>
				</header>
				<Show when={props.page.stopped}>
					{(stop) => (
						<p {...stylex.props(styles.notice)}>
							{t(
								`计划停在${stop().line ? '第 ' + stop().line + ' 行' : '第 ' + stop().step + ' 步'}，后面的步骤运行后才出现。`,
								`Plan stopped at ${stop().line ? 'line ' + stop().line : 'step ' + stop().step}. Later steps appear when the script runs.`,
							)}
						</p>
					)}
				</Show>
				<Lightbox
					morphTo="active"
					onOpenChange={setViewing}
					viewTransition={!calm.matches}
					awaitImageDecode={false}
					scrollTriggerIntoView={[
						{ type: 'onChange', behavior: 'instant' },
						{ type: 'onOpenComplete', behavior: 'instant' },
					]}
				>
					<main ref={main}>
						<div
							id="flow"
							style={{
								width: graph().width + 'px',
								height: graph().height + 'px',
							}}
						>
							<svg id="edges" aria-hidden="true">
								<For each={graph().edges} keyed={(e) => e.id}>
									{(e) => (
										<path
											class={{
												live: e().live,
												dim: dim(e().statement),
												lit: focus() !== null && focus() === e().statement,
											}}
											d={e().d}
										/>
									)}
								</For>
							</svg>
							<For each={props.page.inputs} keyed={(i) => i.id}>
								{(i) => (
									<div class="input" style={box(graph().boxes.get(i().id)!)}>
										<Show when={i().media}>
											<div class="pin">
												<Asset media={i().media} small />
											</div>
										</Show>
										<span title={i().name}>{i().name}</span>
									</div>
								)}
							</For>
							<For each={graph().groups} keyed={(g) => g.id}>
								{(group) => (
									<>
										<div
											class={{
												head: true,
												new: true,
												dim: dim(group().steps[0]!.statement),
											}}
											onPointerEnter={() => point(group().steps[0]!.statement)}
											onPointerLeave={() => point(null)}
											style={box(graph().headings.get(group().id)!)}
										>
											<b title={heading(group().steps)}>
												{heading(group().steps)}
											</b>
											<Show
												when={group().steps.every(
													(s) => s.model === group().steps[0]!.model,
												)}
											>
												<span class="sub" title={group().steps[0]!.model}>
													{model(group().steps[0]!)}
												</span>
											</Show>
										</div>
										<For
											each={group().steps.flatMap(cards)}
											keyed={(item) => item.id}
										>
											{(item) => {
												const s = () => item().step
												return (
													<article
														data-s={s().state}
														data-mark={
															desk.find(target(s(), item().index))?.verdict
														}
														class={{
															shot: true,
															new: true,
															fresh: true,
															dim: dim(s().statement),
														}}
														onPointerEnter={() => point(s().statement)}
														onPointerLeave={() => point(null)}
														onFocusIn={() => point(s().statement)}
														onFocusOut={() => point(null)}
														style={box(graph().boxes.get(item().id)!)}
													>
														<Card
															desk={desk}
															w={graph().boxes.get(item().id)!.w}
															h={graph().boxes.get(item().id)!.h}
															step={s()}
															group={group().steps}
															now={now()}
															item={item()}
														/>
													</article>
												)
											}}
										</For>
									</>
								)}
							</For>
						</div>
					</main>
					<Loading
						fallback={
							<Show when={viewing()}>
								<p role="status" class="opening">
									{t('正在打开…', 'Opening…')}
								</p>
							</Show>
						}
					>
						<Viewer desk={desk} groups={graph().groups} />
					</Loading>
				</Lightbox>
			</Scroll>
			<Show when={panel()} keyed>
				{(Script) => (
					<Script
						page={props.page}
						open={script() && !viewing()}
						focus={focus()}
						onFocus={highlight}
						onClose={closeScript}
					/>
				)}
			</Show>
			<Handover desk={desk} />
		</div>
	)
}

function App() {
	const [page, update] = createSignal<Snapshot | null>(null)
	const [offline, setOffline] = createSignal(false)
	onSettled(() => {
		const onlyOne = (event: Event) => {
			const clip = event.target
			if (!(clip instanceof HTMLMediaElement) || clip.muted || clip.paused)
				return
			for (const other of document.querySelectorAll<HTMLMediaElement>(
				'audio,video',
			))
				if (other !== clip && !other.muted && !other.paused) other.pause()
		}
		document.addEventListener('play', onlyOne, true)
		document.addEventListener('volumechange', onlyOne, true)
		const stream = new EventSource('events')
		stream.onmessage = (e) => {
			const next: Snapshot = JSON.parse(e.data)
			document.title = next.name + ' · Pica'
			update(next)
			setOffline(false)
		}
		stream.onerror = () => setOffline(true)
		return () => {
			stream.close()
			document.removeEventListener('play', onlyOne, true)
			document.removeEventListener('volumechange', onlyOne, true)
		}
	})
	return (
		<>
			<Show when={offline()}>
				<p {...stylex.props(styles.retry)}>
					{t(
						'连接中断，正在重连。可用 pica live 重新打开。',
						'Reconnecting. Use pica live to reopen this page.',
					)}
				</p>
			</Show>
			<Show when={page()}>{(p) => <Board page={p()} />}</Show>
		</>
	)
}
document.documentElement.className = stylex.props(...themes.system).class ?? ''
document.documentElement.lang = zh ? 'zh-CN' : 'en'
render(() => <App />, document.getElementById('root')!)
