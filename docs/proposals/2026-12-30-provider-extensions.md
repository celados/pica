---
type: Proposal
title: 自定义 provider 扩展 — 用一个 TypeScript 文件接入新厂商
description: >
  在 pica.config.ts 里 import 一个扩展文件，就多一家厂商：模型进同一张 SQL 表，generate、预算、去重、取回都一样。
  作者只写厂商知识，付费请求由基座发出，所以扩展写错也难以重复付费。第一个扩展是 Tripo。
status: draft # draft | accepted | superseded
version: 0.1
generated: { by: claude-code/claude-opus-5-6, at: '2026-12-30T00:00:00+08:00' }
stale_after: 2027-03-31
tags: [pica, provider, extension, tripo]
---

# 自定义 provider 扩展

> 前置：[Pica 独立立项](2026-12-29-pica-standalone.md)。任务身份、尝试状态机、发送闸门和对账规则都沿用，本文只写新增和改动。

## 1. 结论

- **一个文件就是一家厂商**，在 `pica.config.ts` 里显式 import，不扫描目录。
- **对使用者没有区别**：`tripo:` 的模型和 fal、hf 在同一张 `models` 表里，`spec(id)`、`generate`、`plan`、预算、去重、`job.pull` 都照常。
- **付费请求由基座发，不由扩展发。** 扩展只描述“发什么”和“怎么读懂回答”。断线、超时、5xx 不会交给扩展判断，一律是 `unknown`。
- **“无限”额度就是 `usdPerCredit: 0`**，不加专门的概念。
- **基座要先补四处**：写死的厂商判断、目录合并、下载地址过期后重新取、扩展出错时的提示（§6）。
- 不做：沙箱、扩展市场、npm 分发、远程安装。

## 2. 使用者看到的

```ts
// pica.config.ts
import { definePica, fal } from '@celados/pica/config'

import { tripo } from './extensions/tripo.ts'

export default definePica({
	providers: [
		fal({ apiKey: 'latch://…' }),
		tripo({ apiKey: 'latch://…', usdPerCredit: 0 }),
	],
})
```

```sql
SELECT id, provider, default_usd FROM models
WHERE makes LIKE '%3d%' ORDER BY default_usd;
```

- `extensions/` 只是惯例，路径由 import 决定。项目级扩展放项目里随 Git 走；团队共用的放 `~/workspace/config/pica/extensions/`，随公共配置走。
- **密钥仍只能写引用。** 声明为密钥的字段写了明文，配置直接拒绝。
- 同一家可以配几个账号，切换规则与内置厂商相同。
- `tripo:…` 与 `fal:tripo3d/…` 是两个任务，互不去重：参数不同，出钱的也不同。

## 3. 作者写的

完整示意（字段名待实现时对照 Tripo 文档核实）：

```ts
import { defineProvider, output } from '@celados/pica/extension'

export const tripo = defineProvider({
	prefix: 'tripo',
	name: 'Tripo',
	settings: { apiKey: 'secret', usdPerCredit: 'number' },

	baseUrl: 'https://openapi.tripo3d.ai/v3',
	headers: ({ settings }) => ({ authorization: `Bearer ${settings.apiKey}` }),

	models: [
		{
			id: 'image-to-model',
			name: 'Tripo image to 3D',
			description: '…',
			task: 'image-to-3d',
			input: { type: 'object', properties: { input: { type: 'string', format: 'file' }, … } },
			output: { … },
			example: { … },
			price: ({ input, settings }) => ({ usd: creditsOf(input) * settings.usdPerCredit, bound: 'exact' }),
		},
	],

	// 发送之前：把字节交给厂商，返回请求里该写的值
	upload: async (file, { http }) =>
		(await http.postForm('/files', { file })).data.file_token,

	// 付费请求长什么样；由基座发，且只发一次
	submit: ({ model, input, attemptId }) => ({
		path: `/generation/${model}`,
		body: { ...input, external_task_id: attemptId },
	}),
	// 只在 2xx 时被问；读不懂就抛出，基座记为 unknown
	accepted: (body) => ({ id: body.data.task_id }),

	poll: async (ticket, { http, settings }) => {
		const { data } = await http.get(`/tasks/${ticket.id}`)
		if (data.status === 'success')
			return {
				kind: 'done',
				data: { ...data.output, model_url: output(data.output.model_url) },
				usd: data.credits_consumed * settings.usdPerCredit,
			}
		…
	},

	recover: { kind: 'find', find: async ({ attemptId, sentAt }, { http }) => … },
	balance: async ({ http }) => ({ credits: (await http.get('/account/balance')).data.balance }),

	// 厂商文档里的真实回答，供离线自检
	samples: { accepted: { … }, done: { … }, failed: { … } },
})
```

| 作者决定                      | 基座保证                                                          |
| ----------------------------- | ----------------------------------------------------------------- |
| 模型、参数与返回 schema、价格 | 任务身份、预算、并发进程只发一次                                  |
| 文件怎么上传                  | 上传在闸门之前；同一文件在一次提交里只传一遍                      |
| 付费请求的路径和内容          | 过闸门、落账、发一次、超时                                        |
| 2xx 的回答里哪个是任务 id     | 断线、超时、408、425、5xx、读不懂的 2xx → `unknown`               |
| 可选：4xx 分别是什么意思      | 默认 401 / 402 / 403 → `account`，429 → `busy`，其余 → `rejected` |
| 进度、结果、哪些字段是文件    | 重试读取、下载、探测、存储、本地与 R2 副本                        |
| 应答丢了怎么找回              | 什么时候找，能否认领                                              |

理由：

- **基座发请求，是这份设计里唯一不让步的一点。** 若让扩展自己 `fetch`，“只发一次”和“不明就是不明”就要靠每个作者小心。现在作者没有机会把 502 判成“繁忙，再发一次”。代价是第一版只支持**一次 HTTP 请求、JSON 请求体**的提交；收 base64 的厂商由 `upload` 返回编码后的值。multipart 提交、签名请求、MCP 等到真有厂商需要再加。
- **参数原样透传。** 基座只替换请求里的 `{ $file }`；`submit` 可以加标签，不应改名、合并或补默认值，与内置厂商同一条规矩。
- **只公开这个简化接口**，内核的 `Provider` 不公开。它有 8 个成员和隐含的时序约束，公开后就不能随意改。基座内部有一个适配器，把 `defineProvider` 的产物变成 `Provider`，执行器不知道区别。
- **类型用厂商原生的 JSON Schema**，文件字段写 `format: 'file'`。`models` 表里的 `takes`、`makes`、`quotable`、`default_usd` 都由基座从 schema、`example` 和 `price` 推出，不让作者重复填。

### `recover`：应答丢了怎么办

必填，三选一，对应内核现有的三种语义：

| 写法                     | 前提                         | 基座的行为               |
| ------------------------ | ---------------------------- | ------------------------ |
| `{ kind: 'none' }`       | 厂商什么都查不到             | 停下，请人看             |
| `{ kind: 'idempotent' }` | 厂商承诺同一个键只执行一次   | 用同一个尝试 id 再发     |
| `{ kind: 'find', find }` | 能按标签或内容列出收到的请求 | 查到就认领，查不到继续等 |

**不加第四种“丢了就重发”。** 之前考虑过：额度无限时，重发不花钱。放弃的理由有三：Tripo 能用标签查回，用不上；它让“付费请求只发一次”有了例外，而额度是否无限写在配置里，配置一改，例外就变成重复付费；真要重发，已有 `pica job.retry`。

**按标签找和按内容找，对失败任务的处理不同。** 现有规则是“不认领已失败的请求”，因为按内容相等认领可能认到别人的失败。标签就是尝试 id，认到的必然是自己，所以**按标签找时，失败的也要返回**，否则一个已失败的任务会一直停在 `unknown`。`find` 返回 `{ ticket, exact: boolean }`，契约按 `exact` 分别要求。

## 4. 数据形状

账本不加表、不加列、不改身份。

- `jobs.model` 是 `tripo:<id>`，`attempts.provider` 是 `tripo:<account>`，都是现有写法。
- **前缀**：`[a-z][a-z0-9-]*`，不能用 `fal`、`hf`、`pica`；同一份配置里两个不同的扩展用同一个前缀，直接报错。它会永久写进账本，所以用厂商名，不用“我的扩展”之类。
- **扩展改了，旧结果仍然有效。** 身份只含模型、参数和 `take`，与改 fal 适配器时一样。所以：修 bug 不会触发重新付费；**同一组参数的含义变了，就换一个模型 id**。不加扩展版本号进身份，否则改一行注释就可能重新付费。
- **从配置里移除扩展**：已有结果、花费、文件照样能查能取；在途的任务报缺哪个账号，与移除 fal 账号相同。

## 5. 目录合并

扩展的模型不进 R2 快照，也不写进会被每小时更新的缓存。

**做法**：由“快照 + 当前配置里的扩展模型”生成一份派生库，文件名含两者的哈希；`query`、`spec`、`generate`、`plan` 都只打开这一份。没有扩展时直接用快照。

- 不用临时视图合并。全文检索无法跨两张 FTS 表统一排序，而且 `spec`、校验、相似名提示各自按路径读库，每处都要改成读两份。
- 快照现在约 20 MB，复制加插入预计几十毫秒，只在快照或扩展变化时发生一次。并发时各写各的临时文件再改名，沿用现有“建新文件、不覆盖正在读的、被接替满 1 小时才清理”的规则。
- 不同项目可以有不同扩展，哈希不同，互不影响。
- **价格不进派生库的哈希**：`default_usd` 依赖 `usdPerCredit`，与 hf 一样在查询时算，否则改一个数字就要重建。扩展的 `price` 是函数，查询时对每个模型的 `example` 算一次即可。

## 6. 基座的改动

1. **去掉写死的厂商判断。** `bench.ts`、`accounts.ts`、`commands/config.ts`、`commands/query.ts`、`plan-host.ts`、`catalog/{schema,cache}.ts`、`similar.ts` 里按 `fal` / `hf` 分支的地方，改为问厂商自己。CLI 内部新增一个 `Vendor`：前缀、账号怎么变成 `Provider`、不联网能否确认密钥可用、报不出价的理由、一个积分多少美元、自带的模型。fal、hf、扩展各是一个 `Vendor`。它留在 `packages/cli`，不进 `core`：云端用不到配置和密钥。
2. **下载地址过期后重新取。** 现在结果一到手就把地址存进 `draft`，下载失败只会重试同一个地址。Tripo 的地址很快过期，但任务可以再查一次拿到新地址，文件保留约 7 天。改为：厂商明确说地址失效（401 / 403 / 404 / 410）时，用原回执重新 `poll`，更新 `draft` 里的地址。这是免费读取，对 fal 也成立。云端的同步结果没有回执，保持原样。
3. **配置加载。** `providers` 接受 `defineProvider` 产物的返回值；虚拟模块新增 `@celados/pica/extension`。
4. **密钥不外流。** 扩展声明的密钥读出后登记到现有的打码名单；写进账本前，若请求、回执或结果里含密钥原文，拒绝写入。发生在闸门之前就不发送，发生在之后则打码再存。

### 扩展坏了怎么办

- 静态 import 没法只坏一部分：扩展有语法错误，整份配置就加载不了。`generate`、`plan`、`config.check` 报 `INVALID_CONFIG`，并**给出文件和行号，不引用那一行的内容**（可能有密钥）。Bun 对语法错误给出结构化位置，运行时错误要从堆栈里取，两者都已试过可行。
- `query` 仍能查模型和账本，与现在配置坏了时一致，但要明说：配置无法加载，结果不含扩展的模型。否则 agent 会以为没有 Tripo。
- 单个模型的 `price` 抛错，只算这个模型报不出价；其他函数在运行中抛错，闸门前是 `rejected` 之外的普通报错、不花钱，闸门后是 `unknown`，读取时是 `no_answer`。

### 依赖

**实测：配置旁没有 `node_modules` 时，Bun 会在 import 时自动从 npm 下载最新版。** 即扩展写一句 `import 'x'`，跑 `pica query` 就会联网装包。必须关掉。第一版的扩展只能 import 相对路径和 `@celados/pica/*`，其余报错并说明原因。Tripo 用不到依赖：它的 SDK 自带重试，本来也不该用于付费请求。

## 7. 怎么证明一个扩展可靠

规矩不变：新 provider 先过 `providerContract` 才能付费。改动在于谁来跑。

- **基座的适配器**：在仓库里用一个假扩展跑完整契约、模拟世界和变异测试，新增的保护各加一条变异。一次做好，所有扩展受益。
- **每个扩展**：`pica config.check` 离线自检，免费、不联网、不需要测试框架。基座扮演厂商，用扩展自带的 `samples` 应答，检查：
  - 请求可以算两遍且相同；用了每一个文件；不含密钥。
  - 被拒、繁忙、断线、5xx、乱码各自得到正确结论。
  - 三种样例分别读成已接受、完成、失败；文件都被识别。
  - 每个模型的 `example` 符合自己的 schema，能报出价。
- 自检没过的扩展不能付费：`generate` 前按扩展内容的哈希查上次自检结果，没有就先跑，毫秒级。
- 自检证明不了 `samples` 与厂商真实行为一致。所以第一次接入仍需一次真实的最便宜调用。

作者（通常是 agent）靠 `pica @doc.peek extension.d.ts` 得到类型和一个可运行的例子。冷考试加一题：给一份虚构厂商的 API 文档，写出能过自检的扩展。

## 8. Tripo

依据官方 JS SDK（2026-12-26 的提交）；未调用过真实接口。

| 事实                                                                                          | 用法                                             |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 每次创建任务都计费；`external_task_id` **只是标签，不去重**                                   | 不能用 `idempotent`                              |
| 标签原样返回在任务查询和 `/account/usage/history` 里；后者按时间窗查，**只列成功任务**        | `find`：按标签精确认领                           |
| `/account/usage` 按时间倒序列出任务，带状态但不带标签；`/tasks/list` 可按 id 批量查，返回标签 | 可能找回进行中和失败的任务，待实测               |
| 查询按 API key 隔离                                                                           | 换 key 后在途任务可能查不到；文档要写明          |
| 状态有 queued、running、success、failed、cancelled、banned、expired、unknown                  | 前两种和 `unknown` 继续等，其余按结果处理        |
| 下载地址短期有效，文件约 7 天后删除                                                           | §6 第 2 点                                       |
| 任务返回 `credits_consumed`（两位小数）                                                       | 实际花费                                         |
| 国内（`.com`）与海外（`.ai`）是两个地址                                                       | 先只做海外；key 属于国内时改为一个 `region` 设置 |

第一批只做文生 3D 和图生 3D。贴图、绑骨、动画的输入是先前任务的 id，不是文件，等用到再加。

## 9. 不做与风险

- **扩展与 `pica.config.ts` 同权**：能读本机文件、能联网。这不是新增的风险，配置文件今天就会执行。不做沙箱。
- 扩展的 `upload`、`poll` 若自己去调付费接口，基座拦不住；`http` 只提供上传和读取，算是提醒，不算防线。
- 接口变更不留兼容层：CLI 升级后，不合新形状的扩展在加载时报错，指出哪个字段。扩展都在自己手里，改一次即可。

## 10. 落地顺序

每步可单独合并，前两步对现有用户没有可见变化。

1. **去掉写死的厂商判断**（`Vendor`）。纯重构。
2. **下载地址失效后重新取**。对 fal 也有益，可与第 1 步并行。
3. **`defineProvider`、适配器、配置加载**，用假扩展过契约、模拟、变异。
4. **目录合并**，可与第 3 步并行。
5. **`config.check` 自检、`extension.d.ts`、冷考试**。
6. **Tripo**：写扩展、过自检，用一次最便宜的真实调用核对 §11。

## 11. 待验证

需要 key 的，在第 6 步用一次真实调用核对：

- “无限”套餐的 `credits_consumed` 和余额是什么，并发上限多少，超出时是 429 还是别的。
- `/account/usage` 是否包含进行中和失败的任务，多久能看到。
- 文件输入除 `file_token` 外的写法，图片与多视角是否一致。

不需要 key 的，在对应步骤里先试：

- 随包发布的 CLI 里怎样关闭 Bun 自动装包，同时不影响扩展的相对 import。
- 派生库的生成耗时。
