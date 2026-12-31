import { Button } from '@celados/glaze/button'
import { Field, FieldControl } from '@celados/glaze/field'
import { Popover, PopoverContent, PopoverTrigger } from '@celados/glaze/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@celados/glaze/tooltip'
import { type JSX } from '@solidjs/web'
import * as stylex from '@stylexjs/stylex'
import { createSignal } from 'solid-js'

import { t } from './words.ts'

const styles = stylex.create({
	panel: {
		width: { default: null, ':is([data-presentation="popover"])': 300 },
	},
	foot: {
		display: 'flex',
		alignItems: 'center',
		justifyContent: 'space-between',
		gap: 8,
		marginTop: 8,
		fontSize: 12,
		color: 'var(--soft)',
	},
})

/** The note button and the box it opens, next to what the note is about. */
export function NoteBox(props: {
	label: string
	shortcut?: string
	value: string
	save: (value: string) => void
	children: JSX.Element
}) {
	const [open, setOpen] = createSignal(false)
	const [home, setHome] = createSignal<Element | null>(null)
	let input: HTMLTextAreaElement | undefined
	/** Every way out keeps the text, except Escape. */
	function close(keep: boolean) {
		if (keep && input) props.save(input.value.trim())
		setOpen(false)
	}
	return (
		<Popover
			presentation="auto"
			open={open()}
			onOpenChange={(next, details) =>
				next ? setOpen(true) : close(details.reason !== 'escape-key')
			}
		>
			<Tooltip shortcut={props.shortcut} delay={350}>
				<TooltipTrigger
					aria-label={props.label}
					aria-keyshortcuts={props.shortcut}
					render={(tip) => (
						<PopoverTrigger
							{...tip}
							render={(trigger) => (
								<button
									{...trigger}
									ref={(element) =>
										queueMicrotask(() =>
											setHome(element.closest('.shot, .decide')),
										)
									}
									class="note"
								>
									{props.children}
								</button>
							)}
						/>
					)}
				/>
				<TooltipContent>{props.label}</TooltipContent>
			</Tooltip>
			<PopoverContent
				aria-label={props.label}
				align="start"
				// In the row of buttons it would count towards their width (WebKit).
				container={home()}
				styles={styles.panel}
			>
				<Field>
					<FieldControl
						render={(control) => (
							<textarea
								{...(control as JSX.TextareaHTMLAttributes<HTMLTextAreaElement>)}
								ref={(element) => {
									input = element
									element.value = props.value
								}}
							/>
						)}
						aria-label={props.label}
						maxlength={2000}
						placeholder={t('哪里要改，怎么改', 'What to change, and how')}
						onKeyDown={(e: KeyboardEvent) => {
							if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return
							e.preventDefault()
							close(true)
						}}
					/>
				</Field>
				<div {...stylex.props(styles.foot)}>
					<span>{t('Shift + Enter 换行', 'Shift + Enter for a new line')}</span>
					<Button
						size="compact"
						variant="secondary"
						label={t('保存', 'Save')}
						onClick={() => close(true)}
					/>
				</div>
			</PopoverContent>
		</Popover>
	)
}
