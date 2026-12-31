import { Button } from '@celados/glaze/button'
import {
	Drawer,
	DrawerClose,
	DrawerContent,
	DrawerDescription,
	DrawerTitle,
} from '@celados/glaze/drawer'
import { IconX } from '@celados/glaze/icons'
import { brand } from '@celados/glaze/tokens.stylex'
import { info, success, warning } from '@celados/glaze/tokens/status.stylex'
import * as stylex from '@stylexjs/stylex'
import { createEffect, createMemo, For, untrack } from 'solid-js'

import type { Snapshot } from './protocol.ts'

import { highlight } from './highlight.ts'
import { Scroll } from './scroll.tsx'
import { t } from './words.ts'

type Props = {
	page: Snapshot
	open: boolean
	focus: number | null
	onFocus: (statement: number | null) => void
	onClose: () => void
}

const styles = stylex.create({
	sheet: {
		width: { default: 520, '@media (max-width: 760px)': '100%' },
		height: { default: '100%', '@media (max-width: 760px)': '48dvh' },
		padding: 0,
		paddingTop: 0,
		paddingBottom: 0,
		gap: 0,
		'--code-string': success.text,
		'--code-keyword': info.text,
		'--code-constant': warning.text,
		'--code-entity': brand.text,
	},
})

function Code(props: Props) {
	const linked = (i: number) => props.page.steps.some((s) => s.statement === i)
	/** The script as shown: one block per statement, and where each starts. */
	const parts = createMemo(() => {
		const { code, source } = props.page
		if (!source.length) return [{ text: code, at: 0, part: undefined }]
		return source.map((part, i) => {
			const start = i ? source[i - 1]!.end : 0
			const raw = code.slice(start, source[i + 1] ? part.end : undefined)
			const at = start + raw.length - raw.trimStart().length
			return { text: raw.trim(), at, part }
		})
	})
	let root!: HTMLDivElement
	// A script never changes while its page is open, so this paints once.
	createEffect(
		() => props.page.code,
		(code) => {
			const shown = untrack(parts).flatMap(({ at }, i) => {
				const node = root.children[i]?.firstChild
				return node instanceof Text ? [{ node, at }] : []
			})
			return highlight(code, shown)
		},
	)
	return (
		<Scroll
			class="code"
			label={t('脚本', 'Script')}
			// Dragging in the text selects it instead of moving the panel.
			data-drawer-no-drag=""
			onPointerLeave={() => props.onFocus(null)}
		>
			<div ref={root}>
				<For each={parts()} keyed={false}>
					{(p) => (
						<pre
							data-statement={p().part?.index}
							data-line={p().part?.line}
							class={{
								on: !!p().part && props.focus === p().part!.index,
								linked: !!p().part && linked(p().part!.index),
								added: !!p().part?.fresh,
							}}
							onPointerEnter={() => {
								const i = p().part?.index
								props.onFocus(i !== undefined && linked(i) ? i : null)
							}}
						>
							{p().text}
						</pre>
					)}
				</For>
			</div>
		</Scroll>
	)
}

/** Stays beside the board, which remains in use: pointing links the two. */
export function Script(props: Props) {
	return (
		<Drawer
			open={props.open}
			onOpenChange={(open) => {
				if (!open) props.onClose()
			}}
			side={matchMedia('(max-width: 760px)').matches ? 'bottom' : 'right'}
			modal={false}
			closeOnOutsidePress={false}
		>
			<DrawerContent
				class="script"
				styles={styles.sheet}
				finalFocus={() => document.querySelector('.status button')}
			>
				<header>
					<DrawerTitle>{t('脚本', 'Script')}</DrawerTitle>
					<DrawerClose
						render={(close) => (
							<Button
								{...close}
								variant="ghost"
								size="compact"
								leadingIcon={IconX}
								aria-label={t('关闭脚本', 'Close script')}
							/>
						)}
					/>
				</header>
				<DrawerDescription>
					{t(
						'指向语句或图片，查看它们的对应关系。左侧竖线标出这一版新增或改过的语句。',
						'Hover over a statement or image to see its counterpart. A bar marks new or changed statements.',
					)}
				</DrawerDescription>
				<Code {...props} />
			</DrawerContent>
		</Drawer>
	)
}
