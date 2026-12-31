import {
	AnimationMixer,
	SkinnedMesh,
	Box3,
	CanvasTexture,
	DirectionalLight,
	Group,
	LoadingManager,
	HemisphereLight,
	Mesh,
	MeshStandardMaterial,
	PerspectiveCamera,
	PlaneGeometry,
	MeshBasicMaterial,
	Scene,
	Texture,
	Vector3,
	WebGLRenderer,
	type Material,
} from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

import type { Pose } from './controls.ts'

class Unsupported extends Error {}
function renderer(canvas?: HTMLCanvasElement) {
	try {
		return new WebGLRenderer({ canvas, antialias: true, alpha: true })
	} catch {
		throw new Unsupported('WebGL 2')
	}
}
// Inspect the JSON chunk before allowing the loader to create any resources.
async function decode(data: ArrayBuffer) {
	const view = new DataView(data)
	const binary = view.getUint32(0, true) === 0x46546c67
	const json = new TextDecoder().decode(
		binary ? new Uint8Array(data, 20, view.getUint32(12, true)) : data,
	)
	let packed = false
	JSON.parse(json, (key, value: unknown) => {
		if (
			key === 'uri' &&
			typeof value === 'string' &&
			!value.startsWith('data:')
		)
			throw new Unsupported('External')
		if (['KHR_draco_mesh_compression', 'KHR_texture_basisu'].includes(key))
			throw new Unsupported(key)
		if (['EXT_meshopt_compression', 'KHR_meshopt_compression'].includes(key))
			packed = true
		if (key === 'mimeType' && value === 'image/ktx2')
			throw new Unsupported('KTX2')
		return value
	})
	const loader = new GLTFLoader(new LoadingManager())
	// Tripo Studio only exports GLB packed this way; others never load the decoder.
	if (packed) {
		const { MeshoptDecoder } =
			await import('three/addons/libs/meshopt_decoder.module.js')
		loader.setMeshoptDecoder(MeshoptDecoder)
	}
	const urls: string[] = []
	let damaged = false
	loader.manager.onError = () => {
		damaged = true
	}
	loader.manager.setURLModifier((url) => {
		if (url.startsWith('blob:')) return url
		if (!url.startsWith('data:')) throw new Unsupported('External')
		const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (ch) =>
			ch.charCodeAt(0),
		)
		const blob = URL.createObjectURL(
			new Blob([bytes], { type: url.slice(5, url.indexOf(';')) }),
		)
		urls.push(blob)
		return blob
	})
	try {
		const asset = await loader.parseAsync(data, '')
		if (damaged) {
			release(asset.scene)
			throw new Error('Texture')
		}
		return asset
	} finally {
		for (const url of urls) URL.revokeObjectURL(url)
	}
}
function release(root: Group | Scene) {
	const textures = new Set<Texture>()
	root.traverse((node) => {
		if (!(node instanceof Mesh)) return
		node.geometry.dispose()
		if (node instanceof SkinnedMesh) node.skeleton.dispose()
		for (const mat of [node.material].flat()) {
			for (const value of Object.values(mat))
				if (value instanceof Texture) textures.add(value)
			mat.dispose()
		}
	})
	for (const texture of textures) {
		texture.dispose()
		if (texture.image instanceof ImageBitmap) texture.image.close()
	}
}
function shadow() {
	const canvas = document.createElement('canvas')
	canvas.width = canvas.height = 128
	const ctx = canvas.getContext('2d')!
	for (let i = 64; i > 0; i--) {
		ctx.fillStyle = 'rgba(0,0,0,0.007)'
		ctx.beginPath()
		ctx.arc(64, 64, i, 0, 2 * Math.PI)
		ctx.fill()
	}
	const plane = new Mesh(
		new PlaneGeometry(1.42, 1.08),
		new MeshBasicMaterial({
			map: new CanvasTexture(canvas),
			transparent: true,
			depthWrite: false,
		}),
	)
	plane.rotation.x = -Math.PI / 2
	return plane
}
let shared: WebGLRenderer | undefined
let queue = Promise.resolve()
export function present(options: {
	canvas: HTMLCanvasElement
	url: string
	poster: boolean
	pose: () => Pose
	signal: AbortSignal
	ready: (faces: number, clips: string[]) => void
	error: (reason: string) => void
}) {
	const { signal, canvas, poster } = options
	async function mount() {
		if (signal.aborted) return
		const response = await fetch(options.url, { signal })
		const asset = await decode(await response.arrayBuffer())
		const root = asset.scene
		if (signal.aborted) {
			release(root)
			return
		}
		const scene = new Scene()
		const center = new Group()
		scene.add(center)
		center.add(root)
		const bounds = new Box3().setFromObject(root)
		const span = bounds.getSize(new Vector3())
		const diameter = Math.max(span.x, span.y, span.z)
		if (!Number.isFinite(diameter) || !diameter) {
			release(root)
			throw new Error('Empty')
		}
		root.position.sub(bounds.getCenter(new Vector3()))
		center.scale.setScalar(2 / diameter)
		const shade = shadow()
		shade.position.y = -span.y / diameter - 0.015
		const key = new DirectionalLight(0xfff7ed, 1.65)
		key.position.set(4, 7, 5)
		const rim = new DirectionalLight(0xf0f6ff, 1.15)
		rim.position.set(-4, 2, -4)
		scene.add(shade, new HemisphereLight(0xffffff, 0xc5c8d1, 1.48), key, rim)
		const camera = new PerspectiveCamera(32, 1, 0.01, 100)
		const mixer = new AnimationMixer(root)
		let faces = 0
		const materials = new Map<Mesh, Material | Material[]>()
		root.traverse((node) => {
			if (node instanceof Mesh) {
				materials.set(node, node.material)
				faces += Math.floor(
					(node.geometry.index?.count ??
						node.geometry.attributes.position?.count ??
						0) / 3,
				)
			}
		})
		const clay = new MeshStandardMaterial({ color: 0xcccccc, roughness: 0.83 })
		const wire = new MeshBasicMaterial({ color: 0x858585, wireframe: true })
		const gpu = poster ? (shared ??= renderer()) : renderer(canvas)
		let previous: Pose | undefined
		let mode = 'material',
			clip = -1,
			frame = 0,
			last = performance.now()
		const dispose = () => {
			cancelAnimationFrame(frame)
			mixer.stopAllAction()
			for (const [mesh, material] of materials) mesh.material = material
			release(scene)
			wire.dispose()
			clay.dispose()
			if (!poster) {
				gpu.dispose()
				gpu.forceContextLoss()
			} else gpu.renderLists.dispose()
		}
		signal.addEventListener('abort', dispose, { once: true })
		function draw(now: number) {
			const state = options.pose()
			const width = canvas.clientWidth,
				height = canvas.clientHeight
			const factor = poster ? 1.5 : Math.min(devicePixelRatio, 2)
			if (width && height) {
				const w = Math.round(width * factor),
					h = Math.round(height * factor)
				if (gpu.domElement.width !== w || gpu.domElement.height !== h)
					gpu.setSize(w, h, false)
				else if (
					!poster &&
					previous === state &&
					!state.spin &&
					(!state.animate || !asset.animations.length)
				) {
					frame = requestAnimationFrame(draw)
					return
				}
				previous = state
				camera.aspect = w / h
				camera.position.set(0, 0, 4.9 / Math.min(1, camera.aspect) / state.zoom)
				camera.updateProjectionMatrix()
				scene.rotation.x = state.pitch
				center.rotation.y =
					state.yaw + (state.spin ? (now - state.spin) / 12000 : 0)
				scene.position.set(state.x, state.y, 0)
				if (mode !== state.mode) {
					mode = state.mode
					shade.visible = mode !== 'wire'
					for (const [mesh, material] of materials)
						mesh.material =
							mode === 'clay' ? clay : mode === 'wire' ? wire : material
				}
				if (clip !== state.clip) {
					clip = state.clip
					mixer.stopAllAction()
					const animation = asset.animations[clip]
					if (animation) mixer.clipAction(animation).play()
				}
				if (state.animate) mixer.update(Math.min(0.08, (now - last) / 1000))
				gpu.render(scene, camera)
				if (poster) {
					canvas.width = w
					canvas.height = h
					canvas.getContext('2d')!.drawImage(gpu.domElement, 0, 0)
				}
			}
			last = now
			if (!poster) frame = requestAnimationFrame(draw)
		}
		draw(last)
		options.ready(
			faces,
			asset.animations.map((a, i) => a.name || '#' + (i + 1)),
		)
		if (poster) {
			signal.removeEventListener('abort', dispose)
			dispose()
		}
	}
	const run = () =>
		mount().catch((error: unknown) => {
			if (!signal.aborted)
				options.error(error instanceof Unsupported ? error.message : 'broken')
		})
	if (poster) queue = queue.then(run)
	else void run()
}
