---
type: Proposal
title: Pica 独立立项 — 用代码编排生成，自带 key，本地去重
description: >
  Pica 从 Delta 拆成独立项目：一个不需要账号的 CLI，agent 用 SQL 查、用 REPL 脚本生成；
  provider 和 storage 是两道可替换的接口，去重账本在本机。云端仍在 Delta，以 provider 身份接入。
status: draft # draft | accepted | superseded
version: 0.1
generated: { by: claude-code/claude-opus-5-6, at: '2026-12-29T00:00:00+08:00' }
stale_after: 2027-03-31
tags: [pica, aigc, cli, repl, byok, idempotency]
---

# Pica 独立立项

## 1. 结论

- **裸版完整可用**：自己的 fal key、本地文件、本地账本，不需要 Pica 账号，不连我们的服务器。
- **Agent 的界面是 SQL 加代码**：`pica query` 查，`pica repl` 跑脚本生成。YAML 清单删除，脚本就是依赖图。
- **同一段脚本可以反复跑**：`generate` 的语义是“确保存在”，做完的直接返回，在跑的接上，没有的才提交。
- **两道接口**：Provider（谁执行、谁收钱）和 Storage（字节放哪）。账本不是接口。
- **云端是一个 provider**：组织、积分、加价、团队共享都在云端，内核里没有这些概念。

方向来源（2026-12-29）：东东提出业务与 BYOK 分层、SQL 加 REPL、任务必须幂等、存储可替换、独立立项，并明确认可跨机器去重属于云端。BYOK 免账号、删除 YAML、REPL 无会话是据此给出的建议，已说明取舍，东东未提异议。

## 2. 边界

```mermaid
flowchart LR
  S[脚本] --> E[本地执行器]
  E --> L[(本地账本)]
  E --> P{{Provider}}
  E --> T{{Storage}}
  P --> F[fal 自己的 key]
  P --> C[Pica Cloud]
```

本仓库：

- `packages/core`：模型目录、输入输出 schema、美元计价、媒体探测、两道接口的类型。纯函数，只用 Web API。
- `packages/fal`：fal 的协议（队列、webhook、目录、账单）和每个精选模型的映射。
- `packages/cli`：配置、本地执行器、账本、fs 与 R2 存储、命令。

留在 Delta 的 `apps/pica`：Convex 后端、网页、OAuth、积分账本。它以后依赖 `@celados/pica-core` 和 `@celados/pica-fal`，不再自带一份（§10 第 4 步）。

云端和本地**共用纯函数，不共用执行循环**。云端的状态推进依赖 Convex 事务，本地依赖 SQLite，硬凑一个抽象两边都受限。

裸版不做：团队共享、跨机器去重、后台守护进程、额度与账单、网页。

## 3. 数据形状

三个事实，各有自己的生命周期：

- **任务（task）**：有人要过这个结果。由身份唯一确定，结果只有一份。
- **尝试（attempt）**：向某个 provider 发送过一次，可能花了钱。一个任务可以有多次。
- **媒体（media）**：某个内容哈希的字节存在这个 storage 里，带探测到的事实。

```sql
CREATE TABLE tasks (
  id          TEXT PRIMARY KEY,          -- tsk_…，给人和命令用
  storage     TEXT NOT NULL,             -- Storage.id
  identity    TEXT NOT NULL,             -- §4
  model       TEXT NOT NULL,
  input       TEXT NOT NULL,             -- 规范化后的 JSON，媒体写作 media://<sha256>
  take        INTEGER NOT NULL,
  result      TEXT,                      -- 非空即完成；媒体写作 media://<sha256>
  created_at  INTEGER NOT NULL,
  UNIQUE (storage, identity)
);
CREATE TABLE attempts (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks(id),
  provider      TEXT NOT NULL,
  state         TEXT NOT NULL,           -- sending | accepted | unknown | done | failed
  request       TEXT NOT NULL,           -- 实际发出的请求体，对账时逐字比较
  ticket        TEXT,                    -- provider 的回执；accepted 起非空
  failure       TEXT,                    -- { kind: refused | transient | account, message }
  dismissed_at  INTEGER,                 -- job.retry 写入：这次的结论不再作数
  rate_card     TEXT NOT NULL,           -- 提交时冻结
  quoted_nano_usd INTEGER NOT NULL,
  cost_nano_usd INTEGER,                 -- 按交付内容计量；量不出来为空
  sent_at       INTEGER NOT NULL,
  settled_at    INTEGER
);
-- 一个任务同一时刻最多一次活着的尝试：并发进程靠它互斥
CREATE UNIQUE INDEX one_live_attempt ON attempts (task_id)
  WHERE state IN ('sending', 'accepted', 'unknown') AND dismissed_at IS NULL;
CREATE TABLE media (
  storage TEXT NOT NULL, sha256 TEXT NOT NULL,
  content_type TEXT NOT NULL, bytes INTEGER NOT NULL,
  width INTEGER, height INTEGER, duration_seconds REAL, fps REAL,
  source_url TEXT,                       -- provider 的地址，字节丢失时先试它
  PRIMARY KEY (storage, sha256)
);
```

任务没有 `status` 列，状态由结果和最近一次未作废的尝试推出，不会出现两处不一致。

账本在 `~/.local/share/pica/ledger.db`（遵循 `XDG_DATA_HOME`），整机一份。换 storage 等于换一个去重范围：账本不负责在存储之间搬字节。

## 4. 任务身份

```text
identity = sha256(canonical({ v: 1, model, input, take }))
```

- **媒体按内容**：`file()`、https 地址和上游结果都先变成 `media://<sha256>` 再算。签名 URL 每次不同也不会重复花钱。代价是 https 素材要先下载一次。
- **去掉等于默认值的字段**，而不是补全。补全的话，模型以后新增一个带默认值的参数，所有旧身份都会变，升级一次 CLI 就全部重新付费。
- **由此产生一条目录规则**：精选模型已发布的默认值不可更改。要改，就给该模型加 `identityVersion`，并计入身份。用测试守住：每个模型一组固定输入对应固定哈希。
- **外部 `fal/…` 模型不去默认值**：schema 是实时拉的，不稳定，原样计算。
- **不含付款方**：从自己的 key 换到云端，已有结果继续有效。
- **`take` 默认 0**：想再抽一张就写 `take: 1`。Delta 现有的 `seed` 只进了身份，从未传给厂商，不迁过来；模型自己支持 seed 时，它是普通输入字段。

## 5. 执行与失败

一次 `generate`：

1. 算身份，查账本。有结果且字节在，返回。
2. 有活着的尝试，接上等。
3. 都没有：检查预算，在一个事务里写入任务和 `sending` 尝试，再发请求。唯一索引保证两个进程只有一个能发。
4. provider 接受后存回执，轮询。
5. 完成后先把每个文件写进 storage，再用一个事务写结果、媒体和成本。**存好才算成功。**

失败分四种，处理方式写死，不留给脚本判断：

- `refused`（请求本身有问题，含内容审核）：记住。重跑直接报同一个错误，不再发送。fal 对部分 422 照样收费，所以不能自动重试。
- `transient`（厂商繁忙、5xx 结果）：下一次运行自动重发，同一任务最多连续 2 次，之后等同 `refused`。
- `account`（key 失效、余额不足）：不记在任务头上，立即停掉整轮。
- `unknown`（发出后没收到应答）：**永不自动重发**。按 provider 的 `recover` 处理：
  - fal 没有幂等键，但可以按 endpoint 和时间列出请求并带回请求体（`GET /v1/models/requests/by-endpoint?expand=payloads`）。与 `attempts.request` 相同者即为我们的请求，取回 request id 继续。
  - 返回项必有 `started_at`，因此还在排队的请求很可能列不出来。“没找到”在 30 分钟内一律视为尚无结论；过后仍没有，就报告给调用方决定。
  - 云端按身份幂等，直接重发即可。

**重试的开关不在脚本里。** 若写成 `{ retry: true }`，它会留在脚本中，每次重跑都再付一次钱。所以是一条单独的命令：`pica job.retry <task>`，把上一次结论作废，下次运行重新提交。任务字节丢失且 `source_url` 也失效时，同样走它，绝不悄悄重新生成。

## 6. 配置

```ts
// pica.config.ts，从当前目录向上找，随脚本进 Git
import { definePica, fal, picaCloud, fs, r2 } from '@celados/pica/config'

const mine = fal.account({ apiKey: 'env:FAL_KEY' })

export default definePica({
	providers: [fal(mine)], // 按顺序，第一个支持该模型的执行
	storage: fs(), // 默认 ~/.local/share/pica/media
	budget: { perRunUsd: 5, perDayUsd: 20 },
})
```

- 密钥只能是引用：`env:`、`file:`、`latch://`，写明文直接拒绝。做法照搬 tap。
- 没有配置文件时，若有 `FAL_KEY` 环境变量，等价于上面的默认配置。装完就能用。
- 预算按报价上限预扣，只算新提交的。`perRunUsd` 防一段脚本写错，`perDayUsd` 从账本累计，防反复重跑。

## 7. 接口

类型在 [`provider.ts`](../../packages/core/src/provider.ts) 和 [`storage.ts`](../../packages/core/src/storage.ts)，这里只写理由。

- **`stage`**：fal 读不到本地磁盘。storage 能签 URL（R2）就用它，不能（fs）就由 provider 传到自己的临时空间。
- **`submit` 最多发送一次**，应答丢失返回 `unknown`，重发与否由执行器按 `recover` 决定。
- **`recover` 必填**：新 provider 必须回答“应答丢了怎么办”，编译器不让它跳过。
- **storage 只按哈希存取**，不认识任务和文件名。`file('out/a.png').write()` 是导出，不是存储。
- storage 没有删除。清理需要知道谁还在引用，属于账本，v1 不做。

## 8. Agent 界面

命令一共这些：

```text
pica query --sql -      只读 SQL：模型、费率、任务、花费
pica peek <model>       输入输出的 TypeScript
pica plan --code -      试运行：复用哪些、新建哪些、花多少，不发请求
pica repl --code -      执行
pica job.retry <task>   作废上次结论
pica config.{init,check}
pica auth.{login,logout}   只在用云端时需要
```

脚本：

```js
const hero = await generate('pica/bytedance/seedream-5.5', { prompt: '…' })
const clip = await generate('pica/bytedance/seedance-2.5', {
	first_frame: hero.images[0],
	prompt: '…',
})
await file('out/hero.mp4').write(clip.video)
```

- **无会话**：重跑就能恢复变量，不需要 session id。脚本文件是可提交的产物。
- **只有三种副作用**：生成、上传、写文件，都按内容去重。没有 `fetch`、`import`。
- **禁止 `Date.now()`、`new Date()`、`Math.random()`**：它们会让提示词每次不同，配合“超时就重跑”等于反复付费。实测沙箱里三者都可用，要由 `lint` 钩子拒绝。
- **等不完就重跑**：单轮默认等 100 秒（低于 agent 常见的 120 秒命令时限），未完成则以 `PENDING` 结束，提示再跑同一段代码。任务在厂商侧继续。
- **`plan` 是第二个 REPL 挂载点**，换一个宿主：命中账本的返回真结果，未命中的按输出 schema 返回占位结果，让脚本走完。依赖占位结果的价格按模型上限估，标为 `upper`。

SQL 视图：`models`、`model_fields`、`rates`（目录），`tasks`、`attempts`、`media`、`spend`（账本）。费率表回答不了“这次多少钱”，价格取决于输入，这由 `plan` 负责。

## 9. 云端叠加与应用

- `picaCloud()` 实现同一个 Provider 类型。CLI 只看到它更贵或更便宜，看不到积分。
- 团队共享历史、跨机器去重由云端按组织完成，本地账本照常记录本机的部分。
- 积分扣款、文件登记、任务成功在云端是同一个事务，所以业务整体提供，不拆成插件。
- 产品应用直接调用云端 API，不运行本地执行器（Worker 和 Convex 里没有 SQLite 与文件系统）。终端用户的额度归应用，云端用 `subject` 区分用户并返回成本。

## 10. 落地顺序

每步独立可验收，前一步通过再开下一步。

0. **骨架（已完成）**：仓库、`core`、`fal`、`pica peek`、随代码迁来的计价与 schema 测试。
1. **一次真实生成**：fal provider、fs 存储、账本、`repl`、`job.retry`、预算。
   - 验收：图生视频两步脚本，中途杀掉进程再跑，fal 侧只有两个请求；两个进程同时跑同一脚本，同样只有两个请求。
   - 账本与执行器用 oracle 测试：任意交错的崩溃、丢应答、并发和重跑，每个身份至多一次未作废的收费。
2. **看得见**：`query`、`plan`、`config.*`、外部 `fal/…` 模型。
   - 验收：两个模型家族的 agent 零知识完成同一任务书；`plan` 报价不低于实际花费。
3. **R2 存储**。验收：与 fs 跑同一套存储契约测试。
4. **Delta 切换**：发布两个包，`apps/pica` 改用它们，积分与加价移到 Convex 侧；删除 Delta 的 `cli/`、YAML 清单及其后端（`reconcile.ts`、`manifests` 等表）。团队机器上的 `pica` 换成新版。
5. **`picaCloud` provider** 与 `auth.*`。云端身份改用 §4 的算法，外加组织与 `subject`。

第 4 步之前，Delta 里的旧 `pica` 照常可用，两边代码会短暂重复；这期间模型目录的改动只在本仓库做。

## 11. 已验证与待验证

已验证：

- 迁来的计价、结果、探测测试全部通过，去掉积分后成本不变。
- 同一 CLI 可以挂两个 REPL（`repl` 与 `plan`）并共用全局函数，不需要改 argc。
- `Promise.all` 中一个任务以 `PENDING` 失败时，其余任务仍然发出。
- fal 的请求列表接口能按 endpoint 过滤并带回请求体，普通 API 预设的 key 即有权限（官方文档，未实测）。

待验证，第 1 步开头先做：

- fal 列表多久能看到新请求，排队中的是否可见，账号关闭请求存储时是否还有请求体。
- 脚本用 `try/catch` 吞掉 `PENDING` 后会继续往下跑，并以成功退出（已复现）。需要 argc-repl 支持“宿主终止本轮”，否则退而用 lint 加末尾检查。
- fal 上传（`stage`）得到的地址能否设置过期。

## 12. 待定

- **是否开源、何时开源**：仓库先设为私有。裸版的定位适合像 tap 那样公开，但公开前要定许可证。
