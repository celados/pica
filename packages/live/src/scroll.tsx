import type { JSX } from '@solidjs/web'

import {
	ScrollArea,
	ScrollAreaContent,
	ScrollAreaCorner,
	ScrollAreaScrollbar,
	ScrollAreaViewport,
} from '@celados/glaze/scroll-area'
import * as stylex from '@stylexjs/stylex'
import { omit, Show } from 'solid-js'

const styles = stylex.create({
	// A column, so that a root with only a `max-height` still scrolls.
	root: { display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 },
	viewport: { flexGrow: 1, minHeight: 0, height: 'auto' },
	fill: {
		display: 'grid',
		minHeight: '100%',
		gridTemplateColumns: 'minmax(0, 1fr)',
	},
})

/**
 * Every region of the page that can overflow. `class` goes on the frame, which
 * needs a size; `viewport` receives the element that scrolls. Content wraps to
 * the width unless `sideways` lets it grow past it, and `fill` stretches short
 * content to the frame's height.
 */
export function Scroll(
	props: Omit<JSX.HTMLAttributes<HTMLDivElement>, 'ref' | 'children'> & {
		label?: string
		sideways?: boolean
		fill?: boolean
		viewport?: (el: HTMLElement) => void
		children: JSX.Element
	},
) {
	const frame = omit(
		props,
		'label',
		'sideways',
		'fill',
		'viewport',
		'children',
		'style',
	)
	return (
		<ScrollArea {...frame} styles={styles.root}>
			<ScrollAreaViewport
				ref={(el: HTMLElement) => props.viewport?.(el)}
				role={props.label ? 'region' : undefined}
				aria-label={props.label}
				styles={styles.viewport}
			>
				<ScrollAreaContent styles={props.fill && styles.fill}>
					{props.children}
				</ScrollAreaContent>
			</ScrollAreaViewport>
			<ScrollAreaScrollbar />
			<Show when={props.sideways}>
				<ScrollAreaScrollbar orientation="horizontal" />
				<ScrollAreaCorner />
			</Show>
		</ScrollArea>
	)
}
