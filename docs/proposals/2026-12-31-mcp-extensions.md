---
type: Proposal
title: 走 MCP 的扩展 — 让扩展接入只有 MCP 的厂商额度
description: >
  扩展除了 HTTP，还可以走本机 mcpx 里已登录的 MCP 服务。付费的工具调用仍由基座发、只发一次。
  第一个是 Tripo Studio（`tripo-mcp`），用会员额度；原来的 Tripo 扩展改名 `tripo-api`。
status: accepted
version: 0.2
generated: { by: claude-code/claude-opus-5-6, at: '2026-12-31T00:00:00+08:00' }
stale_after: 2027-03-31
tags: [pica, provider, extension, mcp, tripo]
---

# 走 MCP 的扩展

> 前置：[自定义 provider 扩展](2026-12-30-provider-extensions.md)。没写到的都沿用它。v0.2 按 GPT Astra 的评审修订，裁决见 §11。

## 1. 为什么

Tripo 有两份互不相通的额度：开发者 API 的预付余额，和 Studio 会员的 credits。会员额度只能从网页或 Studio MCP 花。`defineProvider` 只会 HTTP，接不了。

## 2. 结论

- **同一个 `defineProvider`，两种通道二选一**：写 `baseUrl` 是 HTTP，写 `mcp` 是 MCP。模型、价格、`poll` 的结果、自检、目录、去重都不变。
- **付费的那次工具调用由基座发，只发一次。** 与 HTTP 相同，这一点不让步。
- **扩展自己能调的工具要逐个列出。** 名单之外的一律拒绝，包括它自己的付费工具。
- **登录归 mcpx。** 扩展没有密钥；账号名就是 mcpx 里的账号名，每次调用都显式指定，不跟随 mcpx 的默认选择。
- **按键找回**：厂商能用请求里的键查到原任务时，不必翻列表比标签。
- **仍不自动重发**，即使厂商说同一个键重发是安全的。

## 3. 作者写的

```ts
export const tripoMcp = defineProvider({
	prefix: 'tripo-mcp',
	name: 'Tripo Studio (MCP)',
	mcp: {
		server: 'tripo', // mcpx 里的名字
		url: 'https://msapi.tripo3d.ai/mcp', // 只用在提示里：没注册时告诉人该注册哪个
		// 证明这个账号现在能用的一次免费读取；config.check 和每次付费前都用它
		probe: { tool: 'tripo_list_model_tasks', input: { page_size: 1 } },
		// upload、poll、lookup 能调的工具：只读的，和不花 credits 的
		free: ['tripo_create_image_upload_grant', 'tripo_get_model_task', …],
	},
	models: [{ id: 'text-to-model', tool: 'tripo_text_to_model', … }],
	upload: async (file, { mcp, put }) => { … }, // 取授权，再把字节 PUT 到给的地址
	submit: ({ model, input }) => input, // 只构造参数；工具由模型静态声明
	label: 'idempotency_key', // 基座写入尝试 id
	answer: (reply) => …, // { ok: true, value } 或 { ok: false, message }
	poll: async ({ id }, { mcp }) => { … }, // mcp(tool, input) → value，工具报错则抛出
	lookup: async ({ label, tool }, { mcp }) => ({ id }), // 没有就返回 null
})
```

| 基座           | HTTP                          | MCP                                                                |
| -------------- | ----------------------------- | ------------------------------------------------------------------ |
| 付费请求       | `POST baseUrl + path` 一次    | `server.<模型的 tool>(input)` 一次，指定账号                       |
| 确定没发出     | 401                           | `probe` 没通过；或 mcpx 回执证明这次调用没送出                     |
| 说不清         | 断线、超时、5xx、认不出的回答 | 其余一切：断线、超时、子进程被杀、输出读不懂、认不出的工具错误     |
| `answer` 被问  | 2xx、4xx                      | 工具返回了数据，或返回了工具错误                                   |
| 恢复时核对目标 | `wire.baseUrl`                | `wire.server`（mcpx 里的服务名）；`wire.tool` 是当时付费的那个工具 |

- **付费工具写在模型上**，加载时就能查出它和 `free` 有没有交集：任何一个模型的付费工具都不能出现在 `free` 里。`upload`、`poll`、`lookup` 调名单外的工具，一律拒绝。工具是否真的免费仍是作者的声明，基座验证不了。
- **`lookup` 与 `find` 二选一**，都要求有 `label`。`find` 列出任务，由基座比对标签；`lookup` 由厂商按键精确查，只适合厂商写明“一个键对应一次提交”的情况。分开是因为 Tripo 的回答里不带键：硬塞进 `find`，扩展就得自己编一个标签回来，基座的比对成了摆设。
- **`lookup` 返回 null 不等于没提交**，保持 `unknown`，请人看。Tripo 会回答“有记录但未确认执行”，这种也返回 null；任务类型和当时的工具对不上，同样返回 null。
- `put(url, file, headers)` 只上传一个输入文件：只许 https 公网地址，不跟随重定向，不带账号信息。
- **账号名、服务名在 mcpx 里不要改绑给别人**，和 fal 换 key 是同一个约定。改绑了也不会重复付费：查不到就停在 `unknown`。

## 4. 生成之后还要导出

Studio 的生成任务完成后没有模型地址，要再调一次导出才有。导出不花 credits，但它是一次写操作。

- 放在 `poll` 里：任务成功 → 用**从任务 id 算出的固定键**请求导出 → 看这次的回答：已成功就当场取地址、返回 `done`；没完成才 `waiting`。实测同一个键返回同一次导出，所以轮询多少次、几个进程一起问都一样，不需要本地记阶段。
- **导出失败不算生成失败。** 钱已经花了、模型还在，报 `no_answer`，并说清“生成已完成，导出没成”和厂商的原因；报成 `failed` 会让脚本转去付费调用别的模型。不自动换键重试。
- 下载地址过期后重新 `poll`，得到新地址，走原有的刷新规则。
- 固定导出 GLB。不附预览图：它时有时无，会让刷新时的文件位置对不上。

## 5. 画布

导出的 GLB 带 `EXT_meshopt_compression`，现在的画布会拒绝。用 three 自带的 `MeshoptDecoder`，只在遇到时才加载，不进首屏。

## 6. 传输层

`packages/higgsfield/src/mcpx.ts` 改成接受服务名，搬到单独的 `packages/mcpx`，Higgsfield 和扩展共用。工具错误的含义留在各自的 provider。

**同时修正一处会重复付费的判断。** 现在它凭错误文案（`ECONNREFUSED`、`Unable to connect` 等）认定“没发出”，于是换账号再付一次；可任务受理之后断线，也会是同样的文案，而 mcpx 的回执明明写着 `unknown`。改为：

- **付费前先用同一账号做一次免费读取**，没通过就不过闸门。没装、没注册、没登录、账号名不对、连不上，都在这里现形，这时付费调用根本没有开始。它顺带把会话连好：mcpx 冷启动实测要 7–22 秒。Higgsfield 用本来就要查的余额，不多一次请求。
- **付费调用只认回执**：子进程没能启动；或错误码属于执行前就拒绝的那几种，且回执里没有这个工具；或回执写明 `rejected … not_sent`。除此之外一律“说不清”。不看错误文案。
- 工具结果取 `raw`，错误文本是厂商原文，不带 mcpx 加的账号前缀。

## 7. Tripo Studio

2026-12-31 用一次真实的文生 3D 核对（`v3.1-20260211`，不带贴图，20 credits）。

| 事实                                                        | 用法                                          |
| ----------------------------------------------------------- | --------------------------------------------- |
| 与网页同一份 credits；MCP 不享受免费试用和免费重试          | 照价报                                        |
| 旗舰版每月 $90、25,000 credits                              | `usdPerCredit: 90 / 25_000`                   |
| 没有工具返回余额或实际花费                                  | 不写 `balance`；花费按报价计                  |
| `status: "submit"` 表示已受理、未完成，不是待提交           | `waiting`                                     |
| 终态有 success、fail、expire、cancel                        | 后三种是 `failed`；其余认不出的是 `no_answer` |
| 工具错误是 JSON：`code`、`message`、`retryable`、`category` | `answer` 按 `code` 分；没见过的留 `unknown`   |
| 实测 `invalid_arguments` 之后，按键查不到任务               | 归为 `rejected`                               |
| 导出的下载地址约 24 小时有效；`Bun.fetch` 能直接下载        | 不需要 HTTP/2 的特殊处理                      |
| MCP 生成的模型不出现在网页资产库                            | 以 Pica 存下的为准                            |

第一批：`text-to-model`、`image-to-model`、`multiview-to-model`。贴图、绑骨、重拓扑的输入是先前的任务，不是文件，等用到再加。

## 8. 命名

- 原扩展改为 `tripo-api`，前缀一并改。前缀永久写进账本；目前只有一条 $0.10 的记录，趁现在改。旧记录仍能查、能取。
- 新扩展为 `tripo-mcp`。两者参数和出钱的都不同，互不去重。

## 9. 怎么证明

- 用假 mcpx 跑完整 `providerContract` 和模拟世界。
- 每个新防线一条变异：名单外的工具、付费工具混进 `free`、回执 `unknown` 被当成没发出、省掉 `probe`、账号没有显式传、`lookup` 返回空却重发、导出失败报成 `failed`。
- 离线自检的 `samples` 按**工具名加预期参数**给回答；没有对应样例的调用直接报错，否则传错键、拿生成任务的 id 去查导出都能通过。查四组：付费调用；`lookup` 命中与未命中；`poll` 的生成中、导出中、完成、导出失败；刷新后文件位置不变。
- 传输故障、并发、换账号由假 mcpx 和执行器的测试覆盖，不写进自检。
- 过一天用已有的导出再取一次地址，确认同一个键过期后仍能拿到新链接。免费。**2027-01-01 实测成立**（导出后约 26 小时）：同一个键返回同一次导出；`tripo_get_model_export` 每次读取都现签一个地址，有效期从读取时起 24 小时，文件能正常下载。
- 接入后做一次最便宜的真实调用，连同画布显示一起核对。

## 10. 不做

- 扩展直连 MCP 地址、自己做 OAuth：登录和刷新是 mcpx 的事，再做一遍只会多一份凭据。
- 自动把 MCP 的工具表变成模型：工具里混着上传、查询和编辑，哪个是付费生成、怎么算完成，都要人说明。

## 11. 评审裁决

GPT Astra（2026-12-31，对 v0.1）：八条中七条照改，均已并入上文。

一条没照改：要求每次发送、恢复前核对 mcpx 里实际注册的地址。mcpx 不公开这个地址；而同名服务被改注册到别处时，后果只是查不到任务、停在 `unknown`，不会多付。为此每次多问一遍不值得，写成约定。
