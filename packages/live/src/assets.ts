import { isFileRef } from '@celados/pica-core/file'
import { extensionOf, normalizeMediaType } from '@celados/pica-core/media-type'
import { isRecord, pointerOf } from '@celados/pica-core/pointer'

import type { Candidate, Media, Output, Step, Version } from './protocol.ts'

export function kind(media: Media | null) {
	if (!media) return 'text'
	const type = normalizeMediaType(media.type)
	if (type.startsWith('model/') && !['model/ply', 'model/mtl'].includes(type))
		return 'model'
	if (type.startsWith('video/')) return 'video'
	if (type.startsWith('audio/')) return 'audio'
	if (type.startsWith('image/')) return 'image'
	if (
		type === 'text/plain' ||
		type === 'application/json' ||
		type === 'text/vtt' ||
		type === 'application/x-subrip'
	)
		return 'text'
	return 'other'
}
export const format = (media: Media) =>
	(
		extensionOf(media.type)?.slice(1) ??
		media.type.split('/').at(-1) ??
		'file'
	).toUpperCase()
export const gltf = (media: Media) => ['GLB', 'GLTF'].includes(format(media))
const priority = ['model', 'video', 'audio', 'image', 'other']
const family = (file: Output) => (kind(file) === 'text' ? 'other' : kind(file))
type Place = { order: number; file: Output; scope: string; fields: string[] }
function versionKey(place: Place) {
	const ext = format(place.file).toLowerCase()
	return pointerOf(
		place.fields
			.map((field) =>
				field
					.toLowerCase()
					.split('_')
					.filter((part) => part !== ext && part !== 'urls' && part !== 'url')
					.join('_'),
			)
			.filter(Boolean),
	)
}
function preference(file: Output) {
	if (gltf(file)) return 0
	if (kind(file) === 'model' || format(file) === 'TIFF') return 2
	return 1
}

/** Classify a result without changing its paths. A numeric object key is not an array. */
export function assets(
	result: unknown,
	lookup: (hash: string) => Media | null,
) {
	const unique = new Map<string, Place>()
	let order = 0
	function visit(
		value: unknown,
		path: (string | number)[],
		scope: string,
	): unknown {
		if (isFileRef(value)) {
			const hash = value.$file
			const previous = unique.get(hash)
			if (!previous || (!previous.scope && scope)) {
				const media = lookup(hash)
				if (media)
					unique.set(hash, {
						order: order++,
						file: { ...media, pointer: pointerOf(path) },
						scope,
						fields: path
							.slice(path.findLastIndex((p) => typeof p === 'number') + 1)
							.map(String),
					})
			}
			const extra = 'extra' in value ? value.extra : undefined
			return extra
		}
		if (Array.isArray(value)) {
			const list = value.map((v, i) =>
				visit(v, [...path, i], pointerOf([...path, i])),
			)
			return list.some((v) => v !== undefined) || !list.length
				? list
				: undefined
		}
		if (!isRecord(value)) return value
		const entries = Object.entries(value).flatMap(([key, item]) => {
			const child = visit(item, [...path, key], scope)
			return child === undefined ? [] : [[key, child]]
		})
		return entries.length || !Object.keys(value).length
			? Object.fromEntries(entries)
			: undefined
	}
	const rest = visit(result, [], '')
	const all = [...unique.values()]
	// Replacing a duplicate alias must not pull the second array item ahead of the first.
	const ordered = all.sort((a, b) => a.order - b.order)
	const subject = priority.find((k) =>
		ordered.some((p) => family(p.file) === k),
	)
	const groups = new Map<string, Map<string, Version>>()
	for (const place of ordered) {
		if (family(place.file) !== subject) continue
		const versions = groups.get(place.scope) ?? new Map<string, Version>()
		groups.set(place.scope, versions)
		const key = versionKey(place)
		const version = versions.get(key)
		if (version) version.formats.push(place.file)
		else
			versions.set(key, {
				label: place.fields.join('.') || format(place.file),
				formats: [place.file],
			})
	}
	const outputs: Candidate[] = []
	const byScope = new Map<string, Candidate>()
	for (const [scope, group] of groups) {
		const versions = [...group.values()]
		for (const v of versions)
			v.formats.sort((a, b) => preference(a) - preference(b))
		versions.sort((a, b) => preference(a.formats[0]) - preference(b.formats[0]))
		const candidate: Candidate = { scope, versions, attachments: [] }
		byScope.set(scope, candidate)
		outputs.push(candidate)
	}
	const attachments: Output[] = []
	for (const { scope, file } of ordered) {
		if (family(file) === subject) continue
		let parent = scope
		while (parent && !byScope.has(parent))
			parent = parent.slice(0, parent.lastIndexOf('/'))
		const owner = parent && byScope.get(parent)
		if (owner) owner.attachments.push(file)
		else attachments.push(file)
	}
	return {
		outputs,
		attachments,
		text:
			rest === undefined
				? null
				: typeof rest === 'string'
					? rest
					: JSON.stringify(rest, null, 2),
	}
}

export function primary(candidate: Candidate | undefined) {
	return candidate?.versions[0]?.formats[0] ?? null
}
export function target(step: Pick<Step, 'id' | 'outputs'>, index: number) {
	return {
		seq: Number(step.id),
		pointer:
			step.outputs.length > 1 ? primary(step.outputs[index])!.pointer : null,
	}
}
export function cardId(step: string, index: number) {
	return index === 0 ? step : step + ':' + index
}
export function cards(step: Step) {
	return Array.from(
		{ length: Math.max(1, step.outputs.length) },
		(_, index) => ({
			step,
			index,
			id: cardId(step.id, index),
			candidate: step.outputs[index],
		}),
	)
}
export type CardItem = ReturnType<typeof cards>[number]
