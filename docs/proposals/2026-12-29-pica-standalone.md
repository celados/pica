---
type: Proposal
title: Pica 独立立项 — 用代码编排生成，自带 key，本地去重
description: >
  Pica 从 Delta 拆成独立项目：一个不需要账号的 CLI，agent 用 SQL 查、用 REPL 脚本生成；
  provider 和 storage 是两道可替换的接口，去重账本在本机。云端仍在 Delta，以 provider 身份接入。
status: draft # draft | accepted | superseded
version: 0.3
generated: { by: claude-code/claude-opus-5-6, at: '2026-12-29T00:00:00+08:00' }
stale_after: 2027-03-31
tags: [pica, aigc, cli, repl, byok, idempotency]
---

# Pica 独立立项

> v0.3：GPT Astra 两轮评审后修订。逐条裁决见 [评审记录](2026-12-29-pica-standalone.review.md)。

## 1. 结论

- **裸版完整可用**：自己的 fal key、本地文件、本地账本，不需要 Pica 账号，不连我们的服务器。
- **Agent 的界面是 SQL 加代码**：`pica query` 查，`pica repl` 跑脚本生成。YAML 清单删除，脚本就是依赖图。
- **同一段脚本可以反复跑**：`generate` 的语义是“确保存在”，做完的直接返回，在跑的接上，没有的才提交。
- **承诺的是不擅自重复付款，不是所有中断都能自动恢复。** fal 没有幂等键，两者冲突时停在未知状态，交给调用方明确处理。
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

- **任务（task）**：有人要过这个结果。由身份唯一确定。
- **尝试（attempt）**：向某个 provider 付费提交一次，结果和花费都记在它身上。
- **媒体（media）**：某个内容哈希的字节存在这个 storage 里，带探测到的事实。

```sql
CREATE TABLE tasks (
  id          TEXT PRIMARY KEY,          -- tsk_…
  storage     TEXT NOT NULL,             -- Storage.id
  identity    TEXT NOT NULL,             -- §4
  model       TEXT NOT NULL,
  input       TEXT NOT NULL,             -- 规范化后的 JSON，媒体写作 media://<sha256>
  take        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (storage, identity)
);
CREATE TABLE attempts (
  id            TEXT PRIMARY KEY,        -- att_…，也是交给云端的幂等键
  task_id       TEXT NOT NULL REFERENCES tasks(id),
  provider      TEXT NOT NULL,           -- Provider.id，指到具体账号
  state         TEXT NOT NULL,           -- sending | unknown | accepted | delivering | done | failed
  request       TEXT NOT NULL,           -- provider 准备好的请求，发送前落账
  request_id    TEXT,                    -- 外部请求 id，accepted 起非空
  ticket        TEXT,                    -- provider 的完整回执
  draft         TEXT,                    -- 厂商结果和它报告的用量，delivering 起非空
  result        TEXT,                    -- 媒体写作 media://<sha256>，done 起非空
  failure       TEXT,                    -- { kind: rejected | busy | account | failed, message }
  trouble       TEXT,                    -- 最近一次读取或下载失败 { message, since }，成功即清空
  rate_card     TEXT NOT NULL,           -- 提交时冻结
  quote         TEXT NOT NULL,           -- 完整报价，结算要用其中的用量
  quoted_nano_usd INTEGER NOT NULL,      -- 报价金额，供预算求和
  cost_nano_usd INTEGER,                 -- 确认未收费为 0；不知道为空，按报价计
  sent_at       INTEGER NOT NULL,
  settled_at    INTEGER,
  dismissed_at  INTEGER,                 -- 作废后只剩花费有意义
  UNIQUE (provider, request_id)          -- 一个外部请求只能被认领一次
);
-- 一个任务最多一次未作废的尝试，不论成败
CREATE UNIQUE INDEX one_attempt ON attempts (task_id) WHERE dismissed_at IS NULL;
CREATE TABLE media (
  storage TEXT NOT NULL, sha256 TEXT NOT NULL,
  content_type TEXT NOT NULL, bytes INTEGER NOT NULL,
  width INTEGER, height INTEGER, duration_seconds REAL, fps REAL,
  source_url TEXT,                       -- 字节丢失时先试它，取回后必须核对哈希
  PRIMARY KEY (storage, sha256)
);
```

**`one_attempt` 是防重复付费的核心。** 已完成和已失败的尝试也占着位置，所以拿着过期查询结果的进程插不进第二次。随机交错模拟（两个以上进程、崩溃、丢应答，各 2 万轮）：只约束“进行中”的旧索引重复付费 462 次，这条为 0 次。

任务没有 `status` 和 `result` 列：两者都取自那次未作废的尝试，不会出现两处不一致。迟到的回执只写进自己那次尝试，作废过的写了也不影响任务。

账本在 `~/.local/share/pica/ledger.db`（遵循 `XDG_DATA_HOME`），整机一份。换 storage 等于换一个去重范围，账本不在存储之间搬字节。`Storage.id` 用规范化后的真实位置：fs 取 realpath，R2 含账号、bucket 和前缀。

## 4. 任务身份

```text
identity = sha256(canonical({ v: 1, model, input, take }))
```

- **媒体按内容**：`file()`、https 地址和上游结果都先变成 `media://<sha256>` 再算。签名 URL 每次不同也不会重复花钱。代价是 https 素材要先下载一次。
- **精选模型去掉等于默认值的字段**，而不是补全。agent 改写脚本时常把默认值写出来，不该为此再付一次；补全则会让模型新增参数时所有旧身份失效。
- **先校验原始输入，再去默认值。** 例如 Seedance 的 edit 模式不接受 `duration`，传默认值 5 也要报错。
- **只处理 schema 里写明的静态默认值。** 依赖上下文的默认（Seedream 的 `mode`）不处理，最多是两个任务，不会错配。
- **精选模型的默认值由我们显式发给厂商**，不依赖厂商的默认行为。用一条测试守住全部模型：省略某字段与显式写默认值，准备出的请求必须相同。现有的 Seedance `audio` 不满足，第 1 步修正。
- **已发布的默认值不可更改。** 要改语义就发新的模型 id，旧脚本的含义不随 CLI 升级变化。
- **外部 `fal/…` 模型原样计算**：schema 是实时拉的，不稳定。
- **不含付款方**：从自己的 key 换到云端，已有结果继续有效。
- **`take` 默认 0**：想再抽一张就写 `take: 1`。Delta 现有的 `seed` 只进了身份，从未传给厂商，不迁过来；模型自己支持 seed 时，它是普通输入字段。

## 5. 执行与失败

一次 `generate`：

1. 算身份，读未作废的尝试。已完成且字节在，返回；进行中，接着推进。
2. 没有，则让素材可读、准备请求和报价（不花钱）。
3. **一个写事务**内：核对预算，写入任务和 `sending` 尝试。提交成功的进程才有资格发送。
4. 发送，存回执，轮询。
5. 拿到厂商结果先存 `draft`，再下载、探测、写入 storage，最后用一个事务写结果、媒体和成本。**存好才算成功。**

```mermaid
stateDiagram-v2
  [*] --> sending
  sending --> accepted: 收到回执
  sending --> failed: 明确被拒
  sending --> unknown: 应答丢失或超时未更新
  unknown --> accepted: 对账认领，或回执迟到
  accepted --> delivering: 拿到结果
  accepted --> failed: 厂商报告失败
  delivering --> done: 全部存好
```

没有后台进程。每次运行碰到一个尝试，就从它的状态往下推进。`sending` 超过提交超时仍未更新，转为 `unknown`。

**超时不证明发送者已死**，它可能只是随电脑休眠了。所以发送前的最后一步是复核：尝试仍是 `sending`、未作废、未超时，才发出，中间不等待任何异步操作。模拟中不复核时，作废的尝试醒来后仍发出 183 次；复核后为 0，不需要进程锁。

**自动动作只由已知事实决定：**

| 已知事实                   | 状态                     | 自动做什么                                      |
| -------------------------- | ------------------------ | ----------------------------------------------- |
| 没被接受，厂商繁忙         | `failed: busy`           | 作废并重发，花费记 0                            |
| 没被接受，key 或余额有问题 | `failed: account`        | 停掉整轮；下次运行可重发，花费记 0              |
| 没被接受，请求本身有问题   | `failed: rejected`       | 记住，重跑报同一个错误，花费记 0                |
| 不知道有没有被接受         | `unknown`                | 只对账，**永不重发**                            |
| 已接受，读不到状态或结果   | `accepted` + `trouble`   | 用原回执继续读，换 key 也一样                   |
| 已有结果，下载或存储失败   | `delivering` + `trouble` | 继续下载                                        |
| 已接受，之后失败           | `failed: failed`         | 记住。可能已收费（fal 对部分 422 照收），不重发 |

**对账。** 按 provider 的 `recover` 处理：

- fal 可以按 endpoint 和时间列出请求并带回请求体（`GET /v1/models/requests/by-endpoint?expand=payloads`）。取时间窗内全部分页，按规范化 JSON 比较，排除已被认领的 request id。
- 请求体相同的两个请求（例如 `take: 0` 和 `take: 1`）的成品可以互换，认领哪一个都有效。失败不能互换：认错了会让脚本转去付费调用备用模型。所以**不认领已失败的请求**；有相同请求体的尝试还在 `sending` 时也先不认领，等它自己的回执。
- “没找到”不是“没发出”：返回项必有 `started_at`，排队中的请求很可能列不出来，请求体也可能缺失。所以一直是 `unknown`，只是超过 30 分钟后提示调用方可以自己决定。
- 云端以尝试的 id 为幂等键：重发同一个 id 只回放原结论，包括失败。任务身份决定能否复用结果，尝试 id 决定是不是同一次提交，两者不混用。

**唯一的付费重试入口：`pica job.retry <attempt>`。** 它不写进脚本，否则每次重跑都再付一次。

- 绑定到具体尝试并做条件更新，重复执行同一条命令不会误伤后来的尝试。
- 只接受已经有结论或确实卡住的：`failed`、`unknown`、带 `trouble` 的、被接受超过 24 小时仍无结果的、字节丢失且 `source_url` 取不回的 `done`。正常进行中的拒绝；想要另一张用 `take`。
- 作废不抹掉花费，预算照常计入。

## 6. 配置

```ts
// pica.config.ts，从当前目录向上找，随脚本进 Git
import { definePica, fal, picaCloud, fs, r2 } from '@celados/pica/config'

const mine = fal.account({ name: 'main', apiKey: 'env:FAL_KEY' })

export default definePica({
	providers: [fal(mine)], // 按顺序，第一个支持该模型的执行
	storage: fs(), // 默认 ~/.local/share/pica/media
	budget: { perRunUsd: 5, perDayUsd: 20 },
})
```

- 密钥只能是引用：`env:`、`file:`、`latch://`，写明文直接拒绝。做法照搬 tap。
- 没有配置文件时，若有 `FAL_KEY` 环境变量，等价于上面的默认配置。装完就能用。
- **尝试绑定账号名**（`fal:main`），轮换 key 不影响恢复。配置里找不到原账号时报错并说明缺哪个，不会换到别的 provider 继续。
- **预算**在 §5 第 3 步的事务里核对，并发进程不会一起越线。
  - `perDayUsd` 是主要的闸门：累计当天全部尝试，含作废的；花费未知的按报价计。
  - `perRunUsd` 只管一次命令，防一段脚本写错。重跑会重新计，由每日上限兜底。
  - 两者按报价控制。报价标为 `estimate` 的模型（§8）可能超出，结算后计入当天。

## 7. 接口

类型在 [`provider.ts`](../../packages/core/src/provider.ts) 和 [`storage.ts`](../../packages/core/src/storage.ts)，这里只写理由。

- **`prepare` 与 `submit` 分开**：真正要发的 endpoint 和请求体必须先落账再发送，否则丢了应答无从对账，CLI 升级后映射变了也无法还原。`prepare` 不花钱；其产物由 provider 自己解释，执行器只负责保存。
- **`submit` 最多发送一次**，应答丢失返回 `unknown`。重发与否由执行器按 `recover` 决定。
- **`recover` 必填**：新 provider 必须回答“应答丢了怎么办”，编译器不让它跳过。
- **`poll` 只报告事实**：读取失败一律是 `no_answer`，不会变成任务失败。
- **媒体统一为 `media://<sha256>` 加探测事实。** 现在的目录只认 `assets://` 和 https，第 1 步改掉。fal 适配器把它变成可读地址，云端适配器把它登记为云端资产。
- **`stage`**：storage 能签 URL（R2）就用它，不能（fs）就由 provider 传到自己的临时空间。
- **storage 只按哈希存取**，不认识任务和文件名。`file('out/a.png').write()` 是导出，不是存储。
- **`put` 必须校验完整、原子可见、同哈希并发安全**，否则写到一半的文件会被 `has` 当成成品。哈希与探测由执行器先落本地临时文件完成，接口不需要支持“哈希未知”或范围读取。
- storage 没有删除。清理需要知道谁还在引用，属于账本，v1 不做。

## 8. Agent 界面

命令一共这些：

```text
pica query --sql -      只读 SQL：模型、费率、任务、花费
pica peek <model>       输入输出的 TypeScript
pica plan --code -      试运行：复用哪些、新建哪些、大约多少钱
pica repl --code -      执行
pica job.wait <task>…   不靠脚本，把已提交的任务等完并存好
pica job.retry <attempt>  作废这次尝试，允许再付一次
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
- **等不完就重跑**：单轮默认等 100 秒（低于 agent 常见的 120 秒命令时限），未完成则以 `PENDING` 结束，附任务 id 和建议的再次检查时间。任务在厂商侧继续。
- **脚本只能捕获已经定案的失败**（`rejected`、`failed`），因为重跑时它们不变，换备用模型的分支也就稳定。`PENDING`、`unknown`、账号错误、预算用尽都由宿主直接终止本轮，脚本接不住。否则一个 `try/catch` 就会让备用模型被白付一次。
- **终止时不丢回执**：先关闭发送资格，还在准备的调用不会再发出；已发出的提交用自己的限时信号，不随本轮取消，宿主等它存好回执再退出。argc 现在的 `stop()` 会取消全部并只等 250 毫秒，不能直接拿来用。
- **没有时钟和随机数**：它们会让提示词每次不同，配合“超时就重跑”等于反复付费。在运行环境里移除，lint 只负责把报错说清楚。
- **脚本契约：重跑时输入要相同。** 导出不得覆盖本轮读过的文件；`media://<sha256>` 可以直接当输入，用来固定素材。
- **调用次数上限**调高到不妨碍正常批量。真超限时提示拆分脚本，不提示重跑，因为重跑同样会超限。

**`plan` 是第二个 REPL 挂载点**，换一个宿主：命中账本的返回真结果，未命中的按输出 schema 返回占位结果，让脚本走完。它可以下载素材、查实时价格，不提交、不上传、不写文件。每一项标明：

- `known`：输入已确定，报价即提交时的报价。
- `estimated`：依赖占位结果，写出假设（例如“按 1 个图层计”）。

**`plan` 不承诺总价上限。** 图层数量、按结果分支、失败后换模型都要跑了才知道。预算按报价累计来拦，报价为 `estimate` 的模型仍可能超出（§6）。

单个请求的报价也分三档：`exact`、`upper`（可证明的上限）、`estimate`。没有写明张数的外部图片模型属于 `estimate`，现有代码误标为 `exact`，第 1 步修正。

SQL 视图：`models`、`model_fields`、`rates`（目录），`tasks`、`attempts`、`media`、`spend`（账本）。视图是明确挑选的列，不含 `request`、`ticket`、`draft` 和 `source_url`，因为里面可能有仍然有效的签名地址。

## 9. 云端叠加与应用

- `picaCloud()` 实现同一个 Provider 类型。CLI 只看到它更贵或更便宜，看不到积分。
- 团队共享历史、跨机器去重由云端按组织完成，本地账本照常记录本机的部分。
- 积分扣款、文件登记、任务成功在云端是同一个事务，所以业务整体提供，不拆成插件。
- 产品应用直接调用云端 API，不运行本地执行器（Worker 和 Convex 里没有 SQLite 与文件系统）。终端用户的额度归应用，云端用 `subject` 区分用户并返回成本。

## 10. 落地顺序

每步独立可验收，前一步通过再开下一步。

0. **骨架（已完成）**：仓库、`core`、`fal`、`pica peek`、随代码迁来的计价与 schema 测试。
1. **地基**，不花钱：
   - 账本与执行器，配假 provider。
   - core 改用 `media://`，fal 实现 `prepare`，修正默认值与报价标记，不认识的 fal 状态算读取异常而不是等待。
   - argc-repl 补两个通用能力：宿主终止本轮、移除时钟与随机数。引擎内部已有不可捕获的 `stop()`（`CALL_LIMIT` 在用），要开放给宿主，并把“停收新调用”与“取消在途调用”分开。
   - 验收：oracle 测试在任意交错的崩溃、丢应答、并发、作废和重跑下，下面的不变量全部成立。
2. **一次真实生成**：精选模型、fs 存储、`repl`、`job.*`、预算、最小的 `query`。
   - 先花几分钱实测 §11 的待验证项。
   - 验收：图生视频两步脚本，中途杀掉进程再跑，fal 侧只有两个请求；两个进程同时跑同一脚本，同样只有两个请求。
3. **看得见，换得了**：完整 `query`、`plan`、`config.*`、R2。
   - 验收：两个模型家族的 agent 零知识完成同一任务书；R2 与 fs 跑同一套存储契约测试。
4. **云端接入**：发布两个包，`apps/pica` 改用它们，积分与加价移到 Convex 侧；`picaCloud` provider 与 `auth.*`；云端按尝试 id 幂等。
5. **切换团队 CLI**：先查云端近期是否还有直接调用 `job.submit` 或 HTTP 接口的；有，就为它们保留旧身份的查找。再停收新的 YAML 清单，等在途的跑完，再删 Delta 的 `cli/` 和清单后端（`reconcile.ts`、`manifests` 等表）。外部 `fal/…` 模型也在这一步开放。

第 5 步之前，Delta 里的旧 `pica` 照常可用，两边代码会短暂重复；这期间模型目录的改动只在本仓库做。

不迁移云端的旧任务身份：旧清单在新 CLI 里跑不了，不会有人原样重跑；旧成品可以当素材引用。Delta 仓库里除 `apps/pica` 自身外没有调用方，仓库外的由第 5 步检查。

一处能力变化：旧清单由服务器一路推进到底，新脚本退出后只有已提交的那一步继续，下游要等下次运行。

**不变量：**

- 每次可能收费的提交，发送前都已有落账的尝试和预算占用。
- 没有 `job.retry` 的授权，不会对结论未知或可能已收费的尝试再发一次。
- 一个外部请求最多被一次尝试认领。
- 迟到、重复或作废后的回执，不改变任务当前结果，也不减少已记的花费。
- 每个未完成的状态，都有自动推进或明确的命令出口。
- 宿主终止本轮后，没有新的提交开始；作废的尝试也不会再发出。

## 11. 已验证与待验证

已验证：

- 迁来的计价、结果、探测测试全部通过，去掉积分后成本不变。
- 同一 CLI 可以挂两个 REPL（`repl` 与 `plan`）并共用全局函数，不需要改 argc。
- 普通异常形式的 `PENDING` 会被 `try/catch`、`allSettled`、`race` 吞掉，并以成功退出。
- `one_attempt` 索引在随机交错模拟中没有重复付费（§3）。只是模型，正式实现仍需第 1 步的 oracle 测试。

只读过 fal 文档，第 2 步开头实测：

- 列表多久能看到新请求，排队中的是否可见，账号关闭请求存储时是否还有请求体。
- 结果地址和 `stage` 上传地址的有效期，是否撑得过长队列。
- 失败的请求再读结果时返回什么，5xx 是否确实不收费。

## 12. 待定

- **是否开源、何时开源**：仓库先设为私有。裸版的定位适合像 tap 那样公开，但公开前要定许可证。
