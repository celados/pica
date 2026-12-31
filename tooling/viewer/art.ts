import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// A set of grainy, layered woodcuts. No downloaded assets.
export function landscape(index: number) {
	const palette = [
		['f4e9cf', 'cc5437', 'b9bfa6', '859c90', '557572', '29484d', '153538'],
		['f5e6cd', 'eb8e4b', 'd7b492', 'bb8067', '934f41', '583c38', '362831'],
		['e7eee9', 'e6ac72', 'b1c7c7', '799ca4', '557586', '2b465c', '1c2c40'],
	][index]!.map((hex) =>
		[0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)),
	)
	const w = 1440,
		h = 960
	const data = Buffer.alloc(w * h * 3)
	let seed = 27
	const noise = () =>
		(seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296 - 0.5
	for (let x = 0; x < w; x++) {
		const u = x / w
		const layers = Array.from({ length: 5 }, (_, i) => {
			const phase = i * 3.8 + index * 12
			return (
				0.38 +
				0.135 * i +
				0.09 * Math.sin(u * 5 + phase) +
				0.045 * Math.sin(u * 13 + phase) +
				0.014 * Math.sin(u * 30 + phase) +
				0.006 * Math.cos(u * 90 + phase) +
				0.003 * Math.sin(u * 212) +
				noise() * 0.009
			)
		})
		for (let y = 0; y < h; y++) {
			const v = y / h
			let ink =
				Math.hypot((u - (0.68 - 0.17 * index)) * 1.5, v - 0.27) < 0.138 ? 1 : 0
			for (const [i, limit] of layers.entries()) if (v > limit) ink = i + 2
			const grain = noise() * 17 + noise() * 9
			for (let k = 0; k < 3; k++)
				data[(y * w + x) * 3 + k] = Math.max(
					0,
					Math.min(255, palette[ink]![k]! + grain),
				)
		}
	}
	return Buffer.concat([Buffer.from('P6\n1440 960\n255\n'), data])
}
export const seal = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="640" viewBox="0 0 960 640"><circle cx="480" cy="308" r="210" fill="#f4d7a7"/><circle cx="535" cy="237" r="84" fill="#bf4e30"/><clipPath id="rim"><circle cx="480" cy="308" r="210"/></clipPath><g clip-path="url(#rim)" fill="none" stroke="#1b4748" stroke-width="14">${Array.from({ length: 17 }, (_, i) => `<path d="M220 ${300 + i * 22}q80 -120 210 0t250 0t200 0"/>`).join('')}</g></svg>`

export function convert(
	dir: string,
	name: string,
	input: Uint8Array,
	args: string[],
) {
	const path = join(dir, name)
	const run = Bun.spawnSync(['ffmpeg', '-v', 'error', '-y', ...args, path], {
		stdin: input,
	})
	if (!run.success) throw new Error(run.stderr.toString())
	return readFileSync(path)
}
export function surf(index: number) {
	const samples = new Int16Array(24000 * 12)
	let seed = 159,
		filtered = 0
	for (let n = 0; n < samples.length; n++) {
		const t = n / 24000
		const envelope =
			0.03 +
			0.47 * (0.5 + 0.5 * Math.sin(t * 2.7 + index + Math.sin(t * 1.6))) ** 2
		const noise =
			(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2147483648 - 1
		filtered += (noise - filtered) * (index ? 0.1 : 0.35)
		samples[n] = Math.round(filtered * envelope * 32000)
	}
	return new Uint8Array(samples.buffer)
}

// Lathe a small stoneware vessel. Interleaved circular rings, a real embedded
// PNG and an optional animation channel keep the fixture independent of three.
export function vessel(texture: Buffer, animated: boolean) {
	const profile = animated
		? [
				[0.01, -1],
				[0.4, -1],
				[0.44, -0.92],
				[0.72, -0.2],
				[0.71, 0.25],
				[0.55, 0.58],
				[0.31, 0.7],
				[0.27, 0.96],
				[0.3, 1],
				[0.22, 1],
				[0.19, 0.68],
				[0.01, 0.55],
			]
		: [
				[0.01, -1],
				[0.36, -1],
				[0.4, -0.88],
				[0.7, -0.62],
				[0.81, -0.25],
				[0.82, 0.18],
				[0.73, 0.36],
				[0.38, 0.55],
				[0.29, 0.66],
				[0.29, 0.91],
				[0.34, 0.94],
				[0.34, 1],
				[0.25, 1],
				[0.22, 0.6],
				[0.01, 0.46],
			]
	const pos: number[] = [],
		uv: number[] = [],
		indices: number[] = [],
		normals: number[] = []
	for (const [j, ring] of profile.entries()) {
		const [r, y] = ring as [number, number]
		const a = profile[Math.max(0, j - 1)]!,
			b = profile[Math.min(profile.length - 1, j + 1)]!
		const slope = Math.atan2(a[0]! - b[0]!, b[1]! - a[1]!)
		for (let i = 0; i <= 64; i++) {
			const angle = (i * Math.PI) / 32,
				x = Math.cos(angle),
				z = Math.sin(angle)
			const radius = r * (1 + (animated ? 0.08 : 0.012) * Math.cos(8 * angle))
			pos.push(radius * x, y, radius * z)
			normals.push(Math.cos(slope) * x, Math.sin(slope), Math.cos(slope) * z)
			uv.push(i / 64, (1 - y) / 2)
			const k = j * 65 + i
			if (i < 64 && j < profile.length - 1)
				indices.push(k, k + 65, k + 1, k + 1, k + 65, k + 66)
		}
	}
	const blocks = [
		new Float32Array(pos),
		new Float32Array(normals),
		new Float32Array(uv),
		new Uint16Array(indices),
		texture,
		new Float32Array([0, 2, 4]),
		new Float32Array([0, 0, 0, 1, 0, 0.7071, 0, 0.7071, 0, 0, 0, 1]),
	]
	let offset = 0
	const bufferViews = blocks.map((block) => {
		const byteOffset = offset
		offset += Math.ceil(block.byteLength / 4) * 4
		return { buffer: 0, byteOffset, byteLength: block.byteLength }
	})
	const bin = Buffer.alloc(offset)
	blocks.forEach((block, i) =>
		bin.set(
			new Uint8Array(block.buffer, block.byteOffset, block.byteLength),
			bufferViews[i]!.byteOffset,
		),
	)
	const doc = {
		asset: { version: '2.0' },
		scene: 0,
		scenes: [{ nodes: [0] }],
		nodes: [{ mesh: 0, name: 'Vase' }],
		buffers: [{ byteLength: offset }],
		bufferViews,
		accessors: ['VEC3', 'VEC3', 'VEC2', 'SCALAR', 'SCALAR', 'VEC4'].map(
			(type, i) => ({
				type,
				componentType: i === 3 ? 5123 : 5126,
				bufferView: i < 4 ? i : i + 1,
				count: i === 3 ? indices.length : i >= 4 ? 3 : pos.length / 3,
				...(i === 0
					? { min: [-1, -1, -1], max: [1, 1, 1] }
					: i === 4
						? { min: [0], max: [4] }
						: {}),
			}),
		),
		images: [{ bufferView: 4, mimeType: 'image/png' }],
		textures: [{ source: 0 }],
		materials: [
			{
				pbrMetallicRoughness: {
					baseColorTexture: { index: 0 },
					metallicFactor: 0,
					roughnessFactor: 0.45,
				},
			},
		],
		meshes: [
			{
				primitives: [
					{
						attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
						indices: 3,
						material: 0,
					},
				],
			},
		],
		animations: animated
			? [
					{
						name: 'Turn',
						channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
						samplers: [{ input: 4, output: 5 }],
					},
				]
			: undefined,
	}
	const json = JSON.stringify(doc)
	const chunk = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4))
	return Buffer.concat([
		Buffer.from(
			new Uint32Array([
				0x46546c67,
				2,
				28 + chunk.length + offset,
				chunk.length,
				0x4e4f534a,
			]).buffer,
		),
		chunk,
		Buffer.from(new Uint32Array([offset, 0x004e4942]).buffer),
		bin,
	])
}
