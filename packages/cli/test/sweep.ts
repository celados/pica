#!/usr/bin/env bun
// Every model of the published catalog, not the few a test happens to name: what
// a person is told of it, what its request and its result go through, and what it
// costs. Reads the catalog and asks no vendor anything. Runs before a merge and
// after each catalog publish: `bun run sweep [--catalog <snapshot.json>]`.
import type { CatalogModel } from '@celados/pica-core/catalog'
import type { Prepared, ProviderRequest } from '@celados/pica-core/provider'

import {
	CATALOG_DEFAULT_BASE_URL,
	parseCatalogManifest,
	parseCatalogSnapshot,
} from '@celados/pica-core/catalog'
import { isRecord, parsePointer } from '@celados/pica-core/pointer'
import { validateSchema } from '@celados/pica-core/schema'
import { renderSpec } from '@celados/pica-core/spec'
import { extractFalDelivery } from '@celados/pica-fal/delivery'
import { explainUnpriced } from '@celados/pica-fal/pricing'
import { createFalProvider } from '@celados/pica-fal/provider'
import { parseArgs } from 'node:util'

import { buildPlaceholders, type PlanNode } from '../src/script/placeholder.ts'
import { BUILTIN_VENDORS } from '../src/vendors/builtins.ts'

type Schema = Record<string, unknown>

/** A vendor contradicts itself now and then; more than this is our doing. */
const VENDOR_SLIPS = 0.01
/** No model takes this much for one plain call: a unit was misread. */
const MOST_USD = 20
const SECONDS = 5
const LEAKS = /undefined|NaN|\[object/u

const wrong = new Map<string, string[]>()
const blame = (law: string, what: string) =>
	wrong.set(law, [...(wrong.get(law) ?? []), what])
const slips: string[] = []
let claims = 0

async function read(): Promise<readonly CatalogModel[]> {
	const { values } = parseArgs({ options: { catalog: { type: 'string' } } })
	if (values.catalog)
		return parseCatalogSnapshot(await Bun.file(values.catalog).json()).models
	const get = async (url: string) => {
		const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
		if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
		return response
	}
	const latest = await get(`${CATALOG_DEFAULT_BASE_URL}latest.json`)
	const { url } = parseCatalogManifest(await latest.json())
	const packed = await (await get(url)).bytes()
	return parseCatalogSnapshot(
		JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(packed))),
	).models
}

const propertiesOf = (schema: unknown): [string, Schema][] =>
	isRecord(schema) && isRecord(schema.properties)
		? Object.entries(schema.properties).filter(
				(each): each is [string, Schema] => isRecord(each[1]),
			)
		: []

const typescript = new Bun.Transpiler({ loader: 'ts' })

/** What a person reads before writing a request. */
function checkWords(model: CatalogModel) {
	const spec = renderSpec({ ...model, endpointId: model.id } as never)
	try {
		typescript.transformSync(spec.slice(spec.indexOf('\ntype Params')))
	} catch (error) {
		blame('a signature is TypeScript', `${model.id}: ${String(error)}`)
	}
	if (LEAKS.test(spec)) blame('a signature is for people', model.id)
	for (const [name, schema] of propertiesOf(model.inputSchema))
		// One that is refused on purpose is not shown.
		if (!('not' in schema) && !spec.includes(name))
			blame('a signature has every parameter', `${model.id}.${name}`)
}

/** What the vendor itself sends must not be turned away here. */
function checkRequests(model: CatalogModel) {
	const claim = (at: string, tries: readonly unknown[], schema: unknown) => {
		claims += 1
		const answers = tries.map((each) =>
			validateSchema(schema as never, each, { rejectUnknown: true }),
		)
		if (answers.every((issues) => issues.length > 0))
			slips.push(`${model.id}.${at}: ${answers.at(-1)![0]!.message}`)
	}
	const fields = new Map(propertiesOf(model.inputSchema))
	for (const [name, schema] of fields)
		if (schema.default !== undefined && schema.default !== null)
			claim(`${name} default`, [schema.default], schema)
	for (const { field, value } of model.examples) {
		const tries: unknown[] = [value]
		try {
			tries.push(JSON.parse(value))
		} catch {
			// A plain string.
		}
		if (field === '*') claim('example', tries.slice(1), model.inputSchema)
		else if (fields.has(field)) claim(field, tries, fields.get(field))
	}
}

/** What a person is told to state, the model takes. */
async function checkAdvice(model: CatalogModel) {
	const inputSchema = isRecord(model.inputSchema) ? model.inputSchema : {}
	const advice = await explainUnpriced({
		model: model.id.slice('fal:'.length),
		listPrice: { unitPrice: model.unitPrice!, unit: model.unit! },
		inputSchema,
		checkKey: async () => {},
	})
	const named = /\bstate (?:the duration: )?([a-z_]+)/u.exec(advice)?.[1]
	if (named && !propertiesOf(inputSchema).some(([name]) => name === named))
		blame('advice can be followed', `${model.id}: ${advice}`)
}

async function checkPrices(model: CatalogModel) {
	const vendor = BUILTIN_VENDORS.find((each) => each.prefix === model.provider)!
	const quotable = vendor.isQuotable ? vendor.isQuotable(model) : model.quotable
	const usd = vendor.defaultCallUsd(model, 0.05)
	if (!quotable && model.unitPrice !== null && model.unit !== null)
		await checkAdvice(model)
	if (usd === null) return
	if (!(usd > 0 && usd < MOST_USD))
		blame('a default price is a price', `${model.id}: ${usd}`)
	if (!quotable) blame('what has a price is quotable', model.id)
}

/** An answer of the shape the vendor says it gives, with plenty of everything. */
function answerOf(schema: unknown, depth = 0): unknown {
	if (!isRecord(schema) || depth > 8) return null
	if (schema.format === 'file') {
		if (schema.type === 'string') return 'https://v3.fal.media/files/a/b.png'
		// All that is sure to be there, and a name that tells nothing.
		return {
			url: 'https://v3.fal.media/files/a/b',
			content_type: null,
			file_name: null,
		}
	}
	for (const each of [schema.anyOf, schema.oneOf, schema.allOf])
		if (Array.isArray(each))
			return answerOf(
				each.find((one) => isRecord(one) && one.type !== 'null'),
				depth + 1,
			)
	if (Array.isArray(schema.enum)) return schema.enum[0]
	switch (schema.type) {
		case 'array':
			return Array.from({ length: depth < 3 ? 12 : 1 }, () =>
				answerOf(schema.items, depth + 1),
			)
		case 'integer':
		case 'number':
			return 1
		case 'boolean':
			return true
		case 'string':
			return 'words'
		default:
			return Object.fromEntries(
				propertiesOf(schema).map(([name, each]) => [
					name,
					answerOf(each, depth + 1),
				]),
			)
	}
}

const filesIn = (node: PlanNode): (PlanNode & { kind: 'file' })[] => {
	switch (node.kind) {
		case 'file':
			return [node]
		case 'object':
			return Object.values(node.props).flatMap(filesIn)
		case 'array':
			return node.items.flatMap(filesIn)
		case 'unknown-array':
			return node.guaranteed.flatMap(filesIn)
		case 'trap':
			return []
		default: {
			const _exhaustive: never = node
			return _exhaustive
		}
	}
}

/** What a plan shows as a file is one in the result, where the plan says. */
function checkResult(model: CatalogModel): number {
	if (!isRecord(model.outputSchema)) return 0
	const { data, files } = extractFalDelivery(answerOf(model.outputSchema))
	let id = 0
	const { result } = buildPlaceholders(model as never, {}, () => `${id++}`)
	for (const { pointer } of filesIn(result)) {
		const at = (parsePointer(pointer) ?? []).reduce<unknown>(
			(value, key) =>
				isRecord(value) || Array.isArray(value)
					? (value as Record<string, unknown>)[key]
					: undefined,
			data,
		)
		if (!isRecord(at) || typeof at.$output !== 'number')
			blame('a planned file is a file of the result', `${model.id} ${pointer}`)
	}
	return files.length
}

const signal = new AbortController().signal
const fal = createFalProvider({
	account: 'sweep',
	apiKey: 'none',
	// Without a live price, the catalog's.
	fetch: async () => new Response('', { status: 503 }),
})

/** What a person is charged for is never written down as nothing. */
async function checkCost(model: CatalogModel, files: number) {
	const request: ProviderRequest = {
		model: model.id.slice('fal:'.length),
		input: Object.fromEntries(
			propertiesOf(model.inputSchema).flatMap(([name, schema]) =>
				schema.default === undefined || schema.default === null
					? []
					: [[name, schema.default]],
			),
		),
		files: {},
		take: 0,
		category: model.category,
		...(isRecord(model.inputSchema) ? { inputSchema: model.inputSchema } : {}),
		...(model.unitPrice !== null && model.unit !== null
			? { listPrice: { unitPrice: model.unitPrice, unit: model.unit } }
			: {}),
	} as ProviderRequest
	let prepared: Prepared
	try {
		prepared = await fal.prepare(request, signal)
	} catch {
		// No price anywhere: a person is asked before it is sent.
		return
	}
	const { price } = prepared
	if (!price || price.quote.nanoUsd === 0) return
	for (const count of [files, 0]) {
		const cost = fal.measure(price, request, {
			files: Array.from({ length: count }, () => ({
				contentType: 'image/png',
				width: 1024,
				height: 1024,
				durationSeconds: SECONDS,
			})),
			result: {},
		} as never)
		if (cost !== null && !(cost > 0))
			blame(
				'what was paid for costs something',
				`${model.id}: ${cost} with ${count} files, quoted ${price.quote.nanoUsd / 1e9}`,
			)
	}
}

const models = await read()
for (const model of models)
	try {
		checkWords(model)
		checkRequests(model)
		await checkPrices(model)
		if (model.provider === 'fal') await checkCost(model, checkResult(model))
	} catch (error) {
		blame('nothing breaks', `${model.id}: ${String(error)}`)
	}
// An empty catalog would pass everything.
if (models.length < 500)
	blame('the catalog is whole', `${models.length} models`)
if (slips.length > claims * VENDOR_SLIPS)
	blame('what the vendor sends is taken', slips.slice(0, 20).join('\n  '))

console.log(
	`${models.length} models, ${claims} of the vendors' own values (${slips.length} refused), ${wrong.size} laws broken`,
)
for (const [law, which] of wrong)
	console.error(
		`\n${law}: ${which.length}\n  ${which.slice(0, 10).join('\n  ')}`,
	)
process.exit(wrong.size > 0 ? 1 : 0)
