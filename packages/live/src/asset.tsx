import {
	createSignal,
	createMemo,
	createEffect,
	Switch,
	Match,
	Show,
	onSettled,
} from 'solid-js'

import type { Media, Candidate } from './protocol.ts'

import { format, kind, gltf } from './assets.ts'
import { calm, initialPose, type Controls, type ModelInfo } from './controls.ts'
import { canDrawWave } from './playback.ts'
import { Prose } from './prose.tsx'
import { file, t, elapsed } from './words.ts'

type Props = {
	media: Media | null
	text?: string | null
	scope?: string
	poster?: Media
	onSound?: (playing: boolean, seconds: number) => void
	controls?: Controls
	selected?: boolean
	small?: boolean
}
type View = Props & { media: Media; status: (message: string) => void }
const loading = t('正在载入…', 'Loading…')
const broken = t('文件损坏或无法读取', 'Damaged or unreadable file')
const unsupported = t('此格式暂不能预览', 'Preview unavailable for this format')
// The browser may prefer a different encoding. Review targets always use
// the stable primary pointer from the result, regardless of codec support.
const probe = document.createElement('video')
export function preview(candidate: Candidate | undefined, version = 0) {
	const files = candidate?.versions[version]?.formats
	if (!files) return null
	const first = files[0]
	const type = kind(first)
	return type === 'audio' || type === 'video'
		? (files.find((f) => probe.canPlayType(f.type)) ?? first)
		: first
}
export function size(m: Media) {
	const b = m.bytes
	return (
		format(m) +
		(b === null
			? ''
			: ' · ' +
				(b < 1024
					? b + ' B'
					: b < 1048576
						? Math.ceil(b / 1024) + ' KB'
						: (b / 1048576).toFixed(1) + ' MB'))
	)
}
export function filename(media: Media, name?: string) {
	return (
		(name || 'pica').replace(/^\//u, '').replaceAll('/', '-') +
		'.' +
		format(media).toLowerCase()
	)
}
export function Download(props: { media: Media; name?: string }) {
	return (
		<a
			download={filename(props.media, props.name)}
			href={file(props.media.hash)}
		>
			{t('下载', 'Download')} · {size(props.media)}
		</a>
	)
}
function Picture(props: View) {
	let img!: HTMLImageElement
	const active = createMemo(() => (props.selected ? props.controls : undefined))
	createEffect(active, (c) => {
		if (!c) return
		function measure() {
			if (img.naturalWidth && img.clientWidth && img.clientHeight)
				c?.measure(
					Math.min(
						img.clientWidth / img.naturalWidth,
						img.clientHeight / img.naturalHeight,
					),
				)
		}
		const observer = new ResizeObserver(measure)
		observer.observe(img)
		img.addEventListener('load', measure)
		return () => {
			observer.disconnect()
			img.removeEventListener('load', measure)
		}
	})
	const state = () => props.controls?.view()
	let start: { x: number; y: number } | undefined
	const zoom = (factor: number) => props.controls?.zoom(factor, false)
	return (
		<div
			class="picture"
			data-ramka-no-pull={(state()?.zoom ?? 1) > 1 ? '' : undefined}
			style={{ 'touch-action': (state()?.zoom ?? 1) > 1 ? 'none' : undefined }}
			onDblClick={() => zoom(state()?.zoom === 1 ? 2 : 0)}
			onWheel={(e) => {
				if (props.controls) {
					e.preventDefault()
					zoom(Math.exp(-e.deltaY * 0.002))
				}
			}}
			onPointerDown={(e) => {
				const v = state()
				if (!v || v.zoom <= 1) return
				e.currentTarget.setPointerCapture(e.pointerId)
				start = {
					x: e.clientX - v.x * e.currentTarget.clientWidth,
					y: e.clientY - v.y * e.currentTarget.clientHeight,
				}
			}}
			onPointerMove={(e) => {
				const v = state()
				if (!v || !start || !e.currentTarget.hasPointerCapture(e.pointerId))
					return
				props.controls?.pan(
					(e.clientX - start.x) / e.currentTarget.clientWidth,
					(e.clientY - start.y) / e.currentTarget.clientHeight,
				)
			}}
		>
			<img
				ref={img}
				draggable="false"
				src={file(props.media.hash)}
				alt=""
				onLoad={() => props.status('')}
				onError={() =>
					props.status(format(props.media) === 'TIFF' ? unsupported : broken)
				}
				style={{
					transform: state()
						? `translate(${state()!.x * 100}%,${state()!.y * 100}%) scale(${state()!.zoom})`
						: undefined,
				}}
			/>
		</div>
	)
}
// Keep a still in every tile. Only the hovered tile and the open stage
// need a decoder, even when the strip contains hundreds of videos.
const posters = new Map<string, Promise<string>>()
function lastFrame(hash: string) {
	const known = posters.get(hash)
	if (known) return known
	const frame = new Promise<string>((resolve, reject) => {
		const clip = document.createElement('video')
		clip.muted = true
		clip.playsInline = true
		clip.onloadedmetadata = () => {
			clip.currentTime = Math.max(0, clip.duration - 0.04)
		}
		clip.onerror = () => {
			reject(clip.error)
			posters.delete(hash)
			clip.removeAttribute('src')
			clip.load()
		}
		clip.onseeked = () => {
			const still = document.createElement('canvas')
			still.width = 360
			still.height = Math.round((360 * clip.videoHeight) / clip.videoWidth)
			still.getContext('2d')!.drawImage(clip, 0, 0, still.width, still.height)
			resolve(still.toDataURL('image/jpeg', 0.9))
			clip.onerror = null
			clip.removeAttribute('src')
			clip.load()
		}
		clip.src = file(hash)
	})
	posters.set(hash, frame)
	return frame
}
function VideoCover(props: View) {
	const [src, show] = createSignal('')
	const [hover, preview] = createSignal(false)
	onSettled(() => {
		let gone = false
		void lastFrame(props.media.hash)
			.then((url) => {
				if (gone) return
				show(url)
				props.status('')
			})
			.catch(() => {
				if (!gone)
					props.status(
						document.createElement('video').canPlayType(props.media.type)
							? broken
							: unsupported,
					)
			})
		return () => {
			gone = true
		}
	})
	return (
		<div
			class="tile"
			onPointerEnter={() => {
				if (!calm.matches && !props.small) preview(true)
			}}
			onPointerLeave={() => preview(false)}
		>
			<Show
				when={hover()}
				fallback={
					<Show when={src()}>
						<img alt="" src={src()} />
					</Show>
				}
			>
				<video src={file(props.media.hash)} playsinline muted loop autoplay />
			</Show>
		</div>
	)
}
function Clip(props: View) {
	const audio = () => kind(props.media) === 'audio'
	const [ready, loaded] = createSignal(false)
	let clip!: HTMLMediaElement
	const [progress, setProgress] = createSignal(0)
	function report() {
		props.onSound?.(!clip.paused, clip.duration || 0)
	}
	const [wave, setWave] = createSignal('')
	const player = createMemo(() => props.controls)
	createEffect(player, (c) => {
		if (!c) return
		let disconnect: (() => void) | undefined
		function attach() {
			if (!disconnect) disconnect = c?.connect(clip)
		}
		function release() {
			disconnect?.()
			disconnect = undefined
		}
		if (clip.readyState >= 1) attach()
		clip.addEventListener('loadedmetadata', attach)
		clip.addEventListener('error', release)
		return () => {
			clip.removeEventListener('loadedmetadata', attach)
			clip.removeEventListener('error', release)
			release()
		}
	})
	const muted = createMemo(() =>
		!props.controls
			? !audio()
			: !props.selected || (!audio() && props.controls.muted()),
	)
	createEffect(muted, (m) => {
		clip.muted = m
	})
	const position = () => props.controls?.time().time ?? progress()
	function failed() {
		loaded(false)
		props.status(
			clip.error?.code === 4 && !clip.canPlayType(props.media.type)
				? unsupported
				: broken,
		)
	}
	const stop = new AbortController()
	function prepare() {
		loaded(true)
		report()
		if (!canDrawWave(clip.duration, props.media.bytes)) {
			props.status('')
			return
		}
		void waveform(props.media.hash, stop.signal)
			.then((path) => {
				if (!stop.signal.aborted) setWave(path)
			})
			.catch(() => {
				/* A playable codec may lack an offline decoder. */
			})
			.finally(() => {
				if (!stop.signal.aborted && !clip.error) props.status('')
			})
	}
	onSettled(() => () => {
		stop.abort()
		clip.pause()
	})
	const fill = () =>
		ready() ? Math.min(1, position() / clip.duration) * 100 + '%' : '0%'
	return (
		<Show
			when={audio()}
			fallback={
				<video
					ref={(el) => {
						clip = el
					}}
					src={file(props.media.hash)}
					playsinline
					muted
					preload="auto"
					onLoadedData={() => {
						loaded(true)
						props.status('')
					}}
					onError={failed}
				/>
			}
		>
			<audio
				ref={(el) => {
					clip = el
				}}
				src={file(props.media.hash)}
				preload="metadata"
				onLoadedMetadata={prepare}
				onError={failed}
				onTimeUpdate={() => setProgress(clip.currentTime)}
				onPlay={report}
				onPause={report}
			/>
			<div class="sound">
				<div class={{ wave: true, plain: !wave() }} data-ramka-no-pull="">
					<Show
						when={wave()}
						fallback={
							<Show when={!props.controls}>
								<progress value={parseFloat(fill())} max="100" />
							</Show>
						}
					>
						<svg
							viewBox="0 0 1024 180"
							preserveAspectRatio="none"
							aria-hidden="true"
						>
							<path d={wave()} stroke="var(--edge)" />
							<path
								d={wave()}
								stroke="var(--ink)"
								style={{
									'clip-path': `inset(0 ${100 - parseFloat(fill())}% 0 0)`,
								}}
							/>
						</svg>
					</Show>
					<Show when={props.controls}>
						<input
							aria-label={t('从这里播放', 'Play from here')}
							type="range"
							min="0"
							max="1000"
							value={parseFloat(fill()) * 10}
							aria-valuetext={elapsed(position() * 1000)}
							onInput={(e) =>
								props.controls?.seek(
									(e.currentTarget.valueAsNumber * clip.duration) / 1000,
									true,
								)
							}
						/>
						<Show when={wave()}>
							<i style={{ left: fill() }} />
						</Show>
					</Show>
				</div>
				<Show when={props.controls && props.text}>
					<Prose
						text={props.text!}
						scope={props.scope}
						audio
						time={position()}
						seek={(n) => props.controls?.seek(n, true)}
					/>
				</Show>
			</div>
		</Show>
	)
}
const waves = new Map<string, string>()
async function waveform(hash: string, signal: AbortSignal) {
	const known = waves.get(hash)
	if (known) return known
	const response = await fetch(file(hash), { signal })
	const audio = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(
		await response.arrayBuffer(),
	)
	const data = audio.getChannelData(0)
	const peaks = Array.from({ length: 256 }, (_, i) => {
		let peak = 0
		for (
			let j = Math.floor((i * data.length) / 256);
			j < ((i + 1) * data.length) / 256;
			j++
		)
			peak = Math.max(peak, Math.abs(data[j]!))
		return peak
	})
	const max = Math.max(0.001, ...peaks)
	const path = peaks
		.map((peak, i) => {
			const h = Math.max(1, Math.round(85 * (peak / max) ** 0.75))
			return 'M' + (4 * i + 2) + ' ' + (90 - h) + 'v' + 2 * h
		})
		.join('')
	waves.set(hash, path)
	return path
}

// A long comparison can have more models than the browser has WebGL
// contexts. Give each visible one a fresh canvas, releasing it on exit.
function Model(props: View) {
	let frame!: HTMLDivElement
	const [visible, setVisible] = createSignal(false)
	const live = createMemo(() => !!props.controls)
	createEffect(live, (active) => {
		const observer = new IntersectionObserver(
			(entries) => {
				for (const e of entries) {
					setVisible(e.isIntersecting)
					if (!active && e.isIntersecting) observer.disconnect()
				}
			},
			{ rootMargin: active ? '0px' : '150px' },
		)
		observer.observe(frame)
		return () => observer.disconnect()
	})
	return (
		<div class="tile" ref={frame}>
			<Show when={visible()}>
				<Scene {...props} />
			</Show>
		</div>
	)
}
function Scene(props: View) {
	let canvas!: HTMLCanvasElement
	const [info, describe] = createSignal<ModelInfo>({ faces: 0, clips: [] })
	const selected = createMemo(() => props.selected && props.controls)
	createEffect(
		() => [selected(), info()] as const,
		([c, data]) => {
			if (c) c.describe(data)
		},
	)
	const current = createMemo(() => props.controls)
	const source = createMemo(() => props.media, {
		equals: (a, b) => a.hash === b.hash,
	})
	createEffect(
		() => [current(), source()] as const,
		([controls, media]) => {
			const poster = !controls
			if (!gltf(media)) {
				props.status(unsupported)
				return
			}
			if (poster && (media.bytes ?? 0) > 50e6) {
				props.status(t('超过 50 MB，打开查看', 'Over 50 MB · Open to view'))
				return
			}
			const stop = new AbortController()
			const pose = { ...initialPose(), spin: 0, animate: false }
			const url = file(media.hash)

			void import('./scene.ts')
				.then(({ present }) => {
					if (stop.signal.aborted) return
					present({
						url,
						poster,
						canvas,
						signal: stop.signal,
						pose: () => controls?.pose() ?? pose,
						ready: (faces, clips) => {
							props.status('')
							describe({ faces, clips })
						},
						error: (code) =>
							props.status(
								code === 'broken'
									? broken
									: code === 'External'
										? t(
												'仅支持内嵌资源的模型',
												'Only self-contained models are supported',
											)
										: code + ' · ' + unsupported,
							),
					})
				})
				.catch(() => {
					if (!stop.signal.aborted) props.status(broken)
				})
			return () => stop.abort()
		},
	)
	function drag(dx: number, dy: number, pan: boolean) {
		const c = props.controls
		if (!c) return
		const p = c.pose()
		c.turn(
			pan
				? { x: p.x + (dx * 0.005) / p.zoom, y: p.y - (dy * 0.005) / p.zoom }
				: {
						yaw: p.yaw + dx * 0.01,
						pitch: Math.max(-1.5, Math.min(1.5, p.pitch + dy * 0.01)),
					},
		)
	}
	return (
		<canvas
			ref={canvas}
			data-ramka-no-pull=""
			tabindex={props.controls ? 0 : undefined}
			aria-label={t(
				'方向键旋转，Shift 加方向键平移',
				'Arrows rotate, Shift + arrows pan',
			)}
			onKeyDown={(e) => {
				if (!e.key.startsWith('Arrow')) return
				e.preventDefault()
				e.stopPropagation()
				drag(
					e.key === 'ArrowLeft' ? -10 : e.key === 'ArrowRight' ? 10 : 0,
					e.key === 'ArrowUp' ? -10 : e.key === 'ArrowDown' ? 10 : 0,
					e.shiftKey,
				)
			}}
			onContextMenu={(e) => {
				if (props.controls) e.preventDefault()
			}}
			onPointerDown={(e) => {
				if (props.controls) {
					props.controls.turn({})
					e.currentTarget.setPointerCapture(e.pointerId)
				}
			}}
			onPointerMove={(e) => {
				if (e.currentTarget.hasPointerCapture(e.pointerId))
					drag(e.movementX, e.movementY, e.shiftKey || e.buttons === 2)
			}}
			onWheel={(e) => {
				if (props.controls) {
					e.preventDefault()
					props.controls.zoom(Math.exp(-e.deltaY * 0.002), true)
				}
			}}
		/>
	)
}

function TextFile(props: View) {
	const [body, show] = createSignal('')
	onSettled(() => {
		const stop = new AbortController()
		void fetch(file(props.media.hash), { signal: stop.signal })
			.then(async (response) => {
				if (!response.ok) throw new Error()
				const text = await response.text()
				if (!stop.signal.aborted) {
					show(text)
					props.status('')
				}
			})
			.catch(() => {
				if (!stop.signal.aborted) props.status(broken)
			})
		return () => stop.abort()
	})
	return <Prose text={body()} compact={!props.controls} />
}

function FileView(props: Props & { media: Media }) {
	const [status, setStatus] = createSignal(loading)
	const type = () => kind(props.media)
	const message = () => (type() === 'other' ? unsupported : status())
	return (
		<>
			<Switch>
				<Match when={type() === 'image'}>
					<Picture {...props} status={setStatus} />
				</Match>
				<Match when={type() === 'video' && !props.controls}>
					<VideoCover {...props} status={setStatus} />
				</Match>
				<Match when={type() === 'audio' || type() === 'video'}>
					<Clip {...props} status={setStatus} />
				</Match>
				<Match when={type() === 'model'}>
					<Model {...props} status={setStatus} />
				</Match>
				<Match when={type() === 'text'}>
					<TextFile {...props} status={setStatus} />
				</Match>
			</Switch>
			<Show when={message()}>
				<div
					class="asset-state"
					role="status"
					data-failed={message() !== loading ? '' : undefined}
				>
					<strong title={size(props.media)}>
						{props.small ? format(props.media) : size(props.media)}
					</strong>
					<Show when={!props.small}>
						<span>{message()}</span>
					</Show>
					<Show when={props.controls && message() !== loading}>
						<a download={filename(props.media)} href={file(props.media.hash)}>
							{t('下载', 'Download')}
						</a>
					</Show>
				</div>
			</Show>
		</>
	)
}
export function Asset(props: Props) {
	const media = () => props.poster ?? props.media
	return (
		<Show
			when={media()?.hash}
			keyed
			fallback={<Prose text={props.text ?? ''} compact={!props.controls} />}
		>
			{(_hash) => <FileView {...props} media={media()!} />}
		</Show>
	)
}
