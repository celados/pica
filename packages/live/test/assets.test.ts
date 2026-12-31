import { typeOfUrl, extensionOf } from '@celados/pica-core/media-type'
import { filesAt } from '@celados/pica-core/result'
import { expect, test } from 'bun:test'

import type { Media } from '../src/protocol.ts'

import { assets, primary, target } from '../src/assets.ts'
const lookup = new Map<string, Media>()
const read = (result: unknown) => assets(result, (h) => lookup.get(h) ?? null)
function file(ext: string) {
	const hash = (lookup.size + 1).toString(16).padStart(64, '0')
	const type = typeOfUrl('https://example.org/a.' + ext)
	expect(extensionOf(type)).toBe('.' + ext)
	lookup.set(hash, { hash, type, fps: null, ratio: null, bytes: 10 })
	return { $file: hash }
}

test('catalog output shapes: versions, formats, covers and attachments', () => {
	const glb = file('glb'),
		fbx = file('fbx'),
		image = file('png'),
		audio = file('mp3')
	const meshy = read({
		model_glb: glb,
		model_urls: { glb, fbx, obj: file('obj') },
		rigged_character_glb: file('glb'),
		low_poly: { model_glb: file('glb') },
		texture_urls: [{ base_color: image }],
	})
	expect(meshy.outputs).toHaveLength(1)
	expect(meshy.outputs[0]!.versions.map((v) => v.formats.length)).toEqual([
		3, 1, 1,
	])
	expect(meshy.attachments).toHaveLength(1)
	const tripo = read({
		model_mesh: glb,
		model_urls: { glb },
		rendered_image: image,
	})
	expect(tripo.outputs).toHaveLength(1)
	expect(tripo.attachments[0]?.pointer).toBe('/rendered_image')
	const rodin = read({
		model_mesh: glb,
		model_meshes: [glb, file('glb')],
		textures: [image],
	})
	expect(rodin.outputs.map((c) => primary(c)?.pointer)).toEqual([
		'/model_meshes/0',
		'/model_meshes/1',
	])
	const sam3d = read({
		model_glb: glb,
		individual_glbs: [file('glb'), file('glb')],
		individual_splats: [file('ply')],
		gaussian_splat: file('splat'),
		artifacts_zip: file('zip'),
	})
	expect(sam3d.outputs).toHaveLength(3)
	expect(sam3d.attachments).toHaveLength(3)
	const mureka = read({
		audio,
		songs: [
			{ audio, wav_audio: file('wav'), cover: image, lyrics: 'rain' },
			{ audio: file('mp3') },
		],
	})
	expect(mureka.outputs[0]?.versions[0]?.formats).toHaveLength(2)
	expect(mureka.outputs[0]?.attachments[0]?.pointer).toBe('/songs/0/cover')
	expect(mureka.text).toContain('rain')
	const nested = read({ songs: [{ audio, art: [image] }] })
	expect(nested.outputs[0]?.attachments[0]?.pointer).toBe('/songs/0/art/0')
	expect(
		read({ video: file('mp4'), last_frame: image }).attachments[0]?.pointer,
	).toBe('/last_frame')
	expect(
		read({ target: audio, residual: file('wav') }).outputs[0]!.versions,
	).toHaveLength(2)
	expect(
		read({ images: [image], layers: [{ image }, { image: file('png') }] })
			.outputs,
	).toHaveLength(2)
	expect(read({ image, mask: file('png') }).outputs[0]!.versions).toHaveLength(
		2,
	)
	expect(
		read({
			diffusers_lora_file: file('safetensors'),
			config_file: file('json'),
			debug_preprocessed_output: file('zip'),
		}).outputs,
	).toHaveLength(1)
	expect(read({ '0': glb, '1': fbx }).outputs).toHaveLength(1)
})
test('arbitrary nested results conserve hashes, order and pointer identity under unrelated edits', () => {
	let seed = 1701
	const random = (n: number) =>
		(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n
	const pool = [
		'glb',
		'gltf',
		'fbx',
		'stl',
		'ply',
		'3mf',
		'blend',
		'mtl',
		'splat',
		'safetensors',
		'png',
		'wav',
		'mp4',
		'zip',
	].map(file)
	const build = (depth: number): unknown => {
		if (!depth || random(5) === 0) return pool[random(pool.length)]
		const items = Array.from({ length: random(4) + 1 }, () => build(depth - 1))
		return random(3) === 0
			? items
			: Object.fromEntries(items.map((v, i) => ['~part/' + i, v]))
	}
	for (let i = 0; i < 300; i++) {
		const result = { alias: pool[random(pool.length)], values: build(4) }
		const expected = filesAt(result)
		const page = read(result)
		const actual = [
			...page.attachments,
			...page.outputs.flatMap((c) => [
				...c.attachments,
				...c.versions.flatMap((v) => v.formats),
			]),
		]
		expect(actual.map((f) => f.hash).sort()).toEqual(
			[...new Set(expected.map((f) => f.file.$file))].sort(),
		)
		for (const entry of actual)
			expect(
				expected.some(
					(e) => e.pointer === entry.pointer && e.file.$file === entry.hash,
				),
			).toBeTrue()
		expect(read(result)).toEqual(page)
		const modified = read({ notes: [{ id: i }], ...result, seed: i })
		expect(modified.outputs).toEqual(page.outputs)
		for (const [index, c] of page.outputs.entries()) {
			const pointer = page.outputs.length > 1 ? primary(c)!.pointer : null
			expect(target({ id: '3', outputs: modified.outputs }, index)).toEqual({
				seq: 3,
				pointer,
			})
		}
	}
})
