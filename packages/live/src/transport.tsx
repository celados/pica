import {
	IconPlay,
	IconPause,
	IconSkipForward,
	IconVolumeX,
	IconVolume2,
	IconRepeat,
} from '@celados/glaze/icons'
import { button } from '@celados/glaze/stylex/button'
import { Tooltip, TooltipTrigger, TooltipContent } from '@celados/glaze/tooltip'
import { Show } from 'solid-js'

import type { Controls } from './controls.ts'

import { elapsed, t } from './words.ts'

function Tool(props: {
	label: string
	shortcut: string
	icon: typeof IconPlay
	reverse?: boolean
	pressed?: boolean
	run: () => void
}) {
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
				render={(trigger) => (
					<button
						{...trigger}
						{...button({
							size: 'compact',
							variant: props.pressed ? 'secondary' : 'ghost',
							iconOnly: true,
						})}
					>
						<props.icon
							aria-hidden="true"
							size={16}
							style={{ transform: props.reverse ? 'scaleX(-1)' : undefined }}
						/>
					</button>
				)}
			/>
			<TooltipContent>{props.label}</TooltipContent>
		</Tooltip>
	)
}

export function Transport(props: {
	c: Controls
	video: boolean
	frame: number
}) {
	const time = () => props.c.time()
	return (
		<div class="transport" data-ramka-no-pull="">
			<Tool
				label={time().playing ? t('暂停', 'Pause') : t('播放', 'Play')}
				shortcut="Space"
				icon={time().playing ? IconPause : IconPlay}
				run={() => props.c.toggle()}
			/>
			<time>{elapsed(time().time * 1000)}</time>
			<Show when={props.video} fallback={<span aria-hidden="true">/</span>}>
				<input
					type="range"
					min="0"
					max="1000"
					aria-label={t('进度', 'Position')}
					aria-valuetext={elapsed(time().time * 1000)}
					value={(1000 * time().time) / (time().length || 1)}
					onInput={(e) =>
						props.c.seek(
							(e.currentTarget.valueAsNumber * time().length) / 1000,
							time().playing,
						)
					}
				/>
			</Show>
			<time>{elapsed(time().length * 1000)}</time>
			<Show when={props.video}>
				<Tool
					label={t('上一帧', 'Previous frame')}
					shortcut=","
					icon={IconSkipForward}
					reverse
					run={() => props.c.seek(time().time - props.frame)}
				/>
				<Tool
					label={t('下一帧', 'Next frame')}
					shortcut="."
					icon={IconSkipForward}
					run={() => props.c.seek(time().time + props.frame)}
				/>
				<Tool
					label={props.c.muted() ? t('取消静音', 'Unmute') : t('静音', 'Mute')}
					shortcut="M"
					icon={props.c.muted() ? IconVolumeX : IconVolume2}
					run={() => props.c.mute(!props.c.muted())}
				/>
			</Show>
			<Tool
				label={t('循环', 'Loop')}
				shortcut="L"
				icon={IconRepeat}
				pressed={props.c.loop()}
				run={() => props.c.repeat(!props.c.loop())}
			/>
		</div>
	)
}
