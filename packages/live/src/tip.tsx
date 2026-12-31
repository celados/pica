import type { JSX } from '@solidjs/web'

import { Tooltip, TooltipContent, TooltipTrigger } from '@celados/glaze/tooltip'

export type Press = {
	label: string
	shortcut?: string
	pressed?: boolean
	run: () => void
}

/** A button that says what it does, and by which key, when pointed at. */
export function Tip(
	props: Press & {
		render: (
			trigger: JSX.ButtonHTMLAttributes<HTMLButtonElement>,
		) => JSX.Element
	},
) {
	return (
		<Tooltip shortcut={props.shortcut} delay={350}>
			<TooltipTrigger
				aria-label={props.label}
				aria-keyshortcuts={props.shortcut}
				aria-pressed={
					props.pressed === undefined
						? undefined
						: props.pressed
							? 'true'
							: 'false'
				}
				onClick={() => props.run()}
				render={props.render}
			/>
			<TooltipContent>{props.label}</TooltipContent>
		</Tooltip>
	)
}
