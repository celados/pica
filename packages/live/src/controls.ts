import { createSignal, onCleanup } from 'solid-js'

import { synchronize } from './playback.ts'

export const calm = matchMedia('(prefers-reduced-motion: reduce)')
export const initialPose = () => ({
	yaw: -0.32,
	pitch: 0.22,
	zoom: 1,
	x: 0,
	y: 0,
	spin: calm.matches ? 0 : performance.now(),
	mode: 'material',
	clip: 0,
	animate: !calm.matches,
})
export type ModelInfo = { faces: number; clips: string[] }
export type Pose = ReturnType<typeof initialPose>
type SessionState = {
	pose: Pose
	view: { zoom: number; x: number; y: number }
	loop: boolean
	muted: boolean
	position: {
		time: number
		playing: boolean
		length: number
	}
}
export function controls(resume?: SessionState) {
	const [fit, measure] = createSignal(1)
	const [pose, setPose] = createSignal(resume?.pose ?? initialPose())
	const [view, move] = createSignal(resume?.view ?? { zoom: 1, x: 0, y: 0 })
	let position = resume?.position ?? { playing: false, time: 0, length: 0 }
	const [time, update] = createSignal(position)
	const [info, describe] = createSignal<ModelInfo>({ faces: 0, clips: [] })
	const [loop, repeat] = createSignal(resume?.loop ?? true)
	const [muted, mute] = createSignal(resume?.muted ?? true)
	function turn(patch: Partial<Pose>) {
		setPose((p) => ({
			...p,
			yaw: p.yaw + (p.spin ? (performance.now() - p.spin) / 12000 : 0),
			spin: 0,
			...patch,
		}))
	}
	function pan(x: number, y: number, zoom = view().zoom) {
		const edge = Math.max(0, (zoom - 1) / 2)
		const bound = (n: number) => Math.max(-edge, Math.min(edge, n))
		move({ zoom, x: bound(x), y: bound(y) })
	}
	function zoom(factor: number, model: boolean) {
		const limit = (n: number) =>
			Math.max(
				model ? 0.35 : Math.min(1, 1 / fit()),
				Math.min(model ? 6 : Math.max(16, 1 / fit()), n),
			)
		if (model) {
			if (factor) turn({ zoom: limit(pose().zoom * factor) })
			else {
				const { yaw, pitch, x, y, zoom } = initialPose()
				turn({ yaw, pitch, x, y, zoom })
			}
		} else {
			const v = view()
			const zoom = factor ? limit(v.zoom * factor) : 1
			pan((v.x * zoom) / v.zoom, (v.y * zoom) / v.zoom, zoom)
		}
	}
	const clips = new Set<HTMLMediaElement>()
	let playback: ReturnType<typeof synchronize> | undefined
	function refresh() {
		const before = position
		playback?.dispose()
		playback = synchronize(
			[...clips],
			(playing, time, length) => {
				position = { playing, time, length }
				update(position)
			},
			false,
			loop,
		)
		const video = [...clips][0] instanceof HTMLVideoElement
		if (clips.size)
			playback.seek(
				before.time,
				before.playing || (!before.length && video && !calm.matches),
			)
	}
	function connect(clip: HTMLMediaElement) {
		clips.add(clip)
		refresh()
		return () => {
			if (clips.delete(clip)) refresh()
		}
	}
	onCleanup(() => {
		clips.clear()
		playback?.dispose()
	})
	function seek(seconds: number, resume = false) {
		playback?.seek(Math.max(0, seconds), resume)
	}
	function toggle() {
		playback?.toggle()
	}
	return {
		snapshot: (): SessionState => ({
			pose: pose(),
			view: view(),
			position,
			muted: muted(),
			loop: loop(),
		}),
		fit,
		measure,
		connect,
		seek,
		toggle,
		pose,
		turn,
		view,
		pan,
		zoom,
		time,
		loop,
		repeat,
		muted,
		mute,
		info,
		describe,
	}
}
export type Controls = ReturnType<typeof controls>
