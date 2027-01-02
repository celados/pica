#!/usr/bin/env bun
// Higgsfield as the CLI sees it through `mcpx repl --code -` (`raw: true`) and
// `mcpx account.list`. Every repl call is appended to PICA_TEST_MCPX_LOG when
// set; an account listed in PICA_TEST_HF_BROKE is refused for its credits, one
// in PICA_TEST_HF_POOR says beforehand that it has too few, one in
// PICA_TEST_HF_DEAF takes the job and never answers, and one in
// PICA_TEST_HF_SIGNED_OUT answers nothing at all. PICA_TEST_HF_FAULT breaks one
// tool: `<tool> <how>`.
import { appendFileSync } from 'node:fs'

import { misfitOf } from '../../higgsfield/src/rehearsal.ts'
import tools from '../../higgsfield/test/fixtures/higgsfield-tools.json' with { type: 'json' }

const argv = process.argv.slice(2)
if (argv[0] === 'account.list') {
	if (process.env.PICA_TEST_MCPX_NO_HF === '1') {
		process.stderr.write(
			'$mcpx:\n  error:\n    code: RUNTIME_ERROR\n    message: "Unknown MCP server: higgsfield."\n',
		)
		process.exit(1)
	}
	const raw = process.env.PICA_TEST_MCPX_ACCOUNTS ?? ''
	const accounts: Record<string, string> = {}
	for (const item of raw.split(',')) {
		const trimmed = item.trim()
		if (!trimmed) continue
		const [name, status = 'ready'] = trimmed.split(':')
		if (name) accounts[name] = status
	}
	const pairs = Object.entries(accounts)
		.map(([k, v]) => `${k}: ${v}`)
		.join(', ')
	process.stdout.write(
		`higgsfield:\n  auth: oauth\n  selection: round-robin\n  accounts: { ${pairs} }\n`,
	)
	process.exit(0)
}

const code = await Bun.stdin.text()
const [, tool, input, account] =
	/^return await mcpx\.higgsfield\.(\w+)\((.*), \{ account: "(.*)", raw: true \}\)\n$/su.exec(
		code,
	)!
if (process.env.PICA_TEST_MCPX_LOG)
	appendFileSync(process.env.PICA_TEST_MCPX_LOG, `${account} ${tool}\n`)
const args = JSON.parse(input!) as {
	action?: string
	jobId?: string
	model_id?: string
	params?: Record<string, unknown>
}

const answer = (output: unknown) => {
	process.stdout.write(
		JSON.stringify({
			$mcpx: { notices: [] },
			output: { content: [{ type: 'text', text: JSON.stringify(output) }] },
		}),
	)
	process.exit(0)
}
const toolError = (message: string) => {
	process.stdout.write(
		JSON.stringify({
			$mcpx: {
				effects: [
					`unknown higgsfield.${tool} server=higgsfield tool=${tool} account=${account}`,
				],
			},
			output: {
				content: [{ type: 'text', text: message }],
				isError: true,
			},
		}),
	)
	process.exit(0)
}
const refuse = (
	codeName: string,
	message: string,
	effects?: readonly string[],
) => {
	process.stderr.write(
		JSON.stringify({
			$mcpx: {
				error: { code: codeName, message },
				...(effects ? { effects } : {}),
			},
		}),
	)
	process.exit(1)
}

if (process.env.PICA_TEST_HF_SIGNED_OUT === account)
	refuse('REAUTH_REQUIRED', 'higgsfield must sign in again', [
		`rejected higgsfield.${tool} not_sent`,
	])

const SAID = 'the vendor said 7Q'
const unclear = [
	`unknown higgsfield.${tool} server=higgsfield tool=${tool} account=${account}`,
]
const [broken, how] = (process.env.PICA_TEST_HF_FAULT ?? '').split(' ')
if (broken === tool)
	switch (how) {
		case 'mutters':
			toolError(SAID)
			break
		case 'refuses':
			toolError(`Invalid request: ${SAID}. No job submitted.`)
			break
		case 'down':
			toolError(`draw backend request failed (503): ${SAID}`)
			break
		case 'changed':
			refuse('INVALID_ARGUMENTS', `input.context: ${SAID}`)
			break
		case 'away':
			refuse('SERVER_UNREACHABLE', SAID)
			break
		case 'signed-out':
			refuse('REAUTH_REQUIRED', SAID, [`rejected higgsfield.${tool} not_sent`])
			break
		case 'cut':
			refuse('MCP_TIMEOUT', SAID, unclear)
			break
		case 'dies':
			process.stderr.write(SAID)
			process.exit(1)
			break
		case 'babbles':
			answer({ nothing: SAID })
	}

const misfit = misfitOf(tools, { tool: tool!, input: args })
if (misfit) refuse('INVALID_ARGUMENTS', misfit)

switch (tool) {
	case 'models_explore':
		if (args.action === 'list') {
			answer({
				items: [{ id: 'draw', name: 'Draw', output_type: 'image' }],
			})
			break
		}
		if (args.model_id !== 'draw') toolError(`Model not found: ${args.model_id}`)
		answer({
			id: 'draw',
			name: 'Draw',
			output_type: 'image',
			parameters: [],
			medias: [],
			aspect_ratios: ['1:1'],
		})
		break
	case 'balance':
		answer({
			credits:
				process.env.PICA_TEST_HF_POOR === account
					? 0.1
					: process.env.PICA_TEST_HF_RICH === account
						? 1000
						: 120.5,
			subscription_plan_type: 'plus',
			free_gens: [],
		})
		break
	case 'estimate_image_cost':
		// A prompt that says "huge" costs more than an account has, but for the one in
		// PICA_TEST_HF_RICH.
		if (String(args.params?.prompt).includes('huge'))
			answer({ cost: { credits: 124 } })
		answer({ cost: { credits: 0.5, credits_exact: 0.5 } })
		break
	case 'generate_image':
		if (process.env.PICA_TEST_HF_BROKE === account)
			toolError('Insufficient credits: need 0.5, balance is 0.')
		if (process.env.PICA_TEST_HF_DEAF === account)
			refuse('MCP_TIMEOUT', 'Runtime Call timed out.', [
				`unknown higgsfield.generate_image server=higgsfield tool=generate_image account=${account}`,
			])
		answer({ results: [{ id: crypto.randomUUID(), status: 'pending' }] })
		break
	case 'media_upload': {
		const media_id = crypto.randomUUID()
		answer({
			uploads: [
				{ upload_url: `https://v3.fal.media/put/${media_id}`, media_id },
			],
		})
		break
	}
	case 'media_confirm':
		answer({ ok: true })
		break
	case 'job_status':
		answer({
			generation: {
				id: args.jobId,
				type: 'image',
				status: 'completed',
				results: {
					rawUrl: 'https://v3.fal.media/pixel.png',
					minUrl: 'https://v3.fal.media/pixel_min.webp',
				},
				payment: { source: 'credits', credits: 0.25 },
			},
		})
		break
	default:
		refuse('UNKNOWN_TOOL', `Unknown tool ${tool}`)
}
