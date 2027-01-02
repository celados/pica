import { domainError } from '@celados/argc'
import { extensionOf, isExtensionOf } from '@celados/pica-core/media-type'
import { filesAt, fileStemsOf, replaceAt } from '@celados/pica-core/result'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'

import type { Bench, StoredFile } from './bench.ts'

import { storedFile } from './bench.ts'

const shaOf = (path: string) =>
	createHash('sha256').update(readFileSync(path)).digest('hex')

/** Appears whole or not at all, so a build never reads half a file. */
async function appear(path: string, write: (temp: string) => Promise<void>) {
	await mkdir(dirname(path), { recursive: true })
	const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}`)
	try {
		await write(temp)
		await rename(temp, path)
	} finally {
		await rm(temp, { force: true })
	}
}

/** The paths one run read, and what it wrote at which. */
type TouchedHere = {
	readonly read: ReadonlySet<string>
	readonly written: Map<string, string>
}

/** Keeps one path for one thing: the second pull would silently replace the first. */
function claim(here: TouchedHere, path: string, what: string) {
	if ((here.written.get(path) ?? what) !== what)
		throw domainError(
			'FILE_EXISTS',
			`${path} already holds another file this script pulled.`,
			{
				hint: 'Give each job its own folder, or each file its own name. Nothing is paid again.',
			},
		)
	here.written.set(path, what)
}

/**
 * Puts a stored file at a path. The same bytes there are left alone. Other
 * bytes are replaced only when Pica made them and this run did not read them:
 * a script must see the same input when it runs again.
 */
export async function exportFile(
	bench: Bench,
	sha256: string,
	to: string,
	here: TouchedHere,
): Promise<StoredFile> {
	const file = storedFile(bench, sha256)
	const path = resolve(to)
	claim(here, path, sha256)
	const extension = extname(path)
	const expected = extensionOf(file.contentType)
	if (extension && expected && !isExtensionOf(extension, file.contentType))
		throw domainError(
			'OUTPUT_TYPE_MISMATCH',
			`${to} would hold ${file.contentType}.`,
			{ hint: `Name it with ${expected}; pull does not convert files.` },
		)
	if (existsSync(path)) {
		if (statSync(path).isDirectory())
			throw domainError('FILE_EXISTS', `${to} is a folder.`, {
				hint: 'Name the file too, or pull the whole job into the folder: job.pull(folder).',
			})
		const there = shaOf(path)
		if (there === sha256) return { ...file, path }
		if ([...here.read].some((input) => isSameFile(input, path)))
			throw domainError('FILE_EXISTS', `${to} is an input of this script.`, {
				hint: 'Write to another path: replacing an input makes the next run a new job, and pays for it.',
			})
		if (bench.ledger.file(there) === null)
			throw domainError(
				'FILE_EXISTS',
				`${to} exists and was not made by Pica.`,
				{ hint: 'Choose another path, or move that file away first.' },
			)
	}
	await appear(path, async (temp) => await copyFile(file.path, temp))
	return { ...file, path }
}

/** Whether two paths are one file: a link, or another case of the name. */
function isSameFile(a: string, b: string) {
	const one = statSync(a, { throwIfNoEntry: false })
	const other = statSync(b, { throwIfNoEntry: false })
	return (
		a === b ||
		(one !== undefined &&
			other !== undefined &&
			one.ino === other.ino &&
			one.dev === other.dev)
	)
}

const isOurs = (path: string) => {
	try {
		const { job } = JSON.parse(readFileSync(path, 'utf8')) as { job?: unknown }
		return typeof job === 'string' && job.startsWith('job_')
	} catch {
		return false
	}
}

/**
 * Exports a whole job: every file named by its place in the result, and
 * `result.json` with paths where the files were.
 */
export async function exportJob(
	bench: Bench,
	job: { id: string; result: unknown },
	to: string | undefined,
	here: TouchedHere,
): Promise<StoredFile[]> {
	const folder = to === undefined ? join(bench.outDir, job.id) : resolve(to)
	const found = filesAt(job.result)
	const stems = fileStemsOf(found.map((each) => each.pointer))
	const files: StoredFile[] = []
	const names = new Map<string, unknown>()
	for (const { pointer, file: ref } of found) {
		const { $file, extra } = ref
		const { contentType } = storedFile(bench, $file)
		const name = `${stems.get(pointer)}${extensionOf(contentType) ?? '.bin'}`
		const file = await exportFile(bench, $file, join(folder, name), here)
		files.push(file)
		const { sha256: _, path, ...facts } = file
		names.set(pointer, {
			...(extra as object | undefined),
			...facts,
			path: relative(folder, path),
		})
	}
	const path = join(folder, 'result.json')
	if (existsSync(path) && !isOurs(path))
		throw domainError(
			'FILE_EXISTS',
			`${path} exists and was not made by Pica.`,
			{ hint: 'Pull into another folder.' },
		)
	claim(here, path, job.id)
	const text = `${JSON.stringify({ job: job.id, result: replaceAt(job.result, names) }, null, '\t')}\n`
	await appear(path, async (temp) => await writeFile(temp, text))
	return files
}
