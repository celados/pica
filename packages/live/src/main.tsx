import { Button } from '@celados/glaze/button'
import { render } from '@solidjs/web'
import * as stylex from '@stylexjs/stylex'
import {
	createMemo,
	createSignal,
	For,
	Match,
	onSettled,
	Show,
	Switch,
} from 'solid-js'

import type { Snapshot, Step } from './protocol.ts'

import { commonTitle, candidateCount } from './choices.ts'
import { description, layout } from './layout.ts'
import { Actions, createDesk, Handover, dropped, type Desk } from './review.tsx'
import { items, Viewer } from './viewer.tsx'
import { Rough, Wax } from './wax.tsx'
import { elapsed, file, model, price, t, usd, zh } from './words.ts'

import '@stylexjs/stylex/sheet.css'
import './board.css'
import './review.css'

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
const close = t('关闭', 'Close')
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

function Preview(props: { step: Step; open: () => void }) {
	const media = () => props.step.outputs[0]
	const src = () => file(media()!.hash)
	return (
		<button
			class="open"
			onClick={() => props.open()}
			aria-label={t('查看大图', 'Open result') + ' · ' + props.step.prompt}
		>
			<Switch
				fallback={
					<div class="blank">
						<p>{media()?.type ?? props.step.text}</p>
						{media()?.bytes ??
							new TextEncoder().encode(props.step.text ?? '').length}{' '}
						B · {t('打开', 'Open')}
					</div>
				}
			>
				<Match when={media()?.type.startsWith('image/')}>
					<img src={src()} alt={props.step.prompt} />
				</Match>
				<Match when={media()?.type.startsWith('video/')}>
					<video
						src={src()}
						muted
						playsinline
						preload="metadata"
						onLoadedMetadata={(event) => {
							event.currentTarget.currentTime = Math.max(
								0,
								event.currentTarget.duration - 0.05,
							)
						}}
						onPointerEnter={(e) => {
							if (!calm.matches) {
								const v = e.currentTarget
								v.currentTime = 0
								v.loop = true
								void v.play().catch(() => {})
							}
						}}
						onPointerLeave={(e) => {
							const v = e.currentTarget
							v.pause()
							v.currentTime = Math.max(0, v.duration - 0.05)
						}}
					/>
				</Match>
			</Switch>
			<Show when={media()?.type.startsWith('video/')}>
				<span class="count">▶</span>
			</Show>
			<Show when={props.step.outputs.length > 1}>
				<span class="count">× {props.step.outputs.length}</span>
			</Show>
		</button>
	)
}

function Card(props: {
	desk: Desk
	w: number
	h: number
	step: Step
	group: Step[]
	now: number
	open: () => void
}) {
	const s = () => props.step
	const target = () => ({ seq: Number(s().id), pointer: null })
	const message = () =>
		s().state === 'unknown'
			? t(
					'没收到回执。可能已扣费，Pica 不会自动重发',
					'Receipt missing. You may have been charged. Pica will not resend automatically.',
				)
			: (s().message ?? description(s(), props.group))
	return (
		<>
			<div class="frame">
				<Show
					when={s().state === 'done'}
					fallback={
						<div class="blank">
							<p title={s().message ?? s().prompt}>{message()}</p>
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
					<Preview step={s()} open={props.open} />
				</Show>
				<Wax
					id={s().id}
					mark={props.desk.find(target())?.verdict}
					w={props.w}
					h={props.h}
				/>
			</div>
			<Show
				when={props.group.length > 1 && !commonTitle(props.group) && s().title}
			>
				<p class="candidateName" title={s().title ?? ''}>
					{s().title}
				</p>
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
				<Show
					when={s().state === 'done' && !s().reused && s().ended && s().started}
				>
					<span class="c t">{elapsed(s().ended! - s().started!)}</span>
				</Show>
			</div>
			<Actions
				candidate={candidateCount(props.group) >= 2}
				desk={props.desk}
				step={s()}
				target={target()}
			/>
		</>
	)
}
function Board(props: { page: Snapshot }) {
	const desk = createDesk(() => props.page)
	const [script, setScript] = createSignal(false)
	const [focus, highlight] = createSignal<number | null>(null)
	const dim = (statement: number | null) =>
		script() && focus() !== null && focus() !== statement
	function point(statement: number | null) {
		if (!script()) return
		highlight(statement)
		if (statement !== null) {
			const code = document.querySelector<HTMLElement>('.script .code')
			const part = code?.querySelector<HTMLElement>(
				'[data-statement="' + statement + '"]',
			)
			if (
				part &&
				code &&
				(part.offsetTop < code.scrollTop ||
					part.offsetTop + part.offsetHeight >
						code.scrollTop + code.clientHeight)
			)
				code.scrollTo({
					top: part.offsetTop - 16,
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
	const linked = (i: number) => props.page.steps.some((s) => s.statement === i)
	const closeScript = () => {
		highlight(null)
		setScript(false)
	}
	const [now, setNow] = createSignal(Date.now())
	const [room, setRoom] = createSignal(innerWidth - 64)
	const [selected, choose] = createSignal<
		ReturnType<typeof items>[number] | null
	>(null)
	const graph = createMemo(() => layout(props.page, room()))
	const facts = createMemo(() => summary(props.page))
	const list = createMemo(() =>
		items(
			graph().groups.find((g) =>
				g.steps.some((s) => s.id === selected()?.step.id),
			)?.steps ?? [],
		),
	)
	let main!: HTMLElement
	onSettled(() => {
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0]
			if (entry) setRoom(entry.contentRect.width)
		})
		observer.observe(main)
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => {
			observer.disconnect()
			clearInterval(timer)
		}
	})
	return (
		<div class={{ coding: script() }}>
			<Rough />
			<header class="page">
				<div>
					<h1>{props.page.name}</h1>
					<p class="status" aria-live="polite">
						<b>{facts().status}</b>
						{facts().detail}
						<button
							aria-expanded={script() ? 'true' : 'false'}
							onClick={() => (script() ? closeScript() : setScript(true))}
						>
							{script() ? close : reading}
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
			<main ref={main}>
				<div
					id="flow"
					style={{ width: graph().width + 'px', height: graph().height + 'px' }}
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
								<Show when={i().media?.type.startsWith('image/')}>
									<img
										src={file(i().media!.hash)}
										alt=""
										onError={(e) => {
											e.currentTarget.hidden = true
										}}
									/>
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
									<b title={heading(group().steps)}>{heading(group().steps)}</b>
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
								<For each={group().steps} keyed={(s) => s.id}>
									{(s) => (
										<article
											data-s={s().state}
											data-mark={
												desk.find({ seq: Number(s().id), pointer: null })
													?.verdict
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
											style={box(graph().boxes.get(s().id)!)}
										>
											<Card
												desk={desk}
												w={graph().boxes.get(s().id)!.w}
												h={graph().boxes.get(s().id)!.h}
												step={s()}
												group={group().steps}
												now={now()}
												open={() => choose(items([s()])[0]!)}
											/>
										</article>
									)}
								</For>
							</>
						)}
					</For>
				</div>
			</main>
			<Show when={script()}>
				<aside class="script">
					<header>
						<b>{t('脚本', 'Script')}</b>
						<Button
							label={close}
							variant="secondary"
							size="compact"
							onClick={closeScript}
						/>
					</header>
					<p>
						{t(
							'指向语句或图片，查看它们的对应关系。左侧竖线标出这一版新增或改过的语句。',
							'Hover over a statement or image to see its counterpart. A bar marks new or changed statements.',
						)}
					</p>
					<div class="code" onPointerLeave={() => highlight(null)}>
						<Show
							when={props.page.source.length}
							fallback={<pre>{props.page.code}</pre>}
						>
							<For each={props.page.source} keyed={(part) => part.index}>
								{(part) => (
									<pre
										data-statement={part().index}
										data-line={part().line}
										class={{
											on: focus() === part().index,
											linked: linked(part().index),
											added: part().fresh,
										}}
										onPointerEnter={() =>
											highlight(linked(part().index) ? part().index : null)
										}
									>
										{props.page.code
											.slice(
												part().index === 0
													? 0
													: props.page.source[part().index - 1]!.end,
												props.page.source[part().index + 1]
													? part().end
													: undefined,
											)
											.trim()}
									</pre>
								)}
							</For>
						</Show>
					</div>
				</aside>
			</Show>
			<Handover desk={desk} />
			<Show when={selected()}>
				{(item) => (
					<Viewer
						desk={desk}
						list={list()}
						selected={item()}
						choose={choose}
						close={() => choose(null)}
					/>
				)}
			</Show>
		</div>
	)
}

function App() {
	const [page, update] = createSignal<Snapshot | null>(null)
	const [offline, setOffline] = createSignal(false)
	onSettled(() => {
		const stream = new EventSource('events')
		stream.onmessage = (e) => {
			const next: Snapshot = JSON.parse(e.data)
			document.title = next.name + ' · Pica'
			update(next)
			setOffline(false)
		}
		stream.onerror = () => setOffline(true)
		return () => stream.close()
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
document.documentElement.lang = zh ? 'zh-CN' : 'en'
render(() => <App />, document.getElementById('root')!)
