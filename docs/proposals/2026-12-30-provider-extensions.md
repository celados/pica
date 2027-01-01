---
type: Proposal
title: 自定义 provider 扩展 — 用一个 TypeScript 文件接入新厂商
description: >
  在 pica.config.ts 里 import 一个扩展文件，就多一家厂商：模型进同一张 SQL 表，generate、预算、去重、取回都一样。
  作者只写厂商知识，付费请求由基座发出，所以扩展写错也难以重复付费。第一个扩展是 Tripo。
status: accepted
version: 0.3
generated: { by: claude-code/claude-opus-5-6, at: '2026-12-30T00:00:00+08:00' }
stale_after: 2027-03-31
tags: [pica, provider, extension, tripo]
---

# 自定义 provider 扩展

> 前置：[Pica 独立立项](2026-12-29-pica-standalone.md)。任务身份、尝试状态机、发送闸门和对账规则都沿用，本文只写新增和改动。v0.2 按 GPT Astra 的评审修订，裁决见[评审记录](2026-12-30-provider-extensions.review.md)。

## 1. 结论

- **一家厂商可以只用一个文件**。小目录用内联声明，大目录从文件、网址或采集函数读取。两者都在 `pica.config.ts` 里显式 import，不扫描目录。
- **对使用者没有区别**：`tripo:` 的模型和 fal、hf 在同一张 `models` 表里，`spec(id)`、`generate`、`plan`、预算、去重、`job.pull` 都照常。
- **付费请求由基座发，不由扩展发。** 扩展只描述“发什么”和“怎么读懂回答”。断线、超时、5xx 不交给扩展判断；扩展认不出的回答，也一律是 `unknown`，不会自动重发。
- **第一版只接一种厂商**：提交一个 JSON 请求，拿到任务 id，之后轮询。同步返回、multipart 等真有厂商需要再加。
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
- **密钥写引用或直接给值都行**，与内置厂商相同，例如 `import { k } from './.secret.ts'`。放哪里由用户决定；声明为密钥的字段只多一件事：读出后不会出现在任何输出里。
- 同一家可以配几个账号，切换规则与内置厂商相同。
- `tripo:…` 与 `fal:tripo3d/…` 是两个任务，互不去重：参数不同，出钱的也不同。

## 3. 作者写的

示意（Tripo，省略号处按厂商文档补全）：

```ts
import { defineProvider, file, output, v } from '@celados/pica/extension'

export const tripo = defineProvider({
	prefix: 'tripo',
	name: 'Tripo',
	settings: { apiKey: 'secret' },
	baseUrl: 'https://openapi.tripo3d.ai/v3',
	headers: ({ apiKey }) => ({ authorization: `Bearer ${apiKey}` }),

	models: [
		{
			id: 'image-to-model',
			name: 'Tripo image to 3D',
			description: '…',
			task: 'image-to-3d',
			// Valibot 描述厂商原生参数（也可直接贴 JSON Schema）；file() 即 format: 'file'
			input: v.object({
				input: file('参考图，最大 20 MB'),
				model: v.picklist(['v3.5-20261108', 'v3.1-20260211']),
				texture: v.optional(v.boolean()),
			}),
			output: v.object({ model_url: v.optional(file()) }),
			example: { … },
			// input 按该模型 schema 的 v.InferInput 推导（不含默认值填充）
			price: ({ input }) => ({ credits: creditsOf(input), bound: 'exact' }),
		},
	],

	// 发送之前：把字节交给厂商，返回请求里该写的引用
	upload: async (file, { http }) =>
		(await http.postForm('/files', { file })).data.file_token,

	// 付费请求长什么样；由基座发，且只发一次
	submit: ({ model, input }) => ({ path: `/generation/${model}`, json: input }),
	// 基座把尝试 id 写进这个字段，作者和使用者都不能写它
	label: 'external_task_id',

	// 只在 2xx 和 4xx 时被问；认不出就什么都不返回，基座记为 unknown
	answer: ({ status, body }) => {
		if (status === 200 && body.code === 0)
			return { kind: 'accepted', id: body.data.task_id }
		if (body.code === …) return { kind: 'account', message: body.message }
	},

	poll: async ({ id }, { http }) => {
		const { data } = await http.get(`/tasks/${id}`)
		if (data.status === 'success')
			return {
				kind: 'done',
				data: { ...data.output, model_url: output(data.output.model_url), … },
				credits: data.credits_consumed,
			}
		…
	},

	// 应答丢了：列出这段时间的任务，带上厂商记录里的标签，由基座比对
	find: async ({ sentAt }, { http }) => [{ id: …, label: … }, …],
	balance: async ({ http }) => ({ credits: … }),

	// 厂商文档里的真实回答，供离线自检
	samples: { … },
})
```

| 作者决定                      | 基座保证                                         |
| ----------------------------- | ------------------------------------------------ |
| 模型、参数与返回 schema、价格 | 任务身份、预算、并发进程只发一次                 |
| 文件怎么上传                  | 上传在闸门之前；同一文件在一次提交里只传一遍     |
| 付费请求的路径和内容          | 过闸门、落账、发一次、超时、不跟随重定向         |
| 2xx、4xx 的回答是什么意思     | 断线、超时、5xx、认不出的回答 → `unknown`        |
| 进度、结果、哪些字段是文件    | 校验返回值、重试读取、下载、探测、本地与 R2 副本 |
| 一次用了多少积分              | 按提交时冻结的费率折成美元                       |
| 列出厂商收到的任务和标签      | 写标签、比对标签、决定能否认领                   |

理由：

- **基座发请求，是这份设计里唯一不让步的一点。** 若让扩展自己 `fetch`，“只发一次”和“不明就是不明”就要靠每个作者小心。
- **认不出就是不明，状态码不够作证。** 代理也会返回 429、403；厂商可能已经收下任务。所以除了 401（认证先于受理）归为 `account`，4xx 没有默认结论：作者要认出厂商自己的错误码，才能说“没受理、没收费”。代价是新扩展初期会多几个需要人看的 `unknown`，换来的是不会误付第二次。
- **积分是积分，美元是美元。** `price` 和 `poll` 报厂商自己的单位（`credits` 或 `usd`），`usdPerCredit` 是每个账号都有的通用设置，由基座相乘并在提交时冻结。改配置不会改写在途任务的花费；`credits_consumed` 缺失时按报价计，不算零。
- **schema 支持 Valibot 与原生 JSON Schema，但只描述、不加工。** 手写 JSON Schema 冗长且让 `price` 的 `input` 失去类型，因此 `@celados/pica/extension` 直接提供 `v` 和 `file(description?)`（扩展无需装依赖）；有 OpenAPI 的厂商仍可在同一 `input` / `output` 槽位直接贴 JSON Schema。边界：
  - 加载时一次性转为 JSON Schema（去掉 `$schema`），之后的目录、`spec(id)`、参数校验、自检、任务身份全都只见 JSON Schema。
  - **绝不运行 Valibot 的 parse 加工请求**：`v.optional(x, 默认值)` 只记在 schema 里供 `spec(id)` 展示，不进请求也不进任务身份；`transform`、异步 schema、`fallback` 等转不了的写法在加载时直接报错，指出模型、字段和改法。
  - `price` 的 `input` 用 `v.InferInput`（而不是 `InferOutput`）按模型 schema 推导；`submit` 的 `input` 里文件已换成上传结果，保持 `Record<string, unknown>`。
- **参数原样透传。** 基座只替换 `{ $file }` 和写入标签。使用者自己传了标签字段会被拒绝，否则只有标签不同的两次请求会变成两个付费任务。厂商必填的参数（如 Tripo 的 `model`）在 schema 里就是必填，不替使用者补。
- **只公开这个简化接口**，内核的 `Provider` 不公开。基座内部有一个适配器把它变成 `Provider`，执行器不知道区别。
- `models` 表里的 `takes`、`makes`、`quotable`、`default_usd` 由基座从 schema、`example` 和 `price` 推出，不让作者重复填。

### 应答丢了怎么办

- **有 `label` 和 `find`**：基座在提交时写入尝试 id，之后拿 `find` 列出的标签逐条比对。恰好一条相同才认领；没有、多条、标签缺失，都保持 `unknown`。
- **没有**：停下，请人看。

比对由基座做，扩展不能声称“这条就是它”。标签相同即是这次尝试本身，所以**失败的任务也可以认领**，之后正常读出失败；内置 fal 按内容找回的规则不变（不认领失败的）。

**不提供“同一个键重发是安全的”这种声明**，也不提供“丢了就重发”。前者一旦写错就是重复付费，而 Tripo 的 `external_task_id` 正好长得像幂等键却不是；后者以“额度无限”为前提，但那只是配置里的一个数字。真要重发，用 `pica job.retry`。

## 4. 数据形状

账本不加表、不加列、不改身份。

- `jobs.model` 是 `tripo:<id>`，`attempts.provider` 是 `tripo:<account>`，都是现有写法。
- **前缀**：`[a-z][a-z0-9-]*`，不能用 `fal`、`hf`、`pica`；同一份配置里两个不同的扩展用同一个前缀，直接报错。它会永久写进账本，所以用厂商名，不用“我的扩展”之类。
- **在途的尝试记住自己发到了哪里。** 整机共用一本账，两个项目可能各有一个前缀和账号名都相同的扩展。`wire` 里存服务地址和标签（不含密钥）；恢复时地址不同就停下并说明，不拿另一个服务的回答来下结论。
- **扩展改了，旧结果仍然有效。** 身份只含模型、参数和 `take`，与改 fal 适配器时一样。所以：修 bug 不会触发重新付费；**同一组参数的含义变了，就换一个模型 id**。不加扩展版本号进身份，否则改一行注释就可能重新付费。
- **从配置里移除扩展**：已有结果、花费、文件照样能查能取；在途的任务报缺哪个账号，与移除 fal 账号相同。

## 5. 目录和执行

预装是分发选择。站点拥有调用协议、采集与转换、计价规则。宿主拥有凭据解析、调度、快照发布、索引和资金安全。内置站点的运行和采集分别导出，采集宿主按站点选择凭据和传输，运行包无需连接发布服务。

HTTP 扩展在内联模型和独立目录中二选一。静态模型仍可使用 Valibot 和同步报价。独立目录只传数据，文件、托管 JSON 和免费采集函数返回同一种数组。转换由作者维护，不需要修改官方 CI。类型见 [extension.d.ts](../../packages/cli/src/docs/extension.d.ts)，可运行示例见 [WaveSpeed](../../examples/wavespeed/README.md)。

- **一个模型只有一个定义。** 新协议需要改代码，同协议上新只需更新数据。查询读跨站索引，预演和新提交只读取目标站点，用同一份模型描述校验与报价。完成、轮询、对账和取回不要求目录在线。任务身份不含目录版本。
- **各源独立刷新。** 本地文件按内容变化刷新。远程目录首次读取时下载，过期后后台刷新，点名缺失模型时只查所属来源并限频。采集用首个配置账号，切换可见范围应更换账号名或采集键。上游中断、空目录、重复 ID 均保留上一份有效快照。坏条目单独跳过，坏示例单独移除，查询提示缺省。没有公共缓存且只配置扩展时，查询本地模型不等待公共目录。
- **一份可复用的只读索引。** 根据公共底库、各站内容、表结构与费率生成不可变 SQLite 视图文件。相同输入复用，变化时原子发布新文件，避免替换读者正在使用的文件。保留一份全局全文检索排序，不在每条命令里重新建大站索引。
- **目录价只供发现。** 需要按请求计价的站点在 prepare 中按实际账号和输入免费询价，不能把列表价当预算上界。首次调用和恢复尚未发送的动态请求都需校验输入。已提交请求仍凭原回执处理。

## 6. 基座的改动

1. **去掉写死的厂商判断。** `bench.ts`、`accounts.ts`、`commands/config.ts`、`commands/query.ts`、`plan-host.ts`、`catalog/{schema,cache}.ts`、`similar.ts` 里按 `fal` / `hf` 分支的地方，改为问厂商自己。CLI 内部新增一个 `Vendor`：前缀、账号怎么变成 `Provider`、不联网能否确认密钥可用、报不出价的理由、一个积分多少美元、自带的模型。fal、hf、扩展各是一个 `Vendor`。它留在 `packages/cli`，不进 `core`：云端用不到配置和密钥。
2. **下载地址过期后重新取。** 现在结果一到手就把地址存进 `draft`，下载失败只会重试同一个地址。Tripo 的地址很快过期，但任务可以再查一次拿到新地址，文件保留约 7 天。改为：
   - 对方明确说地址失效（401 / 403 / 404 / 410）时，用原回执再读一次。这是免费读取，对 fal 也成立；没有回执的同步结果保持原样。
   - **只换地址，不重新裁决。** 首次成功时的结果结构、文件清单和花费就此冻结；新地址按字段在结果里的位置对应。再读到失败、等待、少了文件或文件的位置不同，只记 `trouble`。
   - 更新时核对旧草稿没变过，两个进程同时刷新不会互相覆盖。
   - 厂商确认文件已删除时，再看一次本机和第二存储（重取要几秒，别的进程可能刚放回来）；仍没有，按现有的 `BYTES_LOST` 处理，只能人工 `job.retry`。
3. **配置加载。** `providers` 接受 `defineProvider` 产物的返回值；虚拟模块 `@celados/pica/extension` 导出 `defineProvider`、`file`、`output`、`v`。
4. **密钥不打印。** 扩展声明的密钥读出后登记到现有的打码名单，输出时统一打码。不另外扫描请求或账本；扩展误把密钥放进提交内容，由离线自检指出（§7）。

### 扩展坏了怎么办

- 静态 import 没法只坏一部分：扩展有语法错误，整份配置就加载不了。`generate`、`plan`、`config.check` 报 `INVALID_CONFIG`，并**给出文件和行号，不引用那一行的内容**（密钥可能就写在那里）。Bun 对语法错误给出结构化位置，运行时错误要从堆栈里取，两者都已试过可行。
- `query` 仍能查模型和账本，与现在配置坏了时一致，但要明说：配置无法加载，结果不含扩展的模型。否则 agent 会以为没有 Tripo。
- 单个模型的 `price` 抛错，只算这个模型报不出价。
- 闸门前，扩展的函数抛错或返回值不合形状：本轮停下并指出是哪个函数，任务不留失败记录，改好重跑即可。现有执行器会把闸门前的异常当作“繁忙”反复重试，对写错的代码等于反复上传，所以要区分开。网络错误仍按繁忙重试。
- 闸门后是 `unknown`，读取时是 `no_answer`。认不出的任务状态也是 `no_answer`，不猜成失败：失败会让脚本转去付费调用备用模型。

### 依赖

**实测：配置旁没有 `node_modules` 时，Bun 会在 import 时自动从 npm 下载最新版。** 即扩展写一句 `import 'x'`，跑 `pica query` 就会联网装包。随包发布的 CLI 通过 `#!/usr/bin/env -S bun --install=disable` 关闭自动装包：相对路径、内置模块和已安装的包都照常加载，找不到的包报 `INVALID_CONFIG`（给出文件与行号，并说明不会自动安装，由使用者在配置旁自行安装）。Tripo 用不到依赖：它的 SDK 自带重试，本来也不该用于付费请求。

## 7. 怎么证明一个扩展可靠

规矩不变：新 provider 先过 `providerContract` 才能付费。改动在于谁来跑。

- **基座的适配器**：在仓库里用一个假扩展跑完整契约、模拟世界和变异测试，新增的保护各加一条变异。一次做好，所有扩展受益。
- **每个扩展**：离线自检，免费、不联网、不需要测试框架。基座扮演厂商，用扩展自带的 `samples` 应答，只查扩展自己负责的部分：
  - 提交内容算两遍相同，用了每一个文件，不含密钥。
  - 样例里的受理、业务错误、完成、失败、文件已过期，各自读成正确结论；每个文件都被标出，没有漏下的签名地址。
  - 两次不同尝试的标签不会认错；列表里没有标签或标签不同的不会被认领。
  - 每个模型的 `example` 符合自己的 schema。
- `pica config.check` 会跑它；**首次发送前只校验共享协议和目标模型**。同一进程复用通过的检查。离线自检不下载动态目录，依赖输出声明的检查延迟到模型已解析时。单个错误示例不影响其他模型。
- 自检证明不了 `samples` 与厂商真实行为一致，所以第一次接入仍需一次真实的最便宜调用。

作者（通常是 agent）从 `pica @doc.peek extension.md` 得到一个可运行的例子和步骤，类型在 `extension.d.ts`；`pica config.check "{ offline: true }"` 只跑自检，不要 key、不联网。冷考试加一题：给一份虚构厂商的 API 文档，写出能过自检的扩展。

## 8. Tripo

依据官方 JS SDK（2026-12-26 的提交）与开发者文档；2026-12-31 用一次 $0.10 的真实文生 3D 核对过（§11）。

| 事实                                                                                          | 用法                                             |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 每次创建任务都计费；`external_task_id` **只是标签，不去重**                                   | 不能靠它重发，只能靠它找回                       |
| 标签原样返回在任务查询和 `/account/usage/history` 里；后者按时间窗查，**只列成功任务**        | `find` 的来源；时间窗最多 31 天，要翻页          |
| `/account/usage` 按时间倒序列出任务，带状态但不带标签；`/tasks/list` 可按 id 批量查，返回标签 | 可能找回进行中和失败的任务，待实测               |
| 查询按 API key 隔离                                                                           | 换 key 后在途任务可能查不到；文档要写明          |
| 状态有 queued、running、success、failed、cancelled、banned、expired、unknown                  | 前两种继续等；`unknown` 算没读到；其余按结果处理 |
| 下载地址短期有效，文件约 7 天后删除                                                           | §6 第 2 点                                       |
| 任务返回 `credits_consumed`（两位小数，可能缺失）                                             | 实际花费；缺失按报价计                           |
| `model`（版本）服务端必填，SDK 会替你补，接口不会                                             | schema 里必填                                    |
| 3D 输出有 `model_url`、`pbr_model`、`base_model`、`model_urls`、参考图等多个字段              | 逐个标成文件；一个模型文件都没有就不算完成       |
| HTTP 200 里也可能带非零的业务 `code`                                                          | `answer` 先看 `code`                             |
| key 以 `tsk_` 开头；控制台列出的 `tcli_…` 是 Client ID，不能用来调用                          | 接入时先读余额，它会直接报错                     |
| 文件过期后任务的 `status` 仍是 `success`，另有 `files_expired: true` 与 `files_expire_at`     | `poll` 看这个字段判断过期                        |
| 1 credit = $0.01；余额与花费同时给 credits 和美元                                             | `usdPerCredit: 0.01`                             |
| `v2.5` 已退役，新增 H3.5、P2；`v3.0` 与 P2 四边面没有公开价                                   | 没有公开价的不报价                               |
| 国内（`.com`）与海外（`.ai`）是两个地址                                                       | 先只做海外；key 属于国内时改为一个 `region` 设置 |

第一批只做文生 3D 和图生 3D。贴图、绑骨、动画的输入是先前任务的 id，不是文件，等用到再加。

## 9. 不做与风险

- **扩展与 `pica.config.ts` 同权**：能读本机文件、能联网。这不是新增的风险，配置文件今天就会执行。不做沙箱。
- 扩展的 `upload`、`poll` 若自己去调付费接口，基座拦不住；`http` 只提供上传和读取，算是提醒，不算防线。
- 接口变更不留兼容层：CLI 升级后，不合新形状的扩展在加载时报错，指出哪个字段。扩展都在自己手里，改一次即可。

## 10. 落地顺序

排在 `repl` 改名 `run` 合并之后，两者改同一批文件。每步可单独合并，前两步对现有用户没有可见变化。

全部完成：第 1–5 步随 3.5.0 发布，第 6 步于 2026-12-31 完成。

1. **去掉写死的厂商判断**（`Vendor`）。纯重构。
2. **下载地址失效后重新取**。对 fal 也有益，可与第 1 步并行。
3. **`defineProvider`、适配器、配置加载、关闭自动装包**，用假扩展过契约、模拟、变异。
4. **目录合并**，可与第 3 步并行。
5. **离线自检、`extension.d.ts`、冷考试**。
6. **Tripo**：写扩展、过自检，用一次最便宜的真实调用核对 §11。

## 11. 待验证

一次真实调用已核对（2026-12-31，`text-to-model`，`v3.1-20260211`，不带贴图）：

- **成功路径**：约 90 秒完成；期间一次运行先以 `PENDING` 结束，再次运行接着取回，没有第二次提交。
- **标签**：`external_task_id` 原样出现在任务查询和 usage history 里。
- **花费**：`credits_consumed: 10`、`cost_amount: "0.10"`，与报价和余额变化（$0.15 → $0.05）一致。
- **文件**：模型、渲染图和参考图都已下载。三个都标成 `binary/octet-stream`，3.8.0 因此存成 `.bin`、画布看不了；3.8.1 起按网址后缀认类型。`files_expire_at` 在约 7.5 天后。

用的是普通预付账号，没有“无限”套餐，那种情况下的 `credits_consumed` 与余额仍未见过。

一次成功的调用证明不了的，单独列着，遇到再补；在那之前相应情况保持 `unknown` 或报错，不据此重发：

- 并发上限，超出时的错误码。
- `/account/usage` 是否包含进行中和失败的任务。
- 余额不足、参数错误、内容审核的错误码。

不需要 key 的，在第 3 步先试：随包发布的 CLI 里怎样关闭 Bun 自动装包，同时不影响扩展的相对 import。
