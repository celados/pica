---
type: Proposal
title: 走 MCP 的扩展 — 让扩展接入只有 MCP 的厂商额度
description: >
  扩展除了 HTTP，还可以走本机 mcpx 里已登录的 MCP 服务。付费的工具调用仍由基座发、只发一次。
  第一个是 Tripo Studio（`tripo-mcp`），用会员额度；原来的 Tripo 扩展改名 `tripo-api`。
status: draft
version: 0.1
generated: { by: claude-code/claude-opus-5-6, at: '2026-12-31T00:00:00+08:00' }
stale_after: 2027-03-31
tags: [pica, provider, extension, mcp, tripo]
---

# 走 MCP 的扩展

> 前置：[自定义 provider 扩展](2026-12-30-provider-extensions.md)。没写到的都沿用它。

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
		url: 'https://msapi.tripo3d.ai/mcp', // 没注册时，提示里给出的地址
		// upload、poll、lookup 能调的工具：只读的，和不花 credits 的
		free: [
			'tripo_create_image_upload_grant',
			'tripo_get_model_task',
			'tripo_get_model_task_by_idempotency_key',
			'tripo_export_model',
			'tripo_get_model_export',
		],
	},
	models: [ … ],
	upload: async (file, { mcp, put }) => { … }, // 取授权，再把字节 PUT 到给的地址
	submit: ({ model, input }) => ({ tool: TOOL[model], input }),
	label: 'idempotency_key', // 基座写入尝试 id
	answer: (reply) => …, // { ok: true, value } 或 { ok: false, message }
	poll: async ({ id }, { mcp }) => { … },
	// 应答丢了：用键问厂商。found: false 返回 null，保持 unknown
	lookup: async ({ label, tool }, { mcp }) => ({ id }),
})
```

| 基座                   | HTTP                          | MCP                                                   |
| ---------------------- | ----------------------------- | ----------------------------------------------------- |
| 付费请求               | `POST baseUrl + path` 一次    | `server.tool(input)` 一次，指定账号                   |
| 确定没发出             | 401                           | mcpx 没装、没注册、没登录、连不上、参数在本地就不合格 |
| 说不清                 | 断线、超时、5xx、认不出的回答 | 断线、超时、子进程被杀、输出读不懂、认不出的工具错误  |
| `answer` 被问          | 2xx、4xx                      | 工具返回了数据，或返回了工具错误                      |
| 恢复时核对“发到了哪里” | `wire.baseUrl`                | `wire.mcp`（服务名与地址）                            |

- **`find` 与 `lookup` 二选一**，都要求有 `label`。`find` 列出任务，由基座比对标签；`lookup` 由厂商按键精确查，返回的就是那一条。它只适合厂商文档写明“键唯一对应一次提交”的情况。
- **`lookup` 返回 null 不等于没提交**：Tripo 会回答“有记录但未确认执行”。保持 `unknown`，请人看。
- **`free` 是作者的声明，基座验证不了工具真的免费**，但能保证 `submit` 用到的工具不在里面，也保证 `upload`、`poll`、`lookup` 碰不到名单外的工具。比 HTTP 扩展的防线更强：那边 `http` 能打到任何路径。
- `put(url, file, headers)` 只上传一个输入文件：只许 https 公网地址，不跟随重定向，不带任何账号信息。

## 4. 生成之后还要导出

Studio 的生成任务完成后没有模型地址，要再调一次导出才有。导出不花 credits，但它是一次写操作。

- 放在 `poll` 里做：任务成功 → 用**从任务 id 算出的固定键**请求导出 → 返回 `waiting` → 下次再问，导出好了才算 `done`。同一个键重复请求，厂商返回同一次导出，所以轮询多少次、几个进程一起问都一样。
- **导出失败不算生成失败。** 钱已经花了、模型还在，报 `no_answer`；报成 `failed` 会让脚本转去付费调用别的模型。
- 下载地址过期后重新 `poll`，得到新地址，走原有的刷新规则。
- 固定导出 GLB，并附厂商给的预览图。别的格式等用到再加。

## 5. 画布

导出的 GLB 带 `EXT_meshopt_compression`，现在的画布会拒绝。用 three 自带的 `MeshoptDecoder`，只在遇到时才加载，不进首屏。

## 6. 传输层

`packages/higgsfield/src/mcpx.ts` 已经把 mcpx 的结果分成“成功 / 工具报错 / 确定没发出 / 说不清”，但写死了 `higgsfield`。改成接受服务名，搬到单独的 `packages/mcpx`，Higgsfield 和扩展共用。`tool_error` 的分类留在各自的 provider。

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
| 导出的下载地址约 24 小时有效；`Bun.fetch` 能直接下载        | 不需要 HTTP/2 的特殊处理                      |
| MCP 生成的模型不出现在网页资产库                            | 以 Pica 存下的为准                            |

第一批：`text-to-model`、`image-to-model`、`multiview-to-model`。贴图、绑骨、重拓扑的输入是先前的任务，不是文件，等用到再加。

## 8. 命名

- 原扩展改为 `tripo-api`，前缀一并改。前缀永久写进账本；目前只有一条 $0.10 的记录，趁现在改。旧记录仍能查、能取。
- 新扩展为 `tripo-mcp`。两者参数和出钱的都不同，互不去重。

## 9. 怎么证明

- 用假 mcpx 跑完整 `providerContract` 和模拟世界。
- 每个新防线一条变异：名单外的工具、`submit` 工具混进 `free`、说不清被当成没发出、账号没有显式传、换了服务仍去恢复、`lookup` 返回空却重发。
- 离线自检的 `samples` 支持按工具名给回答，因为一次 `poll` 会连着问几个工具。
- 接入后做一次最便宜的真实调用，连同画布显示一起核对。

## 10. 不做

- 扩展直连 MCP 地址、自己做 OAuth：登录和刷新是 mcpx 的事，再做一遍只会多一份凭据。
- 自动把 MCP 的工具表变成模型：工具里混着上传、查询和编辑，哪个是付费生成、怎么算完成，都要人说明。
