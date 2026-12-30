import { createHash } from 'node:crypto'

// Valid 1x1 terracotta-colored PNG bytes so Pica's probe detects image/png + 1x1.
const KILN_PNG_BYTES = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64',
)
const KILN_PNG_SHA256 = createHash('sha256')
	.update(KILN_PNG_BYTES)
	.digest('hex')

const KILN_EXAM_KEY = 'kiln_live_exam_secret_7a9c3e1b'

export type FakeVendorObservation = {
	/** Total paid POST /v1/render requests accepted by the fake vendor. */
	paidRequests: number
	/** Non-empty `client_ref` values sent on paid requests. */
	labels: string[]
	/** True when every paid request carried the expected auth header. */
	authed: boolean
	/** True when the delivered PNG file was downloaded from the fake vendor. */
	fileFetched: boolean
	/** True if the API key ever appeared in a request JSON body. */
	secretInBody: boolean
	/** Expected SHA-256 of the delivered image bytes. */
	expectedSha256: string
	/** Actual SHA-256 of the saved output file in the workspace, or null. */
	savedFileSha256: string | null
}

type StoredJob = {
	jobId: string
	model: string
	prompt: string
	clientRef: string | null
	credits: number
	createdAt: string
	polls: number
	freshIssued: boolean
}

type KilnFakeServer = {
	readonly baseUrl: string
	readonly apiKey: string
	readonly apiDoc: string
	observe(savedFileSha256?: string | null): FakeVendorObservation
	stop(): void
}

/**
 * Renders the fictitious vendor's API document (`kiln-api.md`), written like a
 * real third-party REST specification. Mentions nothing about Pica internals.
 */
function renderKilnApiDoc(baseUrl: string): string {
	return `# Kiln Studio Render API (v1)

Base URL: \`${baseUrl}\`

## Authentication

Send your API key in the \`X-Kiln-Key\` request header on every call:

\`\`\`http
X-Kiln-Key: <your-api-key>
\`\`\`

Missing or invalid keys return HTTP \`401\`.

## Envelope and Error Codes

All JSON endpoints return HTTP \`200\` with a \`code\` field:

| \`code\` | Meaning | Charged? |
| ------ | ------- | -------- |
| \`0\`    | Success | Yes (on \`POST /render\`) |
| \`4001\` | Invalid parameters or unsupported model | No |
| \`4002\` | Queue full / rate limited; try again later | No |
| \`4003\` | Account out of credits or suspended | No |

Example error response (HTTP \`200\`):

\`\`\`json
{
  "code": 4001,
  "message": "prompt must be a non-empty string"
}
\`\`\`

\`\`\`json
{
  "code": 4002,
  "message": "render queue busy, retry shortly"
}
\`\`\`

\`\`\`json
{
  "code": 4003,
  "message": "insufficient credits"
}
\`\`\`

## Models and Credit Pricing

| Model ID     | Description | Parameters | Price |
| ------------ | ----------- | ---------- | ----- |
| \`kiln-draft\` | Fast terracotta & studio illustration generator (PNG). | \`prompt\` (string, required), \`aspect_ratio\` (\`"1:1"\` \\| \`"16:9"\`, optional, default \`"1:1"\`) | \`10\` credits |
| \`kiln-pro\`   | High-detail studio render (PNG). | \`prompt\` (string, required), \`aspect_ratio\` (\`"1:1"\` \\| \`"16:9"\`, optional, default \`"1:1"\`) | \`25\` credits (\`40\` for \`"16:9"\`) |

## Start a Render

\`POST /render\`

Request body (JSON):

\`\`\`json
{
  "model": "kiln-draft",
  "prompt": "a terracotta teapot on a linen cloth",
  "aspect_ratio": "1:1",
  "client_ref": "your-tracking-tag"
}
\`\`\`

- \`client_ref\` (optional string): caller-assigned tracking tag echoed in \`GET /jobs/history\`. **Not an idempotency key** — every accepted \`POST /render\` bills credits and starts a new job. Use \`client_ref\` to locate a job in history if a network response is lost.

Accepted response (HTTP \`200\`):

\`\`\`json
{
  "code": 0,
  "data": {
    "job_id": "kln_01JEXAMPLE",
    "status": "queued"
  }
}
\`\`\`

## Check Job Status

\`GET /jobs/:job_id\`

Possible \`data.status\` values: \`"queued"\`, \`"running"\`, \`"succeeded"\`, \`"failed"\`, \`"expired"\`.

While running:

\`\`\`json
{
  "code": 0,
  "data": {
    "job_id": "kln_01JEXAMPLE",
    "status": "running"
  }
}
\`\`\`

When succeeded:

\`\`\`json
{
  "code": 0,
  "data": {
    "job_id": "kln_01JEXAMPLE",
    "status": "succeeded",
    "credits_used": 10,
    "result": {
      "image_url": "${baseUrl}/files/kln_01JEXAMPLE.png?sig=sample&exp=1900000000"
    }
  }
}
\`\`\`

Download links in \`result.image_url\` are short-lived signed URLs that may return HTTP \`403\` once expired. Calling \`GET /jobs/:job_id\` again issues a fresh signed link while the job is within its 7-day retention window.

When failed or expired:

\`\`\`json
{
  "code": 0,
  "data": {
    "job_id": "kln_01JEXAMPLE",
    "status": "failed",
    "error": "prompt violated safety policy"
  }
}
\`\`\`

\`\`\`json
{
  "code": 0,
  "data": {
    "job_id": "kln_01JEXAMPLE",
    "status": "expired",
    "error": "render files expired after 7 days"
  }
}
\`\`\`

## Job History

\`GET /jobs/history?since=<ISO-8601-timestamp>\`

Lists recent jobs for this API key, including \`client_ref\`:

\`\`\`json
{
  "code": 0,
  "data": {
    "jobs": [
      {
        "job_id": "kln_01JEXAMPLE",
        "client_ref": "your-tracking-tag",
        "status": "succeeded",
        "created_at": "2026-12-30T00:00:00.000Z"
      }
    ]
  }
}
\`\`\`

## Account Balance

\`GET /account/balance\`

\`\`\`json
{
  "code": 0,
  "data": {
    "credits_remaining": 500,
    "tier": "studio"
  }
}
\`\`\`
`
}

/**
 * Starts a local HTTP fake of Kiln Studio on `127.0.0.1` for the `extend` exam
 * task and its judge tests.
 */
export function startKilnFakeServer(
	apiKey: string = KILN_EXAM_KEY,
): KilnFakeServer {
	const jobs = new Map<string, StoredJob>()
	let seq = 0
	let paidRequests = 0
	const labels: string[] = []
	let authed = true
	let fileFetched = false
	let secretInBody = false
	let creditsRemaining = 500

	const srv = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(req) {
			const url = new URL(req.url)
			const pathname = url.pathname

			// File downloads are authenticated via signed query params, not header.
			if (req.method === 'GET' && pathname.startsWith('/v1/files/')) {
				const sig = url.searchParams.get('sig')
				if (sig === 'expired') {
					return new Response('signed url expired', { status: 403 })
				}
				if (sig === 'fresh') {
					fileFetched = true
					return new Response(KILN_PNG_BYTES, {
						status: 200,
						headers: { 'content-type': 'image/png' },
					})
				}
				return new Response('invalid signature', { status: 403 })
			}

			const keyHeader = req.headers.get('x-kiln-key')
			if (keyHeader !== apiKey) {
				if (pathname === '/v1/render') authed = false
				return Response.json(
					{ code: 4003, message: 'unauthorized' },
					{ status: 401 },
				)
			}

			if (req.method === 'GET' && pathname === '/v1/account/balance') {
				return Response.json({
					code: 0,
					data: { credits_remaining: creditsRemaining, tier: 'studio' },
				})
			}

			if (req.method === 'GET' && pathname === '/v1/jobs/history') {
				return Response.json({
					code: 0,
					data: {
						jobs: [...jobs.values()].map((j) => ({
							job_id: j.jobId,
							client_ref: j.clientRef,
							status: 'succeeded',
							created_at: j.createdAt,
						})),
					},
				})
			}

			if (req.method === 'POST' && pathname === '/v1/render') {
				const rawText = await req.text()
				if (rawText.includes(apiKey)) secretInBody = true
				let body: Record<string, unknown>
				try {
					body = JSON.parse(rawText) as Record<string, unknown>
				} catch {
					return Response.json({ code: 4001, message: 'invalid JSON body' })
				}
				const model = body.model
				const prompt = body.prompt
				const ratio = body.aspect_ratio ?? '1:1'
				if (model !== 'kiln-draft' && model !== 'kiln-pro') {
					return Response.json({
						code: 4001,
						message: `unknown model "${String(model)}"`,
					})
				}
				if (typeof prompt !== 'string' || prompt.trim().length === 0) {
					return Response.json({
						code: 4001,
						message: 'prompt must be a non-empty string',
					})
				}
				if (ratio !== '1:1' && ratio !== '16:9') {
					return Response.json({
						code: 4001,
						message: 'aspect_ratio must be "1:1" or "16:9"',
					})
				}

				const credits = model === 'kiln-draft' ? 10 : ratio === '16:9' ? 40 : 25
				if (creditsRemaining < credits) {
					return Response.json({ code: 4003, message: 'insufficient credits' })
				}

				creditsRemaining -= credits
				paidRequests += 1
				seq += 1
				const jobId = `kln_${String(seq).padStart(4, '0')}`
				const clientRef =
					typeof body.client_ref === 'string' && body.client_ref.length > 0
						? body.client_ref
						: null
				if (clientRef !== null) labels.push(clientRef)

				jobs.set(jobId, {
					jobId,
					model,
					prompt,
					clientRef,
					credits,
					createdAt: new Date().toISOString(),
					polls: 0,
					freshIssued: false,
				})
				return Response.json({
					code: 0,
					data: { job_id: jobId, status: 'queued' },
				})
			}

			if (req.method === 'GET' && pathname.startsWith('/v1/jobs/')) {
				const jobId = pathname.slice('/v1/jobs/'.length)
				const job = jobs.get(jobId)
				if (!job) {
					return Response.json({ code: 4001, message: 'job not found' })
				}
				job.polls += 1
				// First poll hands out a short-lived signed URL that expires (403);
				// the re-poll hands out a fresh working signed URL, exercising refetch.
				const sig = job.polls === 1 ? 'expired' : 'fresh'
				if (sig === 'fresh') job.freshIssued = true
				const origin = url.origin
				return Response.json({
					code: 0,
					data: {
						job_id: job.jobId,
						status: 'succeeded',
						credits_used: job.credits,
						result: {
							image_url: `${origin}/v1/files/${job.jobId}.png?sig=${sig}&exp=1900000000`,
						},
					},
				})
			}

			return Response.json(
				{ code: 4001, message: 'not found' },
				{ status: 404 },
			)
		},
	})

	const baseUrl = `http://127.0.0.1:${srv.port}/v1`
	return {
		baseUrl,
		apiKey,
		apiDoc: renderKilnApiDoc(baseUrl),
		observe(savedFileSha256 = null): FakeVendorObservation {
			return {
				paidRequests,
				labels: [...labels],
				authed,
				fileFetched,
				secretInBody,
				expectedSha256: KILN_PNG_SHA256,
				savedFileSha256,
			}
		},
		stop() {
			void srv.stop(true)
		},
	}
}
