#!/usr/bin/env bun
// Do the tests notice when the code is wrong? Breaks one safeguard at a time and
// expects the simulation (executor, ledger) or the provider contract (adapters)
// to fail: `bun run mutants [words]`. Run it after a change to any of those, and
// give every new safeguard a line here.
import { availableParallelism } from 'node:os'
import { join } from 'node:path'

type Mutant = {
	breaks: string
	/** From `packages/`, as the test that must notice. */
	file: string
	test: string
	/** The one test to run of a long file, by its name. */
	only?: string
	find: string
	put: string
}

const SIMULATION = 'cli/test/run.oracle.test.ts'
const REFETCH = 'cli/test/refetch.test.ts'
const GRAPH_ORACLE = 'cli/test/graph.oracle.test.ts'
const EXTENSION_TEST = 'cli/test/extension.test.ts'
const MERGED_CATALOG_TEST = 'cli/test/merged-catalog.test.ts'
const EXTENSION_CHECK_TEST = 'cli/test/extension-check.test.ts'

const extensionCheck = (
	breaks: string,
	file: string,
	find: string,
	put: string,
): Mutant => ({
	breaks: `extension self-check: ${breaks}`,
	file,
	test: EXTENSION_CHECK_TEST,
	find,
	put,
})

const mergedCatalog = (
	breaks: string,
	file: string,
	find: string,
	put: string,
): Mutant => ({
	breaks: `catalog: ${breaks}`,
	file,
	test: MERGED_CATALOG_TEST,
	find,
	put,
})

const extension = (
	breaks: string,
	find: string,
	put: string,
	file = 'cli/src/extension/adapter.ts',
): Mutant => ({
	breaks: `extension: ${breaks}`,
	file,
	test: EXTENSION_TEST,
	find,
	put,
})

const graph = (
	breaks: string,
	file: string,
	find: string,
	put: string,
): Mutant => ({
	breaks: `graph: ${breaks}`,
	file,
	test: GRAPH_ORACLE,
	find,
	put,
})

const mcpExtension = (
	breaks: string,
	file: string,
	find: string,
	put: string,
): Mutant => ({
	breaks: `mcp extension: ${breaks}`,
	file,
	test: 'cli/test/extension-mcp.test.ts',
	find,
	put,
})

const ledger = (breaks: string, find: string, put: string): Mutant => ({
	breaks,
	file: 'cli/src/ledger/ledger.ts',
	test: SIMULATION,
	find,
	put,
})
const executor = (breaks: string, find: string, put: string): Mutant => ({
	breaks,
	file: 'cli/src/run/executor.ts',
	test: SIMULATION,
	find,
	put,
})
const refetch = (
	breaks: string,
	file: string,
	find: string,
	put: string,
): Mutant => ({
	breaks: `refetch: ${breaks}`,
	file,
	test: REFETCH,
	find,
	put,
})

const fal = (breaks: string, find: string, put: string): Mutant => ({
	breaks: `fal: ${breaks}`,
	file: 'fal/src/client.ts',
	test: 'fal/test/contract.test.ts',
	find,
	put,
})
const falProvider = (breaks: string, find: string, put: string): Mutant => ({
	...fal(breaks, find, put),
	file: 'fal/src/provider.ts',
})
const higgsfield = (breaks: string, find: string, put: string): Mutant => ({
	breaks: `higgsfield: ${breaks}`,
	file: 'higgsfield/src/provider.ts',
	test: 'higgsfield/test/contract.test.ts',
	find,
	put,
})

const FORGET = `ledger.refused(attempt.id, { kind: 'busy', message: '' }, attempt, 0)`

const review = (
	breaks: string,
	file: string,
	find: string,
	put: string,
): Mutant => ({
	breaks: 'review: ' + breaks,
	file: 'cli/src/' + file,
	test: 'cli/test/review.oracle.test.ts',
	find,
	put,
})
/** Through the whole CLI, in the one cell of the fault matrix that is about it. */
const fault = (
	only: string,
	breaks: string,
	file: string,
	find: string,
	put: string,
): Mutant => ({
	breaks: `fault: ${breaks}`,
	file,
	test: 'cli/test/faults.test.ts',
	only,
	find,
	put,
})
const escape = (
	breaks: string,
	file: string,
	find: string,
	put: string,
	test = 'cli/test/escapes.test.ts',
): Mutant => ({ breaks: `escape: ${breaks}`, file, test, find, put })

const MUTANTS: Mutant[] = [
	escape(
		'the address of a file is undefined',
		'cli/src/script/guest.ts',
		"Object.defineProperty(__fileProto,'url'",
		"Object.defineProperty({},'url'",
	),
	escape(
		'a pull replaces what another job just wrote',
		'cli/src/export.ts',
		'if ((here.written.get(path) ?? what) !== what)',
		'if (false)',
	),
	escape(
		'a key beside the config is looked for where the command runs',
		'cli/src/config/load.ts',
		'return besideConfig(parseLayer(loaded.default), dirname(path))',
		'return parseLayer(loaded.default)',
	),
	escape(
		'a page under a name that tells nothing is stored as the file',
		'cli/src/run/executor.ts',
		"if (!contentType && answer.contentType?.startsWith('text/html'))",
		'if (false)',
	),
	escape(
		'jobs side by side spend the same credits',
		'higgsfield/src/provider.ts',
		'promised.add(mine)',
		'void mine',
		'higgsfield/test/higgsfield.test.ts',
	),
	escape(
		'a file that is only an address is lost',
		'fal/src/delivery.ts',
		'!hasFileMetadata && !isBare',
		'!hasFileMetadata',
		'fal/test/fal.test.ts',
	),
	escape(
		'a call turned away for its shape is tried for ever',
		'mcpx/src/mcpx.ts',
		"(reasonOf(code) ?? 'connect')",
		"'connect'",
		'mcpx/test/mcpx.test.ts',
	),
	fault(
		'fal download 206',
		'a part of a file is taken for the file',
		'cli/src/run/machine.ts',
		'response.status !== 200',
		'!response.ok',
	),
	fault(
		'fal download 200 page',
		'a page is stored as a picture',
		'cli/src/files/local.ts',
		'if (said === null || ',
		'if (said !== undefined || ',
	),
	escape(
		'nothing is stored as a model',
		'cli/src/files/local.ts',
		'if (head.length === 0)',
		'if (head.length < 0)',
		'cli/test/files.test.ts',
	),
	escape(
		'a file is what its vendor calls it, not what it is',
		'core/src/media-type.ts',
		'if (seen) return seen',
		'',
	),
	fault(
		'Higgsfield download 200 odd',
		'an error is stored as an error, in place of a picture',
		'core/src/media-type.ts',
		'PAGE_RE.test(declared) && MEDIA_RE.test(named) ? named : declared',
		'declared',
	),
	fault(
		'Higgsfield media_upload away',
		'what was never sent is called paid',
		'cli/src/run/executor.ts',
		"if (now.state === 'failed')\n\t\t\treturn unsent(",
		"if (now.state === 'done')\n\t\t\treturn unsent(",
	),
	fault(
		'fal submit 500',
		'why a receipt never came is forgotten',
		'cli/src/run/executor.ts',
		'ledger.trouble(attempt.id, why, machine.now())',
		'ledger.trouble(attempt.id, null, machine.now())',
	),
	fault(
		'Higgsfield estimate_image_cost refuses',
		'why there is no price is not told',
		'cli/src/run/executor.ts',
		'prepared.unpriced\n',
		'!prepared.unpriced\n',
	),
	escape(
		'an input is replaced through another name of it',
		'cli/src/export.ts',
		'one.ino === other.ino',
		'false',
	),
	escape(
		'a config that cannot be followed is taken for none',
		'cli/src/config/find.ts',
		'if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return false',
		'return false',
	),
	escape(
		'a plan does not know an array of unknown length for one',
		'cli/src/script/guest.ts',
		'__unknownArrays.has(x)||__isArray(x)',
		'__isArray(x)',
	),
	escape(
		'a broken copy in R2 is never mended',
		'cli/src/files/r2.ts',
		'(Number.isNaN(stored) || stored === meta.size)',
		'stored !== undefined',
		'cli/test/files.test.ts',
	),
	escape(
		'a fal result without files is free',
		'fal/src/provider.ts',
		'return cost === 0 && price.quote.nanoUsd > 0 ? null : cost',
		'return cost',
		'fal/test/fal.test.ts',
	),
	escape(
		'a result priced by its images is free without them',
		'fal/src/unit-pricing.ts',
		"if (meter === 'image' && outcome.files.length > 0)",
		"if (meter === 'image')",
		'fal/test/unit-pricing.test.ts',
	),
	escape(
		'everybody who asks for a price reads it',
		'fal/src/provider.ts',
		'priceCache.set(endpoint, { price, expiresAt: ts + PRICE_CACHE_TTL_MS })',
		'void price.then(() => priceCache.set(endpoint, { price, expiresAt: ts + PRICE_CACHE_TTL_MS }))',
		'fal/test/fal.test.ts',
	),
	escape(
		'a break on the way is taken for a refusal',
		'higgsfield/src/provider.ts',
		'if (UNCLEAR_ERROR_RE.test(message) && !NOT_TAKEN_RE.test(message))',
		'if (false)',
		'higgsfield/test/higgsfield.test.ts',
	),
	escape(
		'the form a vendor asks for is not looked at',
		'higgsfield/src/rehearsal.ts',
		'{ patterns: true }',
		'{}',
		'higgsfield/test/higgsfield.test.ts',
	),
	{
		breaks: 'viewer: every choice writes a step mark',
		file: 'live/src/assets.ts',
		test: 'live/test/assets.test.ts',
		find: 'step.outputs.length > 1',
		put: 'false',
	},
	{
		breaks: 'viewer: accept whole-step marks on a multi-candidate step',
		file: 'cli/src/live/edit.ts',
		test: 'cli/test/live-access.test.ts',
		find: 'step.outputs.length > 1',
		put: 'edit.pointer !== null && step.outputs.length > 1',
	},

	{
		breaks: 'viewer: duplicate alias steals a candidate pointer',
		file: 'live/src/assets.ts',
		test: 'live/test/assets.test.ts',
		find: '!previous.scope && scope',
		put: 'false',
	},
	{
		breaks: 'viewer: lose step attachments',
		file: 'live/src/assets.ts',
		test: 'live/test/assets.test.ts',
		find: 'else attachments.push(file)',
		put: 'else continue',
	},

	{
		breaks: 'live: candidate titles are shifted',
		file: 'cli/src/boards/statements.ts',
		test: 'cli/test/boards.test.ts',
		find: 'sites[cursor++]',
		put: 'sites[++cursor]',
	},
	{
		breaks: 'live: a mere note counts as picking a candidate',
		file: 'live/src/choices.ts',
		test: 'live/test/layout.test.ts',
		find: "m.verdict === 'pick'",
		put: "m.verdict !== 'drop'",
	},

	review(
		'a different fingerprint reuses an approval',
		'boards/reviews.ts',
		't.fingerprint = wanted.fingerprint',
		'1',
	),
	review(
		'a taken review can be withdrawn',
		'boards/reviews.ts',
		' || r.takenAt !== null',
		'',
	),
	review(
		'waiting again loads the script runner',
		'live/wait.ts',
		"if (typeof target === 'string') {",
		"if (typeof target === 'string') { await import('../commands/run.ts')",
	),
	review(
		'the server gains a path to paid execution',
		'live/server.ts',
		'const last = await find(home)',
		"await import('../run/executor.ts'); const last = await find(home)",
	),

	{
		breaks: 'live: server opens a writable ledger',
		file: 'cli/src/live/read.ts',
		test: 'cli/test/live-access.test.ts',
		find: 'readonly: true',
		put: 'readwrite: true',
	},
	{
		breaks: 'live: a process id alone passes for a running server',
		file: 'cli/src/live/registry.ts',
		test: 'cli/test/live-access.test.ts',
		find: "return { state: ours ? 'ready' : 'gone', instance }",
		put: "return { state: 'ready', instance }",
	},
	{
		breaks: 'live: any file hash can be read without a board reference',
		file: 'cli/src/live/file.ts',
		test: 'cli/test/live-access.test.ts',
		find: 'const access = files.get(hash)',
		put: "const access = files.get(hash) ?? {media:{type:'image/png'},local:null}",
	},
	ledger(
		'given up attempts stop counting as spent',
		'FROM attempts WHERE ${where}`',
		'FROM attempts WHERE dismissed_at IS NULL AND ${where}`',
	),
	ledger(
		'no budget for a day',
		'if (day + quoted > budget.perDayNanoUsd)',
		'if (false)',
	),
	ledger(
		'no budget for a run',
		'if (run + quoted > budget.perRunNanoUsd)',
		'if (false)',
	),
	ledger(
		'an attempt already sent is replaced',
		"(state = 'claimed' OR",
		"(state IN ('claimed', 'sending', 'unknown') OR",
	),
	ledger(
		'a given up attempt may send',
		'WHERE id = ? AND state = ? AND dismissed_at IS NULL`',
		'WHERE id = ? AND state = ?`',
	),
	ledger(
		'a request held by another attempt counts as its own',
		'if (owner) return owner.id === id',
		'if (owner) return true',
	),
	ledger(
		'a late receipt is dropped',
		"WHERE id = ? AND state IN ('sending', 'unknown')`",
		"WHERE id = ? AND state = 'sending'`",
	),
	ledger(
		'a failure that was charged costs nothing',
		"settled_at = ? WHERE id = ? AND state = 'accepted'`",
		"settled_at = ?, cost_nano_usd = 0 WHERE id = ? AND state = 'accepted'`",
	),
	{
		...ledger(
			'the answer to an earlier send counts for the latest',
			"ELSE state IN ('sending', 'unknown') AND owner = ?4 AND sent_at = ?5 END`",
			"ELSE state IN ('sending', 'unknown') AND ?4 = ?4 AND ?5 = ?5 END`",
		),
		test: 'cli/test/ledger.test.ts',
	},
	ledger(
		'a resend leaves the first sender as its owner',
		'sending.owner,\n',
		'this.attempt(id)?.owner ?? sending.owner,\n',
	),
	ledger(
		'a healthy request may be given up',
		": 'it is still running; wait for it'",
		': null',
	),
	ledger(
		'a request being sent may be given up',
		"return 'it is being sent right now'",
		'return null',
	),
	ledger(
		'a finished job may be paid for again',
		"? 'it is done; for another draw, pass a different take'",
		'? null',
	),
	{
		// The simulation meets this race only when the machine is busy.
		breaks: 'an equal request being sent is not noticed',
		file: 'cli/src/ledger/ledger.ts',
		test: 'cli/test/ledger.test.ts',
		find: '.get(canonical(wire), id) !== null',
		put: '.get(canonical(wire), id) === undefined',
	},
	ledger(
		'refetch: a stale draft refresh overwrites a newer draft',
		"WHERE id = ? AND state = 'delivering' AND draft = ?`",
		"WHERE id = ? AND state = 'delivering' AND (? IS NOT NULL OR draft IS NULL)`",
	),
	executor(
		'a sender that died never sent',
		`ledger.unknown(attempt.id, attempt)`,
		FORGET,
	),
	executor(
		'a slow answer is given up on',
		'SEND_LEASE_MS = 90_000',
		'SEND_LEASE_MS = 5_000',
	),
	executor(
		'a slow upload is taken over',
		'CLAIM_LEASE_MS = 10 * 60_000',
		'CLAIM_LEASE_MS = 1_000',
	),
	executor(
		'an adapter that broke after the gate never sent',
		'if (sent) this.#lost(attempt, sent, messageOf(error))\n			else if (!again)',
		"if (sent) ledger.refused(attempt.id, { kind: 'busy', message: '' }, sent, 0)\n			else if (!again)",
	),
	executor(
		'a run that ended may send',
		'if (this.#closed || this.#sealed)\n						throw',
		'if (this.#sealed)\n						throw',
	),
	executor(
		'a lost answer counts as never sent',
		'if (!sent) return\n		const { ledger, machine } = this.#o\n		ledger.unknown(attempt.id, sent)',
		"if (!sent) return\n		const { ledger, machine } = this.#o\n		ledger.refused(attempt.id, { kind: 'busy', message: '' }, sent, 0)",
	),
	executor(
		'a resend turned away means the first one was too',
		"if (again && kind !== 'rejected')",
		'if (false)',
	),
	executor(
		'a vendor nobody can ask is sent to again',
		"if (provider.recover.kind === 'none') return this.#unsettled(attempt)",
		`if (provider.recover.kind === 'none') { ${FORGET}; return null }`,
	),
	executor(
		'a resend does not pass the gate',
		'request.input,\n					true,',
		'request.input,\n					false,',
	),
	executor(
		'too little for one job closes the account for all',
		"if (answer.scope === 'request')",
		'if (false)',
	),
	executor(
		'an unknown price is not asked about',
		'if (!prepared.price && !this.#o.allowUnpriced.has(request.model))',
		'if (false)',
	),
	executor(
		'the cost the vendor told is ignored',
		'draft.costNanoUsd ?? this.#measure(attempt, stored)',
		'this.#measure(attempt, stored)',
	),
	executor(
		'the cost is not worked out',
		'draft.costNanoUsd ?? this.#measure(attempt, stored)',
		'draft.costNanoUsd ?? null',
	),
	executor(
		'every file of a result is the first',
		'const file = stored[index]',
		'const file = stored[0]',
	),
	executor(
		'a storage that does not answer has lost the file',
		'if (storageError !== null) {',
		'if (false) {',
	),
	executor(
		'refetch: a transient download error triggers a job re-read',
		'if (!dead) {',
		'if (false) {',
	),
	executor(
		'refetch: a re-read overwrites the whole draft instead of only its addresses',
		'const nextDraft = replaceDraftUrls(attempt.draft, matched.urls)',
		"const nextDraft = { data: polled.data, files: polled.files.map((f) => ({ ...(f.contentType ? { contentType: f.contentType } : {}), ...(f.extra ? { extra: f.extra } : {}), url: 'url' in f ? f.url : '' })), ...(polled.costNanoUsd === undefined ? {} : { costNanoUsd: polled.costNanoUsd }) }",
	),
	executor(
		'refetch: a re-read matches addresses by array index instead of field position',
		'const nextDraft = replaceDraftUrls(attempt.draft, matched.urls)\n\t\t\tledger.refreshDraft',
		"const nextDraft = replaceDraftUrls(attempt.draft, new Map(polled.files.map((f, i) => [i, 'url' in f ? f.url : ''])))\n\t\t\tledger.refreshDraft",
	),
	executor(
		'refetch: a failed re-read declares BYTES_LOST instead of recording trouble',
		'return await this.#refreshTrouble(attempt, why)',
		"return polled.kind === 'failed' ? this.#stop('BYTES_LOST', attempt.jobId, attempt, why) : await this.#refreshTrouble(attempt, why)",
	),
	executor(
		'refetch: a vendor handing out dead addresses loops past the refresh bound',
		'if (refreshes >= MAX_ADDRESS_REFRESHES) {',
		'if (false) {',
	),
	executor(
		'refetch: a done attempt with an expired address skips refresh and reports BYTES_LOST',
		'else if (attempt.ticket) {',
		'else if (false) {',
	),
	refetch(
		'a done attempt whose refresh poll fails reports BYTES_LOST',
		'cli/src/run/executor.ts',
		"const why =\n					polled.kind === 'no_answer'",
		"if (polled.kind === 'no_answer') return { kind: 'gone' }\n				const why =\n					polled.kind === 'no_answer'",
	),
	refetch(
		'a refused address is called lost (delivering)',
		'cli/src/run/executor.ts',
		"each.kind === 'gone' &&",
		"(each.kind === 'gone' || each.kind === 'refused') &&",
	),
	refetch(
		'a refused address is called lost (done)',
		'cli/src/run/executor.ts',
		"if (lastAnswer.kind === 'gone') return { kind: 'gone' }",
		"if (lastAnswer.kind === 'gone' || lastAnswer.kind === 'refused') return { kind: 'gone' }",
	),
	refetch(
		'a done attempt without a receipt calls a refused address lost',
		'cli/src/run/executor.ts',
		"else if (fetched.kind === 'refused') {",
		'else if (false) {',
	),
	refetch(
		'an unchanged gone address declares BYTES_LOST at once instead of retrying',
		'cli/src/run/executor.ts',
		'if (changed) {',
		"if (!changed) return this.#stop('BYTES_LOST', attempt.jobId, attempt, firstDead.message)\n\t\tif (changed) {",
	),
	refetch(
		'a 401 or 403 download address is not treated as refused',
		'cli/src/run/machine.ts',
		'const REFUSED_STATUS = new Set([401, 403])',
		'const REFUSED_STATUS = new Set<number>([])',
	),
	refetch(
		'a 5xx download error is treated as a dead address',
		'cli/src/run/machine.ts',
		'const GONE_STATUS = new Set([404, 410])',
		'const GONE_STATUS = new Set([404, 410, 503])',
	),
	refetch(
		'a synchronous attempt without a receipt tries to re-read',
		'cli/src/run/executor.ts',
		'if (!attempt.ticket) {',
		'if (false) {',
	),
	refetch(
		'a file that came back here meanwhile is called lost',
		'cli/src/run/executor.ts',
		'else if (await files.has(sha256)) restored = true',
		'else if (false) restored = true',
	),
	refetch(
		'a file that reached storage meanwhile is called lost',
		'cli/src/run/executor.ts',
		'restored = await this.#restoreFromStorage(sha256)',
		'restored = false',
	),
	refetch(
		'a re-read with different file places is accepted',
		'core/src/result.ts',
		"return { ok: false, reason: 'file places differ' }",
		'if (false) return { ok: false, reason: "" }',
	),
	falProvider(
		'a broken connection means it was not sent',
		`		try {
			response = await responsePromise
		} catch (error) {
			return { kind: 'unknown', reason: sanitizeError(error, apiKey) }`,
		`		try {
			response = await responsePromise
		} catch (error) {
			return { kind: 'busy', message: sanitizeError(error, apiKey) }`,
	),
	falProvider(
		'the end of a run cuts off what was sent',
		'const submitSignal = AbortSignal.timeout(SUBMIT_TIMEOUT_MS)',
		'const submitSignal = turn.signal',
	),
	falProvider(
		'something is awaited after the gate',
		'turn.send(wire)\n',
		'turn.send(wire)\n		await null\n',
	),
	fal(
		'a server that failed took nothing',
		'const said = detailOf(text)\n		return {',
		"const said = detailOf(text)\n		if (!response.ok) return { kind: 'busy', message: `HTTP ${response.status}` }\n		return {",
	),
	fal(
		'an unknown state counts as waiting',
		"if (state !== 'COMPLETED') {",
		"if (state !== 'COMPLETED') return { kind: 'waiting' }\n		if (false) {",
	),
	fal(
		'a failed request is taken for a lost one',
		'if (isFailedListedRequest(item)) continue',
		'',
	),
	fal(
		'any listed request is taken for a lost one',
		'if (!equal) continue',
		'void equal',
	),
	fal(
		'the key is told in a refusal',
		'? text.replaceAll(apiKey,',
		"? text.replaceAll('nothing',",
	),
	{
		...higgsfield(
			'a call leaves without the reason the tool asks for',
			'WANTS_CONTEXT.test(tool) ?',
			'!tool ?',
		),
		file: 'higgsfield/src/tools.ts',
	},
	{
		...higgsfield(
			'a tool that changed is the verdict on the request',
			"kind: 'account',\n						scope: 'request',\n						message: `Pica's",
			"kind: 'rejected',\n						message: `Pica's",
		),
		test: 'higgsfield/test/higgsfield.test.ts',
	},
	higgsfield(
		'a call that may have run did not',
		"return { kind: 'unknown', reason: outcome.message }",
		"return { kind: 'busy', message: outcome.message }",
	),
	higgsfield(
		'a server that failed took nothing',
		"if (status >= 500) return { kind: 'unknown', reason: message }",
		"if (status >= 500) return { kind: 'busy', message }",
	),
	higgsfield(
		'the end of a run cuts off what was sent',
		'const submitSignal = AbortSignal.timeout(SUBMIT_TIMEOUT_MS)',
		'const submitSignal = turn.signal',
	),
	{
		...higgsfield(
			'an account that is signed out is asked to pay anyway',
			'if (refusal) return refusal',
			'',
		),
		test: 'higgsfield/test/higgsfield.test.ts',
	},
	higgsfield(
		'something is awaited after the gate',
		'turn.send(wire)\n',
		'turn.send(wire)\n		await null\n',
	),
	graph(
		'provenance enters the job id',
		'cli/src/script/host.ts',
		'const request: JobRequest = { model, input: resolved.input, take }',
		'const request: JobRequest = { model, input: resolved.recorded, take }',
	),
	graph(
		'provenance leaks onto resolved input file refs',
		'cli/src/script/common.ts',
		'input: { $file: value.$file },\n\t\t\trecorded: recordedFile(source, value.$file),',
		'input: { $file: value.$file, $source: source },\n\t\t\trecorded: recordedFile(source, value.$file),',
	),
	graph(
		'a failing boards.db stops a run',
		'cli/src/boards/recorder.ts',
		'\t\t\tthis.#traceId = trace.id\n\t\t} catch (error) {\n\t\t\tthis.#fail(error)\n\t\t}',
		'\t\t\tthis.#traceId = trace.id\n\t\t} catch (error) {\n\t\t\tthrow error\n\t\t}',
	),
	graph(
		'guest drops file provenance on returned files',
		'cli/src/script/guest.ts',
		'if(x.$source)__sources.set(f,x.$source)',
		'if(false)__sources.set(f,x.$source)',
	),
	graph(
		'a script sees where its files came from',
		'cli/src/script/guest.ts',
		'if(x.$source)__sources.set(f,x.$source)',
		'if(x.$source){__sources.set(f,x.$source);f.$source=x.$source}',
	),
	graph(
		'a quote that arrives late is thrown away',
		'cli/src/script/plan-host.ts',
		'if (!turn.state.sealed) {',
		'if (!turn.state.finished) {',
	),
	graph(
		'duplicate requests create duplicate nodes',
		'cli/src/script/host.ts',
		'const duplicate = existing !== undefined',
		'const duplicate = false && existing !== undefined',
	),
	graph(
		'job.assets repeats duplicate files instead of matching 3.1.0 filesOf',
		'cli/src/script/common.ts',
		'if (!seen.has(value.$file)) {',
		'if (true) {',
	),
	graph(
		'locked boards.db consumes the run wait deadline',
		'cli/src/script/host.ts',
		`\t\t\tconst recorder =
				options.record !== false
					? new TraceRecorder({
							command: 'run',
							code,
							cwd,
							projectConfigPath: bench.projectConfig,
							perRunNanoUsd: nano(bench.budget.perRunUsd),
							boardName: options.board,
							runId,
							...(options.boardsDbPath ? { dbPath: options.boardsDbPath } : {}),
							...(options.boardStoreOptions
								? { storeOptions: options.boardStoreOptions }
								: {}),
						})
					: null
			if (recorder) await options.onTrace?.(recorder)
			const run = bench.run({
				runId,
				onAttempt: (attempt) => {
					const slot = nodeByJobId.get(attempt.jobId)
					if (!slot || !recorder) return
					attemptBySeq.set(slot.seq, attempt)
					recorder.updateNodeAttempt({
						seq: slot.seq,
						jobId: attempt.jobId,
						attemptId: attempt.id,
						quoteNanoUsd: attempt.price?.quote.nanoUsd ?? null,
						quoteBound: attempt.price?.quote.bound ?? null,
					})
				},
			})`,
		`\t\t\tlet recorder: TraceRecorder | null = null
			const run = bench.run({
				runId,
				onAttempt: (attempt) => {
					const slot = nodeByJobId.get(attempt.jobId)
					if (!slot || !recorder) return
					attemptBySeq.set(slot.seq, attempt)
					recorder.updateNodeAttempt({
						seq: slot.seq,
						jobId: attempt.jobId,
						attemptId: attempt.id,
						quoteNanoUsd: attempt.price?.quote.nanoUsd ?? null,
						quoteBound: attempt.price?.quote.bound ?? null,
					})
				},
			})
			if (options.record !== false) {
				recorder = new TraceRecorder({
					command: 'run',
					code,
					cwd,
					projectConfigPath: bench.projectConfig,
					perRunNanoUsd: nano(bench.budget.perRunUsd),
					boardName: options.board,
					runId,
					...(options.boardsDbPath ? { dbPath: options.boardsDbPath } : {}),
					...(options.boardStoreOptions
						? { storeOptions: options.boardStoreOptions }
						: {}),
				})
			}`,
	),
	graph(
		'swapped inputs across top-level statements keep the same fingerprint',
		'cli/src/boards/fingerprint.ts',
		'statement: node.statement,',
		'statement: null,',
	),
	graph(
		'an unfinished plan quote still seals a non-null fingerprint',
		'cli/src/script/plan-host.ts',
		'incomplete,',
		'incomplete: false,',
	),
	extension(
		'a 5xx after the gate is retried as busy',
		"return { kind: 'unknown', reason: `HTTP ${status}` }",
		"return { kind: 'busy', message: `HTTP ${status}` }",
		'cli/src/extension/http.ts',
	),
	extension(
		'a broken connection after the gate is retried as busy',
		"return { kind: 'unknown', reason: sanitize(error, secrets) }\n\t}\n\n\tconst status = response.status",
		"return { kind: 'busy', message: sanitize(error, secrets) }\n\t}\n\n\tconst status = response.status",
		'cli/src/extension/http.ts',
	),
	extension(
		'something is awaited after the gate',
		'turn.send(wire)\n\tconst responsePromise',
		'turn.send(wire)\n\tawait null\n\tconst responsePromise',
		'cli/src/extension/http.ts',
	),
	extension(
		'the end of a turn cuts off what was sent',
		'const submitSignal = AbortSignal.timeout(SUBMIT_TIMEOUT_MS)',
		'const submitSignal = turn.signal',
		'cli/src/extension/http.ts',
	),
	extension(
		'an unrecognised answer is treated as rejected',
		"return { kind: 'unknown', reason: `Unrecognised response (${context})` }",
		"return { kind: 'rejected', message: `Unrecognised response (${context})` }",
		'cli/src/extension/shared.ts',
	),
	extension(
		'label is not compared by the base',
		"if (typeof item.label !== 'string' || item.label !== expectedLabel) continue",
		'void expectedLabel',
		'cli/src/extension/shared.ts',
	),
	extension(
		'ambiguous duplicate labels are claimed',
		'return matches.length === 1 ? matches : []',
		'return matches',
		'cli/src/extension/shared.ts',
	),
	extension(
		'caller-supplied label field is not refused',
		'// Caller must never set the attempt label field.\n\t\t\tif (',
		'// Caller must never set the attempt label field.\n\t\t\tif (false && ',
	),
	extension(
		'service address is not compared on recovery',
		"if (typeof wire.baseUrl === 'string' && wire.baseUrl !== def.baseUrl) {\n\t\tthrow new AddressMismatchError",
		"if (false && typeof wire.baseUrl === 'string' && wire.baseUrl !== def.baseUrl) {\n\t\tthrow new AddressMismatchError",
		'cli/src/extension/http.ts',
	),
	extension(
		'pre-gate author error is retried as busy',
		'if (!sent && isAuthorError(error)) {',
		'if (false && !sent && isAuthorError(error)) {',
		'cli/src/run/executor.ts',
	),
	extension(
		'refused upload 4xx is retried as busy',
		'error.status !== undefined &&\n\t\t\t\t\t\terror.status >= 400 &&\n\t\t\t\t\t\terror.status < 500 &&',
		'false && error.status !== undefined && error.status >= 400 && error.status < 500 &&',
		'cli/src/extension/http.ts',
	),
	{
		breaks: 'catalog: another account reuses a private listing',
		file: 'cli/src/catalog/source.ts',
		test: 'cli/test/catalog-sources.test.ts',
		find: 'process.env[value.slice(4)]',
		put: "'same'",
	},
	{
		breaks: 'catalog: one model permits a different output URL shape',
		file: 'cli/src/extension/adapter.ts',
		test: 'cli/test/extension-catalog.test.ts',
		find: 'const key = catalog ? JSON.stringify(catalogUris) : id',
		put: "const key = catalog ? '' : id",
	},
	mergedCatalog(
		'repeated queries rebuild an identical catalog',
		'cli/src/catalog/merged.ts',
		"const path = join(dir, key + '.db')",
		"const path = join(dir, randomUUID() + '.db')",
	),
	mergedCatalog(
		'prices use another account rate instead of the first',
		'cli/src/vendors/vendor.ts',
		'if (rates.has(account.kind)) continue',
		'void rates',
	),
	mergedCatalog(
		'extension models are missing from full-text search',
		'cli/src/catalog/cache.ts',
		'insertFts.run(',
		'if (false) insertFts.run(',
	),
	extensionCheck(
		'a broken model blocks other submissions',
		'cli/src/extension/adapter.ts',
		'models: model ? [model] : [],',
		'models: def.models,',
	),
	{
		breaks: 'catalog: a model can occupy the reserved recovery label',
		file: 'cli/src/extension/catalog.ts',
		test: 'cli/test/extension-catalog.test.ts',
		find: 'parseEntry(value, args.label)',
		put: 'parseEntry(value)',
	},
	{
		breaks: 'catalog: duplicate model ids reach indexing',
		file: 'cli/src/extension/catalog.ts',
		test: 'cli/test/extension-catalog.test.ts',
		find: 'if (seen.has(model.id))',
		put: 'if (false)',
	},
	{
		breaks: 'catalog: no schema before dynamic pricing',
		file: 'cli/src/extension/adapter.ts',
		test: 'cli/test/extension-catalog.test.ts',
		find: 'if (!request.inputSchema)',
		put: 'if (false && !request.inputSchema)',
	},
	extensionCheck(
		'skipped on the second account',
		'cli/src/extension/http.ts',
		'await ensureSelfChecked()',
		"if (account.account === 'main') await ensureSelfChecked()",
	),
	extensionCheck(
		'a missing sample counts as passed',
		'cli/src/extension/self-check.ts',
		'const skip = (check: string) => notChecked.push(check)',
		'const skip = (check: string) => passed.push(check)',
	),
	extensionCheck(
		'an unmarked file link in a result is not reported',
		'cli/src/extension/self-check.ts',
		'if (folded.unmarked.length > 0) {',
		'if (false && folded.unmarked.length > 0) {',
	),
	extensionCheck(
		'a second unmarked link is not reported',
		'cli/src/extension/self-check.ts',
		'const paths = folded.unmarked.map((p) => `"${p}"`).join(\', \')',
		'const paths = `"${folded.unmarked[0]}"`',
	),
	extensionCheck(
		"an explicit format: 'uri' on input is still refused",
		'cli/src/extension/self-check.ts',
		"if (typeof target.format === 'string' && target.format.length > 0)\n\t\treturn false",
		"if (target.format === 'file') return false",
	),
	extensionCheck(
		"an explicit format: 'uri' on output is still refused",
		'cli/src/extension/self-check.ts',
		'if (!allowedUris.has(norm)) {',
		'if (true || !allowedUris.has(norm)) {',
	),
	extensionCheck(
		'failure is treated as busy and retried',
		'cli/src/extension/adapter.ts',
		'throw new ExtensionAuthorError(formatSelfCheckFailure(def.prefix, report))',
		'throw new Error(formatSelfCheckFailure(def.prefix, report))',
	),
	{
		breaks: 'extension schema: async or transform Valibot schema is accepted',
		file: 'cli/src/extension/schema.ts',
		test: 'cli/test/extension-valibot.test.ts',
		find: "assertDeclarative(node, ctx, '', new WeakSet())",
		put: 'void node',
	},
	{
		breaks: 'extension schema: non-convertible Valibot action is ignored',
		file: 'cli/src/extension/schema.ts',
		test: 'cli/test/extension-valibot.test.ts',
		find: "converted = toJsonSchema(node as unknown as v.GenericSchema, {\n\t\t\terrorMode: 'throw',",
		put: "converted = toJsonSchema(node as unknown as v.GenericSchema, {\n\t\t\terrorMode: 'ignore',",
	},
	mcpExtension(
		'unlisted tool outside mcp.free is allowed',
		'cli/src/extension/mcp.ts',
		"if (typeof tool !== 'string' || !def.mcp.free.has(tool)) {",
		"if (typeof tool !== 'string') {",
	),
	mcpExtension(
		'paid tool is allowed inside mcp.free',
		'cli/src/extension/define.ts',
		'if (mcpConfig!.free.has(entry.tool)) {',
		'if (false && mcpConfig!.free.has(entry.tool)) {',
	),
	mcpExtension(
		'receipt unknown is treated as not_run',
		'mcpx/src/mcpx.ts',
		'if (toolEffects.length > 0) {\n\t\tif (toolEffects.every(isRejectedNotSent)) {',
		'if (toolEffects.length > 0) {\n\t\tif (true || toolEffects.every(isRejectedNotSent)) {',
	),
	mcpExtension(
		'pre-gate probe is skipped before paid submit',
		'cli/src/extension/mcp.ts',
		'const probed = await runProbe(def, call, turn.signal)',
		"const probed = { kind: 'ok' as const, value: null }",
	),
	mcpExtension(
		'account is not explicitly passed to mcpx',
		'mcpx/src/mcpx.ts',
		'const code = `return await mcpx.${server}.${tool}(${JSON.stringify(input)}, { account: ${JSON.stringify(account)}, raw: true })\\n`',
		'const code = `return await mcpx.${server}.${tool}(${JSON.stringify(input)}, { raw: true })\\n`',
	),
	mcpExtension(
		'lookup returning null triggers a resend',
		'cli/src/run/executor.ts',
		'// Not listed yet. Why its receipt never came stays as it was told.',
		"if (found.length === 0) ledger.refused(attempt.id, { kind: 'busy', message: 'not found' }, { owner: attempt.owner, sentAt: attempt.sentAt }, machine.now())",
	),
	mcpExtension(
		'export failure no_answer is reported as failed',
		'cli/src/extension/adapter.ts',
		"case 'no_answer':\n\t\t\treturn {\n\t\t\t\tkind: 'no_answer',\n\t\t\t\treason:\n\t\t\t\t\ttypeof raw.message === 'string' && raw.message.trim().length > 0\n\t\t\t\t\t\t? sanitize(raw.message, secrets)\n\t\t\t\t\t\t: `Extension \"${prefix}\" poll() returned no_answer.`,\n\t\t\t}",
		"case 'no_answer':\n\t\t\treturn {\n\t\t\t\tkind: 'failed',\n\t\t\t\tmessage:\n\t\t\t\t\ttypeof raw.message === 'string' && raw.message.trim().length > 0\n\t\t\t\t\t\t? sanitize(raw.message, secrets)\n\t\t\t\t\t\t: `Extension \"${prefix}\" poll() returned no_answer.`,\n\t\t\t}",
	),
]

const packages = join(import.meta.dir, '../..')
const words = process.argv.slice(2).join(' ')
const chosen = MUTANTS.filter((each) => each.breaks.includes(words))
const queue = [...chosen]
const trouble: string[] = []

async function tryNext(): Promise<void> {
	const mutant = queue.shift()
	if (!mutant) return
	const { breaks, file, test, find } = mutant
	const source = await Bun.file(join(packages, file)).text()
	if (source.split(find).length !== 2) {
		trouble.push(`stale: "${breaks}" must match ${file} once; update it`)
	} else {
		const run = Bun.spawn(
			[
				'bun',
				'test',
				'--preload',
				join(import.meta.dir, '../../testkit/test/own-home.ts'),
				'--preload',
				join(import.meta.dir, 'mutate.ts'),
				test,
				...(mutant.only ? ['-t', `${mutant.only}$`] : []),
			],
			{
				cwd: packages,
				env: { ...process.env, PICA_MUTANT: JSON.stringify(mutant) },
				stdout: 'ignore',
				stderr: 'pipe',
			},
		)
		const said = await new Response(run.stderr).text()
		// A crash is not a finding: only a broken promise counts.
		const found = (
			test === SIMULATION
				? /PICA_SEED=\d+: (.*)",/u
				: /^\(fail\) (.*?)(?: \[|$)/mu
		).exec(said)?.[1]
		console.log(`${found ? 'noticed' : 'MISSED '}  ${breaks} → ${found ?? '-'}`)
		if (!found) trouble.push(`missed: ${breaks}`)
	}
	await tryNext()
}

await Promise.all(
	Array.from({ length: Math.max(1, availableParallelism() - 2) }, tryNext),
)
console.log(`\n${chosen.length - trouble.length} of ${chosen.length} noticed`)
for (const each of trouble) console.error(each)
process.exit(trouble.length > 0 || chosen.length === 0 ? 1 : 0)
