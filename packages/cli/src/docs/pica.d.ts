/**
 * @file The whole API of a `pica run` and `pica plan` script: `generate`, `file` and `job`.
 * There are no imports, no network, no clock and no random numbers: a script
 * is run again until its jobs are done, and must ask for the same ones.
 */

/**
 * A file by reference; its bytes never enter the script. Pass it wherever a
 * model takes a file or an address: it is uploaded for you. It has no `url`: pass
 * the `File` itself.
 */
type File = {
	/** On this machine, with the right extension. Open it, do not change it. */
	path: string
	contentType: string
	/** In bytes. */
	size: number
	width?: number
	height?: number
	durationSeconds?: number
	fps?: number
	/** Whatever else the vendor said of it. */
	[field: string]: unknown
	/** Writes it into the project under this name, its folders included. */
	pull(path: string): Promise<File>
}

/** A finished generation. */
type Job<Response = any> = {
	/** `job_…`: the same request has the same id everywhere. */
	id: string
	/** The model's own response as `spec(id)` prints it, each file a `File`. */
	result: Response
	/** Every file of the result, in order. */
	assets: File[]
	/** Null when the provider's price cannot be worked out. */
	costUsd: number | null
	/**
	 * Writes every file, named by its place in the result (`images-0.png`), and
	 * `result.json` into `dir`; by default `<outDir>/<job id>`.
	 */
	pull(dir?: string): Promise<File[]>
}

/**
 * Makes sure this generation exists, and returns it. Done before: returned at
 * once, for free. Running: waited for. Never asked for: sent, and paid.
 *
 * `params` are the model's own (`pica query --sql "SELECT spec('<id>')"`), checked before anything
 * is sent. Independent ones run side by side with `Promise.all`.
 *
 * Only `JOB_FAILED` can be caught: the model turned this input down, as it
 * will every time, so a fallback to another model is safe. Anything else ends
 * the run and says what to do.
 * @example await generate('fal:fal-ai/flux/schnell', { prompt: 'a red bicycle' })
 */
declare function generate(
	model: string,
	params: Record<string, unknown>,
	options?: {
		/** Another draw of the same input: 1, 2, … Default 0. */
		take?: number
	},
): Promise<Job>

/**
 * A file to pass to a model: a path from the folder the command runs in, an
 * `https://` address, or `sha256:…` of one Pica has (`pica query`). The job
 * depends on the content, not on the name.
 * @example await generate(model, { image_url: file('./photo.png') })
 */
declare function file(from: string): Pick<File, 'pull'>

/**
 * A job asked for before, waited for if it still runs. Never starts one.
 * @example (await job('job_…')).result.images[0]
 */
declare function job(id: string): Promise<Job>
