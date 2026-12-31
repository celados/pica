import {
	IconCircle,
	IconCircleCheck,
	IconMessageSquare,
	IconMessageSquareText,
	IconX,
} from '@celados/glaze/icons'
import {
	createSignal,
	For,
	lazy,
	Loading,
	Show,
	Match,
	Switch,
	onSettled,
} from 'solid-js'

import type { Edit, Mark, Snapshot, Step } from './protocol.ts'
import type { Press } from './tip.tsx'

import { primary } from './assets.ts'
import { unpicked } from './choices.ts'
import { groupsOf } from './layout.ts'
import { Scroll } from './scroll.tsx'
import { t, usd, file, model } from './words.ts'

type Target = Pick<Mark, 'seq' | 'pointer'>
export type Desk = ReturnType<typeof createDesk>
const at = (a: Target, b: Target) => a.seq === b.seq && a.pointer === b.pointer
export function createDesk(page: () => Snapshot) {
	const [error, fail] = createSignal('')
	const pending: Edit[] = []
	const revision = () => page().review?.revision ?? 0
	const marks = () => page().review?.marks ?? []
	const find = (target: Target) =>
		pending.findLast(
			(e): e is Edit & Mark => e.kind === 'mark' && at(e, target),
		) ?? marks().find((m) => at(m, target))
	const editable = () =>
		!page().reviewOn &&
		!page().review?.handedAt &&
		['running', 'done'].includes(page().status)
	// A note blur and the following click are one sequence. Keep the revision
	// seen at the first edit, never rebase a queued change onto another tab.
	async function send(edit: Edit) {
		const sending = pending.length > 0
		pending.push(edit)
		if (sending) return
		let version = revision()
		fail('')
		try {
			while (pending.length) {
				const response = await fetch('review', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ ...pending[0], revision: version }),
				})
				if (!response.ok) {
					fail(
						response.status === 409
							? t('页面已更新，请核对后重试', 'Page changed. Check and retry.')
							: t('未保存，请重试', 'Not saved. Try again.'),
					)
					break
				}
				version++
				pending.shift()
			}
		} catch {
			fail(t('未保存，请检查连接', 'Not saved. Check your connection.'))
		} finally {
			pending.length = 0
		}
	}
	function change(
		target: Target,
		patch: Partial<Pick<Mark, 'verdict' | 'note'>>,
	) {
		if (!editable()) return
		const old = find(target)
		void send({
			kind: 'mark',
			...target,
			verdict: old?.verdict ?? null,
			note: old?.note ?? null,
			...patch,
		})
	}
	function toggle(target: Target, value: 'pick' | 'drop') {
		change(target, { verdict: find(target)?.verdict === value ? null : value })
	}
	return { page, editable, marks, find, send, error, toggle, change }
}

export function dropped(page: Snapshot) {
	if (page.command !== 'plan') return ''
	const steps = page.steps.filter(
		(s) =>
			!s.reused &&
			page.review?.marks.some(
				(m) =>
					m.seq === Number(s.id) && m.verdict === 'drop' && m.pointer === null,
			),
	)
	if (!steps.length) return ''
	return (
		t('划掉的报价合计 ', 'Dropped quotes total ') +
		usd(steps.reduce((n, s) => n + (s.quote ?? 0), 0)) +
		(steps.some((s) => s.quote === null) ? t(' + 未报价', ' + unpriced') : '')
	)
}
const pick = t('选中', 'Pick'),
	drop = t('划掉', 'Drop'),
	note = t('意见', 'Note')
function Note(props: { value: string; save: (value: string) => void }) {
	let input!: HTMLInputElement
	onSettled(() => {
		input.focus()
		input.select()
	})
	return (
		<div class="say">
			<input
				ref={input}
				aria-label={note}
				value={props.value}
				maxlength={500}
				placeholder={t('写一句意见', 'Leave a note')}
				onKeyDown={(e) => {
					if (e.isComposing) return
					if (e.key === 'Escape') {
						e.preventDefault()
						e.stopPropagation()
						input.value = props.value
						input.blur()
					}
					if (e.key === 'Enter') input.blur()
				}}
				onBlur={() => props.save(input.value.trim())}
			/>
		</div>
	)
}
// Not in the first load: a button works without its tooltip.
const Tip = lazy(async () => ({ default: (await import('./tip.tsx')).Tip }))
/** An icon and a word; where there is no room for the word, the tooltip has it. */
function Action(
	props: Press & {
		kind: 'pick' | 'drop' | 'note'
		face: string
		icon: typeof IconX
	},
) {
	const inside = () => (
		<>
			<props.icon size={16} aria-hidden="true" />
			<span class="word">{props.face}</span>
		</>
	)
	return (
		<Loading
			fallback={
				<button
					class={props.kind}
					aria-label={props.label}
					aria-pressed={
						props.pressed === undefined
							? undefined
							: props.pressed
								? 'true'
								: 'false'
					}
					onClick={() => props.run()}
				>
					{inside()}
				</button>
			}
		>
			<Tip
				label={props.label}
				shortcut={props.shortcut}
				pressed={props.pressed}
				run={props.run}
				render={(trigger) => (
					<button {...trigger} class={props.kind}>
						{inside()}
					</button>
				)}
			/>
		</Loading>
	)
}
export function Actions(props: {
	desk: Desk
	step: Step
	target: Target
	large?: boolean
	candidate?: boolean
}) {
	const [writing, write] = createSignal(false)
	const mark = () => props.desk.find(props.target)
	const picked = () => mark()?.verdict === 'pick'
	const can = () =>
		props.desk.editable() &&
		['planned', 'done', 'failed'].includes(props.step.state)
	const earlier = () =>
		props.desk.page().earlier.find((m) => at(m, props.target))
	const previous = () => {
		const m = earlier()
		return !m
			? ''
			: t('上次', 'Previously ') +
					(m.verdict === 'pick'
						? t('选中', 'picked')
						: m.verdict === 'drop'
							? t('划掉', 'dropped')
							: note) +
					(m.note ? ' · ' + m.note : '')
	}
	const details = () => {
		const children =
			props.large || props.target.pointer !== null
				? []
				: props.desk
						.marks()
						.filter((m) => m.seq === props.target.seq && m.pointer !== null)
		return [
			props.large && !can() && mark()?.verdict
				? mark()?.verdict === 'pick'
					? pick
					: drop
				: '',
			mark()?.note,
			children.length
				? t(children.length + ' 张有标记', children.length + ' marked')
				: '',
			previous(),
		]
			.filter(Boolean)
			.join(' · ')
	}
	return (
		<>
			<Show when={can()}>
				<div class={{ act: true, candidate: props.candidate ?? false }}>
					<Show when={props.step.state === 'done'}>
						<Action
							kind="pick"
							label={picked() ? t('取消选中', 'Unpick') : pick}
							face={picked() ? t('已选中', 'Picked') : pick}
							shortcut={props.large ? 'P' : undefined}
							icon={picked() ? IconCircleCheck : IconCircle}
							pressed={picked()}
							run={() => props.desk.toggle(props.target, 'pick')}
						/>
					</Show>
					<Show when={props.step.state !== 'failed'}>
						<Action
							kind="drop"
							label={
								mark()?.verdict === 'drop' ? t('取消划掉', 'Undrop') : drop
							}
							face={drop}
							shortcut={props.large ? 'X' : undefined}
							icon={IconX}
							pressed={mark()?.verdict === 'drop'}
							run={() => props.desk.toggle(props.target, 'drop')}
						/>
					</Show>
					<Action
						kind="note"
						label={note}
						face={note}
						shortcut={props.large ? 'N' : undefined}
						icon={mark()?.note ? IconMessageSquareText : IconMessageSquare}
						run={() => write(true)}
					/>
				</div>
			</Show>
			<Show
				when={writing() && can()}
				fallback={
					<Show when={details()}>
						<p title={details()} class="said">
							{details()}
						</p>
					</Show>
				}
			>
				<Note
					value={mark()?.note ?? ''}
					save={(value) => {
						write(false)
						if (value !== (mark()?.note ?? ''))
							props.desk.change(props.target, { note: value || null })
					}}
				/>
			</Show>
		</>
	)
}

export function Handover(props: { desk: Desk }) {
	const [open, expand] = createSignal(false)
	const page = () => props.desk.page()
	const marks = () => props.desk.marks()
	const ready = () => page().status === 'done'
	const plan = () => page().command === 'plan'
	const counts = () => {
		const yes = marks().filter((m) => m.verdict === 'pick').length
		const no = marks().filter((m) => m.verdict === 'drop').length
		const notes = marks().filter((m) => m.note).length
		return [
			yes && t('选中 ' + yes, yes + ' picked'),
			no && t('划掉 ' + no, no + ' dropped'),
			notes && t('意见 ' + notes, notes + (notes === 1 ? ' note' : ' notes')),
		]
			.filter(Boolean)
			.join(t('，', ', '))
	}
	const owner = () => page().reviewOn
	const label = () =>
		page().review?.takenAt
			? t('已交给 Agent', 'Collected by Agent')
			: page().review?.handedAt
				? t('已保存，Agent 下次来取', 'Saved for Agent to collect')
				: counts() || missing() || t('没有修改', 'No changes')
	const missing = () => {
		const groups = groupsOf(page().steps)
			.map((g) => unpicked(g.steps, marks()))
			.filter(Boolean)
		if (!groups.length) return ''
		return groups.length === 1
			? t(
					groups[0] + ' 张候选还没选',
					'No pick among ' + groups[0] + ' candidates',
				)
			: t(
					groups.length + ' 组候选还没选',
					groups.length + ' groups without a pick',
				)
	}
	const hint = () =>
		!props.desk.editable()
			? [counts(), missing()].filter(Boolean).join(' · ')
			: missing() && marks().length
				? missing()
				: !marks().length
					? plan()
						? t('看过没问题就开始', 'Ready to generate?')
						: t('不挑也可以，交给 Agent 决定', 'You can let Agent choose')
					: open()
						? t('收起', 'Collapse')
						: t('看看 Agent 会收到什么', 'See what Agent will receive')
	return (
		<>
			<Show when={props.desk.error()}>
				<p role="alert" class="saveError">
					{props.desk.error()}
				</p>
			</Show>
			<Show when={ready() || marks().length || owner()}>
				<section class="hand">
					<Show when={open() && marks().length}>
						<Scroll class="marks">
							<ul>
								<For each={marks()}>
									{(m) => {
										const step = page().steps.find(
											(s) => Number(s.id) === m.seq,
										)!
										const media = step.outputs
											.map(primary)
											.find(
												(o) => m.pointer === null || o?.pointer === m.pointer,
											)
										return (
											<li>
												<Show
													when={media?.type.startsWith('image/')}
													fallback={<i />}
												>
													<img src={file(media!.hash)} alt="" />
												</Show>
												<div>
													{m.verdict === 'pick'
														? pick
														: m.verdict === 'drop'
															? drop
															: note}{' '}
													{step.title || step.prompt}{' '}
													<span>
														{model(step)} {m.pointer}
													</span>
													<p>{m.note}</p>
												</div>
											</li>
										)
									}}
								</For>
							</ul>
						</Scroll>
					</Show>
					<div class="bar" aria-live="polite">
						<Show
							when={!owner()}
							fallback={
								<a href={'../' + owner() + '/'}>
									{t(
										'相同内容已有审阅，接着看',
										'Continue the existing review for this version',
									)}{' '}
									→
								</a>
							}
						>
							<Show
								when={marks().length}
								fallback={
									<div class="sum">
										{label()}
										<small>{hint()}</small>
									</div>
								}
							>
								<button
									class="sum"
									aria-expanded={open() ? 'true' : 'false'}
									onClick={() => expand(!open())}
								>
									{label()}
									<small>{hint()}</small>
								</button>
							</Show>
							<Switch>
								<Match
									when={page().review?.handedAt && !page().review?.takenAt}
								>
									<button
										class="go"
										onClick={() => void props.desk.send({ kind: 'withdraw' })}
									>
										{t('撤回', 'Take back')}
									</button>
								</Match>
								<Match when={ready() && props.desk.editable()}>
									<button
										class="go"
										onClick={() => void props.desk.send({ kind: 'hand' })}
									>
										{marks().length
											? t('交给 Agent', 'Send to Agent')
											: plan()
												? t('可以，开始生成', 'OK, generate')
												: t('可以，继续', 'OK, continue')}
									</button>
								</Match>
								<Match when={!ready()}>
									<small>
										{page().status === 'running'
											? t('结束后可交回', 'Send when finished')
											: t('记录未完成，请重跑', 'Incomplete. Run again.')}
									</small>
								</Match>
							</Switch>
						</Show>
					</div>
				</section>
			</Show>
		</>
	)
}
