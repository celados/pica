import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BoardStore } from '../../packages/cli/src/boards/store.ts'
import { sourceMapOf } from '../../packages/cli/src/live/history.ts'
import { typeOfUrl } from '../../packages/core/src/media-type.ts'
import { convert, landscape, seal, surf, vessel } from './art.ts'
import { script } from './script.ts'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'pica-viewer-')))
const name = '潮间 · Intertidal'
const db = new Database(join(home, 'ledger.db'))
// Only the public columns read by Live. No provider, account, scripts or jobs.
db.run(`CREATE TABLE files(sha256 PRIMARY KEY,content_type,bytes,width,height,fps);
CREATE TABLE attempts(id PRIMARY KEY,state,run_id,result,failure,trouble,cost_nano_usd,claimed_at,settled_at,dismissed_at);`)
const hash = (data: Uint8Array | string) =>
	createHash('sha256').update(data).digest('hex')
function asset(
	ext: string,
	data: Uint8Array | string,
	width?: number,
	height?: number,
) {
	const id = hash(data)
	const dir = join(home, 'files', id.slice(0, 2))
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(dir, id + '.' + ext), data)
	db.run('insert or ignore into files values(?,?,?,?,?,?)', [
		id,
		typeOfUrl('https://example.org/file.' + ext),
		Buffer.byteLength(data),
		width ?? null,
		height ?? null,
		ext === 'mp4' ? 30 : null,
	])
	return { $file: id }
}
const images = [0, 1, 2].map((i) =>
	asset(
		'jpg',
		convert(home, i + '.jpg', landscape(i), ['-i', '-', '-q:v', '2']),
		1440,
		960,
	),
)
const svg = asset('svg', seal, 960, 640)
const sounds = [0, 1].map((i) =>
	asset(
		'wav',
		convert(home, i + '.wav', surf(i), [
			'-f',
			's16le',
			'-ar',
			'24000',
			'-ac',
			'1',
			'-i',
			'-',
		]),
	),
)
const video = [0, 1].map((i) =>
	asset(
		'mp4',
		convert(home, i + '.mp4', new Uint8Array(), [
			'-i',
			join(home, i + '.jpg'),
			'-i',
			join(home, i + '.wav'),
			'-vf',
			"zoompan=z='1+on/900':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=180:s=864x576:fps=30",
			'-t',
			'6',
			'-c:v',
			'libx264',
			'-pix_fmt',
			'yuv420p',
			'-movflags',
			'+faststart',
		]),
		864,
		576,
	),
)
const pottery = [0, 1].map((i) => {
	const texture = convert(home, i + '.png', landscape(i), [
		'-i',
		'-',
		'-vf',
		'scale=256:256',
	])
	return asset('glb', vessel(texture, i === 1))
})
const segments = [
	{ start: 0, text: '岸边，细浪拍过礁石。' },
	{ start: 3, text: '水线退去，砂砾滚落。' },
	{ start: 6, text: '一阵风掠过松林。' },
	{ start: 9, text: '远处，又一层白沫。' },
]
type Row = {
	title: string
	model: string
	result: unknown
	parent?: number
	pointer?: string
	prompt?: string
	seed?: number
}
const data: Row[] = [
	...[
		'松青的群山，日出时薄雾刚散。',
		'赭红色的山脊，夕阳落在远处的岬角。用三层套色木刻表现退潮后的海湾，近景的礁石用深褐色，远处的山越过浅金色的雾，纸面保留细小的纤维和油墨不均的痕迹，画面上方留白。',
		'灰蓝色的海岸，清晨第一束光越过山口。',
	].map((prompt, i) => ({
		title: '山海之间',
		model: 'Woodcut',
		result: { image: images[i] },
		prompt,
	})),
	{ title: '潮汐印记', model: 'Vector', result: { image: svg } },
	{
		title: '听海',
		model: 'Field recordings',
		result: {
			audio: sounds[0],
			songs: sounds.map((audio, i) => ({
				audio,
				segments,
				cover: images[i],
				wav_audio: audio,
			})),
		},
	},
	{
		title: '远岫',
		model: 'Motion',
		result: {
			clips: video.map((v, i) => ({ video: v, last_frame: images[i] })),
		},
		parent: 3,
		pointer: '/image',
	},
	...pottery.map((glb, i) => ({
		title: '陶器习作',
		model: 'Stoneware',
		seed: [17, 83][i],
		prompt: '以远山的轮廓为釉色，做一只收口的陶瓶。',
		result: {
			model_urls: { glb, obj: asset('obj', '# clay ' + i + '\nv 0 0 0') },
			model_glb: glb,
		},
		parent: 4,
		pointer: '/image',
	})),
	{
		title: '海岸手记',
		model: 'Manuscript',
		result:
			'潮退以后，石头的颜色才显出来。\n\n清晨五点，我们沿着旧堤向东走。太阳还藏在山的背面，水面像一块没有上釉的陶片。脚下偶尔响起一声轻响，是两枚贝壳被浪推到一起。\n\n回到窑边时，我试着把那几层山色留在瓶身上。',
		parent: 5,
		pointer: '/songs/1/audio',
	},
	{ title: '分段', model: 'Transcript', result: { segments } },
	{
		title: '原始模型',
		model: 'Mesh',
		result: { mesh: asset('fbx', '; FBX 7.4.0 project file') },
	},
	{
		title: '无法读取',
		model: 'Study',
		result: { image: asset('png', 'truncated') },
	},
	{
		title: '图与文字',
		model: 'Draft',
		result: { image: images[2] },
	},
	{
		title: '图与文字',
		model: 'Draft',
		result: '海风吹到了山的另一面。',
	},
	{
		title: '附件与版本',
		model: 'Studio',
		prompt: '把潮退后的山色画在陶瓶上，釉面保留细小的砂点。',
		result: {
			model_glb: pottery[0],
			model_urls: { glb: pottery[0], obj: asset('obj', '# vessel') },
			animated_glb: pottery[1],
			thumbnail: images[1],
			description: '手绘釉色，深青叠在浅灰上。',
		},
	},
	{
		title: '训练文件',
		model: 'Weights',
		result: { weights: asset('safetensors', '{}') },
	},
]
const boards = new BoardStore(join(home, 'boards.db'))
const now = Date.now()
const board = boards.ensureBoard(home, name, now)
const trace = boards.startTrace({
	boardId: board.id,
	command: 'run',
	cwd: home,
	code: script,
	codeSha256: hash(script),
	perRunNanoUsd: 1e9,
	pid: process.pid,
	startedAt: now,
	runId: 'sample',
})
const statements = sourceMapOf(script, null)
for (const [index, row] of data.entries()) {
	const statement = statements.find((s) => s.title === row.title)
	if (!statement) throw new Error('The sample script lacks ' + row.title)
	const seq = index + 1
	const params = {
		prompt: row.prompt ?? row.title,
		seed: row.seed ?? 21,
		reference:
			index === 4
				? {
						$source: { kind: 'file', from: '海风.wav' },
						sha256: sounds[0]!.$file,
					}
				: undefined,
		source: row.parent
			? {
					$source: {
						kind: 'step',
						step: row.parent,
						pointer: row.pointer ?? '',
					},
				}
			: undefined,
	}
	boards.recordNode({
		traceId: trace.id,
		seq,
		model: row.model,
		take: 0,
		paramsJson: JSON.stringify(params),
		statement: statement.index,
		line: statement.line,
		title: row.title,
		variable: null,
		planKind: null,
		quoteNanoUsd: null,
		quoteBound: null,
		unpricedReason: null,
		allowedUnpriced: false,
		dependsOnUpstream: !!row.parent,
		jobId: 'sample' + seq,
		attemptId: String(seq),
	})
	db.run(
		"insert into attempts values(?,'done','sample',?,NULL,NULL,12000000,?,?,NULL)",
		[String(seq), JSON.stringify(row.result), now - 12000, now],
	)
}
boards.finishTrace({
	traceId: trace.id,
	endedAt: now,
	endReason: 'done',
	endCode: null,
	stoppedAt: null,
	fingerprint: null,
})
boards.close()
db.close()
if (process.argv.includes('--prepare')) console.log(home)
else {
	const result = Bun.spawnSync(
		[
			process.execPath,
			join(import.meta.dir, '../../packages/cli/dist/pica'),
			'live',
			'--board',
			name,
		],
		{
			cwd: home,
			env: { ...process.env, PICA_HOME: home, PICA_LIVE: '1' },
			stdout: 'ignore',
			stderr: 'inherit',
		},
	)
	process.exit(result.exitCode)
}
