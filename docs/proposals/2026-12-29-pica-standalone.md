---
type: Proposal
title: Pica 独立立项 — 用代码编排生成，自带 key，本地去重
description: >
  Pica 从 Delta 拆成独立项目：一个不需要账号的 CLI，agent 用 SQL 查、用脚本生成；
  provider 和 storage 是两道可替换的接口，去重账本在本机。云端仍在 Delta，以 provider 身份接入。
status: draft # draft | accepted | superseded
version: 0.9
generated: { by: claude-code/claude-opus-5-6, at: '2026-12-29T00:00:00+08:00' }
stale_after: 2027-03-31
tags: [pica, aigc, cli, repl, byok, idempotency]
---

# Pica 独立立项

> v0.6：Gemini Carbon 做过结构评审，GPT Astra 做过两轮细节评审，裁决见[评审记录](2026-12-29-pica-standalone.review.md)。原生参数、`File`、以 job 为单位取回由东东 2026-12-29 定。

## 1. 结论

- **裸版完整可用**：自己的 fal key、本地文件、本地账本，不需要 Pica 账号，不连我们的服务器。
- **Agent 的界面是 SQL 加代码**：`pica query` 查，`pica run` 跑脚本生成。YAML 清单删除，脚本就是依赖图。
- **同一段脚本可以反复跑**：`generate` 的语义是“确保存在”，做完的直接返回，在跑的接上，没有的才提交。
- **承诺的是不擅自重复付款，不是所有中断都能自动恢复。** fal 没有幂等键，两者冲突时停在未知状态，交给调用方明确处理。
- **模型写作 `provider:model_id`，参数和返回值用 provider 原生的**，和 tap 的 `call` 一样。只有文件统一成 `File`。
- **两道接口**：Provider（谁执行、谁收钱）和 Storage（字节放哪）。账本不是接口。
- **云端是一个 provider**：组织、积分、加价、团队共享都在云端，内核里没有这些概念。

方向来源（2026-12-29）：东东提出业务与 BYOK 分层、SQL 加 REPL、任务必须幂等、存储可替换、独立立项，明确认可跨机器去重属于云端，并定下原生参数、`provider:model_id`、文件即引用加 push / pull。BYOK 免账号、删除 YAML、REPL 无会话是据此给出的建议，已说明取舍，东东未提异议。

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

- `packages/core`：任务身份、美元计价、媒体探测、schema 转 TypeScript、两道接口的类型。纯函数，只用 Web API。
- `packages/fal`：fal 的协议（队列、webhook、目录、账单）、哪些字段是文件、计价补充。
- `packages/cli`：配置、本地执行器、账本、fs 与 R2 存储、命令。

留在 Delta 的 `apps/pica`：Convex 后端、网页、OAuth、积分账本，以及**精选模型目录和它到 fal 的映射**，那是 `pica:` 这个 provider 自己的产品。它以后依赖 `@celados/pica-core` 和 `@celados/pica-fal`，不再自带协议代码（§10 第 4 步）。

云端和本地**共用纯函数，不共用执行循环**。云端的状态推进依赖 Convex 事务，本地依赖 SQLite，硬凑一个抽象两边都受限。

裸版不做团队共享、跨机器去重、后台执行、额度与账单。唯一的网页是 CLI 内嵌的[本机审阅画布](2026-12-30-live-review.md)，由同一二进制按需启动后台服务。它只读账本，只向 `boards.db` 写入审阅，不加载项目配置、不执行脚本，空闲 30 分钟退出。

## 3. 数据形状

三个事实，各有自己的生命周期：

- **任务（job）**：有人要过这个结果。由身份唯一确定。
- **尝试（attempt）**：向某个 provider 付费提交一次，结果和花费都记在它身上。
- **文件（file）**：某个内容哈希的字节，带探测到的事实。放在哪里不是它的属性。

```sql
CREATE TABLE jobs (
  id          TEXT PRIMARY KEY,          -- job_…，由身份算出，同一任务在哪都一样
  identity    TEXT NOT NULL UNIQUE,      -- §4
  model       TEXT NOT NULL,             -- fal:<endpoint>、pica:<id>
  input       TEXT NOT NULL,             -- 规范化后的 JSON，文件写作 {"$file":"<sha256>"}
  take        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE TABLE attempts (
  id            TEXT PRIMARY KEY,        -- att_…，也是交给云端的幂等键
  job_id        TEXT NOT NULL REFERENCES jobs(id),
  provider      TEXT NOT NULL,           -- Provider.id，指到具体账号
  run_id        TEXT NOT NULL,           -- 哪次命令发起，供 perRunUsd 求和
  owner         INTEGER NOT NULL,        -- 发起进程的 pid，它退出后别人立即可以接手
  state         TEXT NOT NULL,           -- claimed | sending | unknown | accepted | delivering | done | failed
  wire          TEXT,                    -- 真正发出的请求，sending 起非空
  request_id    TEXT,                    -- 外部请求 id，accepted 起非空
  ticket        TEXT,                    -- provider 的完整回执
  draft         TEXT,                    -- 厂商结果和它报告的用量，delivering 起非空
  result        TEXT,                    -- 文件同上，done 起非空
  failure       TEXT,                    -- { kind: rejected | busy | account | failed, message }
  trouble       TEXT,                    -- 最近一次读取或下载失败 { message, since }，成功即清空
  rate_card     TEXT,                    -- 提交时冻结；用户同意跑报不出价的模型时为空
  quote         TEXT,                    -- 完整报价，结算要用其中的用量；同上
  quoted_nano_usd INTEGER NOT NULL,      -- 报价金额，供预算求和
  cost_nano_usd INTEGER,                 -- 确认未收费为 0；不知道为空，按报价计
  claimed_at    INTEGER NOT NULL,
  sent_at       INTEGER,
  settled_at    INTEGER,
  dismissed_at  INTEGER,                 -- 作废后只剩花费有意义
  UNIQUE (provider, request_id)          -- 一个外部请求只能被认领一次
);
-- 一个任务最多一次未作废的尝试，不论成败
CREATE UNIQUE INDEX one_attempt ON attempts (job_id) WHERE dismissed_at IS NULL;
CREATE TABLE files (
  sha256 TEXT PRIMARY KEY,
  content_type TEXT NOT NULL, bytes INTEGER NOT NULL,
  width INTEGER, height INTEGER, duration_seconds REAL, fps REAL,
  source_url TEXT                        -- 从哪里取来的；字节丢失时先试它，取回后必须核对哈希
);
CREATE TABLE file_copies (
  sha256 TEXT NOT NULL REFERENCES files(sha256),
  storage TEXT NOT NULL,                 -- 远端副本标识（如 r2:<account>/<bucket>/<prefix>）
  copied_at INTEGER NOT NULL,
  PRIMARY KEY (sha256, storage)
);
```

**`one_attempt` 是防重复付费的核心。** 已完成和已失败的尝试也占着位置，所以拿着过期查询结果的进程插不进第二次。随机交错模拟（两个以上进程、崩溃、丢应答，各 2 万轮）：只约束“进行中”的旧索引重复付费 462 次，这条为 0 次。

任务没有 `status` 和 `result` 列：两者都取自那次未作废的尝试，不会出现两处不一致。迟到的回执只写进自己那次尝试，作废过的写了也不影响任务。

账本在 `~/.local/share/pica/ledger.db`（遵循 `XDG_DATA_HOME`），整机一份。**任务与存储无关**：换存储不会让已付费的结果失效，缺的字节从已有副本补齐。

## 4. 任务身份

```text
identity = sha256(canonical({ v: 1, model, input, take }))
```

- **`model` 含 provider**：`fal:` 和 `pica:` 参数不同，是两个任务。不含账号，换 key 或换 fal 账号后已有结果继续有效。
- **文件按内容**：`File` 一律以字节的哈希计入。同一张图换路径、换签名地址，都不会重复花钱。
- **裸字符串按原文**，即使它是网址：字段可能要的是网页而不是文件，擅自下载会让内容一变就重新付费。要按内容去重就写 `file('https://…')`；取不到而账本记过同一地址时，用当时的内容。
- **输入原样计算，不去也不补默认值。** 原生 schema 由厂商随时更新，我们守不住它的默认值。代价是“省略”和“写明默认值”算两个任务。
- **`take` 默认 0**：想再抽一张就写 `take: 1`。模型自己支持 seed 时，它是普通输入字段。

## 5. 执行与失败

一次 `generate`：

1. 算身份，读未作废的尝试。已完成且字节在，返回；进行中，接着推进。
2. 没有，则 `prepare`：离线构造请求并报价，不上传、不花钱。
3. **一个写事务**内核对预算，写入任务和 `claimed` 尝试。写入成功的进程才能继续。
4. `submit`：provider 上传素材，然后**过发送闸门，再发出付费请求**。
5. 存回执，轮询。同步返回结果的厂商和云端命中，跳过这一步。
6. 拿到结果先存 `draft`，再下载、探测、存好字节，最后用一个事务写结果、文件和成本。**存好才算成功。**

```mermaid
stateDiagram-v2
  [*] --> claimed
  claimed --> sending: 过闸门
  claimed --> [*]: 没发出，作废重来
  sending --> accepted: 收到回执
  sending --> delivering: 直接收到结果
  sending --> failed: 明确被拒
  sending --> unknown: 应答丢失或超时未更新
  unknown --> accepted: 对账认领，或回执迟到
  accepted --> delivering: 拿到结果
  accepted --> failed: 厂商报告失败
  delivering --> done: 全部存好
```

**发送闸门**是一次同步调用 `send(wire)`，做三件事：复核这次尝试仍有效、本轮没有终止；把真正要发的请求落账；转为 `sending`。任何一条不满足就抛出，provider 发不出去。

- **闸门之前**无论怎么失败或崩溃，都确定没花钱，可以直接接手重来。上传几百兆素材时断掉不会变成悬案。
- **闸门之后**没有明确应答，一律是 `unknown`。
- 电脑休眠后醒来的旧进程、被宿主终止的本轮，都被同一道闸门拦下，不需要进程锁。模拟 1 万轮（崩溃、接手、作废、丢应答）：没有闸门时已作废的尝试仍发出 3256 次，有闸门为 0。

没有后台进程推进任务。每次运行碰到一个尝试，就从它的状态往下推进。`claimed` 和 `sending` 属于发起进程，它退出或超时后才由别人接手；误判它已退出也不会重付，闸门会拦下。`sending` 超过提交超时仍未更新，转为 `unknown`。

**每次运行还会顺带收尾本机全部在途的尝试**，不限于当前脚本用到的。agent 常在等待时改提示词重跑，旧任务从此不再被脚本提到；没人收的话，付过费的视频会随远程地址过期而丢失，花费也一直悬着。收尾只推进、不发起，不阻塞当前脚本。

**自动动作只由已知事实决定：**

| 已知事实                   | 状态                     | 自动做什么                                                 |
| -------------------------- | ------------------------ | ---------------------------------------------------------- |
| 没被接受，厂商繁忙         | `failed: busy`           | 作废并重发，花费记 0                                       |
| 没被接受，key 或余额有问题 | `failed: account`        | 本轮不再发新请求，在途的照常收尾；下次运行可重发，花费记 0 |
| 没被接受，请求本身有问题   | `failed: rejected`       | 记住，重跑报同一个错误，花费记 0                           |
| 不知道有没有被接受         | `unknown`                | 只对账，**永不重发**                                       |
| 已接受，读不到状态或结果   | `accepted` + `trouble`   | 用原回执继续读，换 key 也一样                              |
| 已有结果，下载或存储失败   | `delivering` + `trouble` | 继续下载                                                   |
| 已接受，之后失败           | `failed: failed`         | 记住。可能已收费（fal 对部分 422 照收），不重发            |

下载收到明确的地址失效（401 / 403 / 404 / 410）且尝试持有原回执时，先用原回执免费重读并按文件位置只替换地址（核对旧草稿未变），最多重读 3 次（含退避）；3 次用完后同一文件最后一次仍是 404 / 410 才停在 `BYTES_LOST`，401 / 403 则按普通下载故障继续退避直至超时，不引导重新付费。

**对账。** 按 provider 的 `recover` 处理：

- fal 可以按 endpoint 和时间列出请求并带回请求体（`GET /v1/models/requests/by-endpoint?expand=payloads`）。取时间窗内全部分页，按规范化 JSON 比较，排除已被认领的 request id。
- 只收 base64 的字段在 `wire` 里记哈希，对账时把列出的字节算成哈希再比。
- 请求体相同的两个请求（例如 `take: 0` 和 `take: 1`）的成品可以互换，认领哪一个都有效。失败不能互换：认错了会让脚本转去付费调用备用模型。所以**不认领已失败的请求**；有相同请求体的尝试还在 `sending` 时也先不认领，等它自己的回执。
- “没找到”不是“没发出”：返回项必有 `started_at`，排队中的请求很可能列不出来，请求体也可能缺失。所以一直是 `unknown`，只是超过 30 分钟后提示调用方可以自己决定。
- 云端以尝试的 id 为幂等键：重发同一个 id 只回放原结论，包括失败。任务身份决定能否复用结果，尝试 id 决定是不是同一次提交，两者不混用。

**唯一的付费重试入口：`pica job.retry --attempt <attempt>`。** 它不写进脚本，否则每次重跑都再付一次。

- 绑定到具体尝试并做条件更新，重复执行同一条命令不会误伤后来的尝试。
- 只接受已经有结论或确实卡住的：`failed`、`unknown`、带 `trouble` 的、被接受超过 24 小时仍无结果的、字节丢失且 `source_url`（含用原回执刷新后的新地址）取不回的 `done`（厂商明确说没了，或取回的内容变了；只是连不上不算，下次再取）。正常进行中的拒绝；想要另一张用 `take`。
- 作废不抹掉花费，预算照常计入。

## 6. 配置

```ts
// pica.config.ts，从当前目录向上找，随脚本进 Git
import { definePica, fal, picaCloud, r2 } from '@celados/pica/config'

export default definePica({
	providers: [fal({ apiKey: 'env:FAL_KEY' })], // 前缀决定用哪家；同一家可以有几个账号，按顺序用
	outDir: './public/assets', // pull() 的默认去处，默认 ./pica-files
	storage: r2({ … }), // 可选：本地之外再存一份
	budget: { perRunUsd: 5, perDayUsd: 20 },
})
```

- 这就是项目级配置，不另设 `pica.json`。
- **团队共用一份**：`~/.pica/pica.config.ts` 是本机公共配置，团队把它软链到 `~/workspace/config/pica/pica.config.ts`（与 tap、vox 同一约定）。项目自己的文件盖在上面，只写不同的字段：`providers`、`storage`、`outDir` 整项替换；`budget` 逐个限额替换，只改单次上限不会放宽每日上限。只有公共配置时，`outDir` 从当前目录算。
- **密钥与登录怎么共用**：fal 的 key 是 `latch://` 引用，谁有保险库权限谁就能用。Higgsfield 没有 key，登录留在每台机器的 `mcpx` 里，各自登一次、账号名一致即可；没登的账号会被跳过。不做集中存放的 Higgsfield 令牌：它的刷新令牌只能用一次，几台机器共用一份会互相吊销。
- 密钥可以写引用（`env:`、`file:`、`latch://`），也可以直接给值，例如 `import { k } from './.secret.ts'`（自己放进 `.gitignore`）。放哪里是用户自己的事，Pica 不拦（东东 2026-12-30 定，3.1.0 起；此前写明文会被拒绝）；只保证不打印、不写进日志。
- 没有配置文件时，若有 `FAL_KEY` 环境变量，等价于上面的默认配置。装完就能用。
- **尝试绑定账号名**（`fal:main`，来自 `fal({ account: 'main', … })`，不写就是 `main`），轮换 key 不影响恢复。配置里找不到原账号时报错并说明缺哪个，不会换到别的账号继续。
- **同一家可以配几个账号**，写在前面的先用。只有**确定没被接受**（`account`：余额或 key 有问题；`busy`：并发已满）才换下一个。Higgsfield 积分不够时的真实文案没有实测过，所以提交前先读一次余额，不够就直接换号，不靠认文案；`unknown` 绝不换，否则可能付两次。全部账号都被拒，才停掉本轮的新发送。任务身份不含账号，所以用哪个账号做出来的结果都能复用，已提交的始终由原账号读回。
- **预算**在 §5 第 3 步的事务里核对，并发进程不会一起越线。
  - `perDayUsd` 是主要的闸门：累计当天全部尝试，含作废的；花费未知的按报价计。
  - `perRunUsd` 只管一次命令，防一段脚本写错。重跑会重新计，由每日上限兜底。
  - 超出时只停新的发送，已付费的任务照常收完。
  - 两者按报价控制。报价标为 `estimate` 的模型（§8）可能超出，结算后计入当天。
  - **报不出价的模型默认拒绝**，要在配置里逐个写明：`budget.allowUnpriced: ['fal:…']`。360 个 fal 模型里能报价的约一半（2026-12-29），其余按 `units`、计算秒或输出时长计费，提交前没有依据。`spec(id)` 里仍能看到单价。

## 7. 接口

类型在 [`provider.ts`](../../packages/core/src/provider.ts) 和 [`storage.ts`](../../packages/core/src/storage.ts)，这里只写理由。

- **provider 是端到端的适配器**，不是 fal 队列的四个步骤。怎么上传、同步还是异步、结果里哪些是文件，都在它里面解决，执行器不猜厂商的字段。
- **`prepare` 离线**：只拿文件的事实（类型、大小、时长），构造请求并报价。预算没过之前不上传任何东西。
- **`measure` 按实际交付算成本**，用报价时冻结的单价。没有它，按上限报价的视频会一直按最长时长记账。算不出时为空，继续按报价计。
- **`submit` 拿到字节和闸门**。fal 上传到临时空间或用 storage 的签名地址；收 multipart 或 base64 的厂商直接发字节；云端先按哈希问缺哪些，命中则一个字节都不传。
- **`submit` 可以直接返回结果**：同步厂商和云端命中不必伪造回执。
- **结果由 provider 拆好**：`data` 是原生结果，其中的文件换成 `{"$output": n}`，字节或地址在 `files[n]`。核心不再有网页托管的类型白名单，SVG、字幕、模型权重都能存。
- **`recover` 必填**：新 provider 必须回答“应答丢了怎么办”，编译器不让它跳过。
- **`poll` 只报告事实**：读取失败一律是 `no_answer`，不会变成任务失败。
- **只统一外壳和查找，不统一模型字段。** `Job`、`File`、错误分类、花费、重试处处一样；参数和返回值保持原样。
  - 任务身份按输入计算。字段一经映射，映射规则的每次改动都会让同样的输入代表另一个请求：要么错误复用，要么重新付费。
  - 各家同名字段含义不同（尺寸可能是枚举、宽高或比例），硬合并会丢能力或悄悄改变效果。
  - 去掉的只有传输外壳（排队状态、日志）。结果里的字段一个不删：`metadata`、`timings` 对有些模型就是产出。
  - 想用一套参数切换模型，用 `pica:` 精选模型，或在脚本里写个小函数。
- **provider 不再提供 `describe`**：模型列表、原生 schema（含 `format: file` 标记）与目录价格全部来自 CI 预构建并发布到 R2 的目录包（§8）。`prepare` 所需的默认值与输出类型随 `ProviderRequest` 从本机目录传入；每次付费提交前的**实时报价**（fal `/v1/models/pricing`、Higgsfield `estimate_*_cost`）、上传、提交、轮询、对账、换账号与实耗结算不变。
- **不在目录中的模型不能生成**：没有 schema 无法在本地拦截错误参数（Higgsfield 会悄悄改写不认识的参数并照样收费）。遇到未收录的模型 id，CLI 会最多每分钟检查一次 `latest.json`，仍找不到即报 `MODEL_NOT_FOUND`、本机相似模型与目录更新时间。
- **storage 只按哈希存取**，不认识任务和文件名。`pull()` 是导出，不是存储。
- **本地一份始终存在**（`~/.local/share/pica/files`），所以 `file.path` 总是真的。R2 是可选的第二份：多一个持久副本，并能直接签地址给厂商读，省去上传。
- **`put` 必须校验完整、原子可见、同哈希并发安全**，否则写到一半的文件会被 `has` 当成成品。
- storage 没有删除。清理需要知道谁还在引用，属于账本，v1 不做。

## 8. Agent 界面

命令一共这些：

```text
pica query --sql "…"           只读 SQL，看一切：模型与签名 spec(id)、任务、历史、文件、花费、账号、配置、审阅
pica plan [--board <name>] [--review] --code - < clip.js   试运行：复用哪些、新建哪些、每步文件来源、大约多少钱
pica run [--board <name>] [--review] --code - < clip.js    执行；短片段用 heredoc
pica live [--board <name>]     打开该画布最新一次计划或执行，打印本机链接
pica live --review rev_…       续等并取回指定审阅，不执行脚本
pica job.wait --jobs [job]…    等完并存好；不写 job 则收尾本机全部在途任务
pica job.pull --jobs <job>…    等完，再把整个任务的文件导出到项目
pica job.retry --attempt <attempt>  作废这次尝试，允许再付一次
pica config.{init,check}
pica auth.{login,logout}   只在用云端时需要
```

`plan` 在报告里给出本机链接，`run` 开始时写到 stderr，结果里再给一次。链接固定到该次记录，重跑后旧页面提示有新版本。默认不等审阅，服务不可用不影响命令结果。加 `--review` 在计划或执行完成后等待交回，超时或服务不可用时附上原结果与续等命令。`reviews` 保留意见与取走时间。测试和 CI 默认关闭，`PICA_LIVE=0` 可显式关闭，关闭时带 `--review` 在执行前拒绝。

**`query` 是视图，`run` 是行动**：看都用 SQL、不花钱，只有跑脚本会付费。曾有的 `pica peek` 与 `spec(id)` 输出相同，1.1.0 删除，看签名只留一种写法；原 `repl` 于 3.0.0 改名 `run`（见[改名提案](2026-12-30-run-command.md)）。

脚本（字段名以 `spec(id)` 为准）：

```js
const hero = await generate('fal:bytedance/seedream-5.5', { prompt: '…' })
const clip = await generate('fal:bytedance/seedance-2.5/image-to-video', {
	prompt: '…',
	image_url: hero.result.images[0], // 也可以是 file('./1.png')，自动 push
})
await clip.pull() // <outDir>/job_…/video.mp4
```

### 签名

`SELECT spec('fal:<endpoint>')` 把厂商公布的 JSON Schema 转成 TypeScript，一次可看多个。没有手写的类型，新模型上线就能看：

```ts
// fal:google/nano-banana-3/layer-decomposition · image-to-image · <单价>
type Params = {
	image_url: File | string // Input image URL to decompose into 3 to 6 full-canvas …
	num_layers?: number // default: 4, range: 3~6
	…
}
type Response = {
	layers: File[] // Full-canvas registered PNG layers in z-order …
	description: string | null
	usage: { cost: number; … }
}
```

- **头部是可以照抄的调用**：`generate('fal:…', params: Params, { take? }): Promise<Job<Response>>`，加上单价。只看 `Response` 会让人漏写 `.result`。
- **必填在前**，其余按厂商给的顺序；说明、默认值、取值范围写在行尾。
- **整份输出，不做 tap 那种按深度展开。** 用现有渲染器跑 360 个模型全部成功，中位数 1.6 KB，九成在 3.4 KB 内，只有 8 个超过 8 KB。
- **返回值里可空的字段保留 `| null`。** 现有渲染器会丢掉它，参数里无妨，返回值里会让脚本漏判，第 1 步修正。
- **提交前按同一份 schema 在本地校验参数**：字段写错报 `INVALID_PARAMS`，指出位置、最接近的正确名字和查看签名的命令，不花钱。
- **`sync_mode: true` 会让 fal 直接返回 data URI**，同样收成 `File`。

### 任务

```ts
generate(model, params, options?: { take?: number }): Promise<Job<Response>>
```

`params` 只放厂商的参数；`take` 是我们的，放第三个参数，不会和厂商同名字段冲突。

**`generate` 返回 job**，不直接返回结果。取回、花费、追溯都以任务为单位，原生返回值里也没有地方放它们：

```ts
type Job<Response> = {
	id: string
	result: Response // spec(id) 看到的 Response，原样
	assets: File[] // 结果里的全部文件，按出现顺序
	costUsd: number | null
	pull(dir?: string): Promise<File[]>
}
```

- **`job.pull()` 是主要的导出方式**：全部文件写进 `<outDir>/<job>/`，按结果里的位置命名（`layers-2-image.png`），并附一份 `result.json`，其中的文件换成相对路径。图层的顺序、位置、文字识别因此和图片放在一起。给了目录就写到那里。
- **只要一个文件，或要指定文件名**：`clip.result.video.pull('./out/hero.mp4')`。
- **取以前的任务**：命令行用 `pica job.pull --jobs job_…`；脚本里用 `job('job_…')`，得到同样的 job，可以接着当输入。没做完就接着等，但绝不触发新的生成。
- 重复 pull 无害：内容相同就跳过。
- **`file`、`job` 可以被脚本里的变量遮住**：`const job = await generate(…)` 是最自然的写法，不能报错。
- **两处容易写错，当场提示**：把整个 job 当文件传，报错并指出该用 `job.result.<字段>`；同一轮用完全相同的参数调两次，提醒想要另一张要写 `{ take: 1 }`。

### 文件

**`File` 是一个引用**：本地路径或远程地址，加上类型、大小、宽高、时长。厂商在文件对象上附带的其他字段保留。

- **push**：把 `File` 传给 `generate` 就会自动上传，换成 provider 读得到的地址。
- **pull 有两层**，不需要另一个缓存抽象：
  1. 生成完**自动**取回，存进 storage。远程地址会失效，去重也靠这份字节。`file.path` 就是它的本地路径，带正确扩展名，不导出也能直接打开。
  2. `pull()` 是**手动**导出到项目里，见上。
- **storage 不放在 `~/.cache`**：那里的约定是随时可删，而这些字节是付过费的，删了可能要重买。
- **storage 也不放在项目目录**：换个项目就不能复用，`git clean` 会删掉付过费的结果，所有废稿还会随 `public/` 一起发布。项目里只放挑中的。

**怎么知道哪些字段是文件：执行时看值，展示时看 schema。**

- 传参：值是 `File` 就上传，不管 schema 怎么写。所以漏标只影响显示，不影响能否运行。
- 返回：带 `url` 的对象，以及有媒体证据（扩展名或类型）的 `*_url` 字符串，换成 `File`。沿用 `foldFalFiles` 的规则，SVG 等原先拒收的类型放开，那是网页托管的顾虑。
- 展示：参数里名字以 `_url`、`_urls` 结尾的字符串标为 `File | string`。误标（如 `web_url`）无害，因为字符串照收。
- 例外写成 `packages/fal` 里一张小表：不合命名规律的，以及只收 base64 的（如 `face_image`）。

依据：360 个 fal 模型的公开 schema（取自列表前 600 个，2026-12-29），按名称、说明和标记筛出约 510 个文件参数，3 个不合命名规律；346 个的返回值里有文件，其余几乎都只返回文字或数据。

没有公布返回结构的模型，`spec(id)` 写明未知，`plan` 同样停在用到它结果的地方。

### 执行规则

- **无会话**：重跑就能恢复变量，不需要 session id。脚本文件是可提交的产物。
- **只有三种副作用**：生成、push、pull，都按内容去重。没有 `fetch`、`import`。
- **等不完就重跑**：单轮默认等 85 秒，再留 30 秒给已发出的请求收回执（合计低于 agent 常见的 120 秒命令时限）；`PICA_WAIT_SECONDS` 可调。未完成则以 `PENDING` 结束，附 job id 和可以原样执行的命令。任务在厂商侧继续。
- **脚本只能捕获已经定案的失败**（`rejected`、`failed`），因为重跑时它们不变，换备用模型的分支也就稳定。`PENDING`、`unknown`、账号错误、预算用尽都由宿主直接终止本轮，脚本接不住。否则一个 `try/catch` 就会让备用模型被白付一次。
- **终止时不丢回执**：先关闭发送资格，还在准备的调用不会再发出；已发出的提交用自己的限时信号，不随本轮取消，宿主等它存好回执再退出。argc 现在的 `stop()` 会取消全部并只等 250 毫秒，不能直接拿来用。
- **没有时钟和随机数**：它们会让提示词每次不同，配合“超时就重跑”等于反复付费。运行前检查语法树，拒绝无参 `new Date()`、`Date.now`、`Math.random`、`crypto`，以及给 `Date`、`Math` 起别名。没有在运行环境里移除：沙箱没有 `globalThis`，也没有 `eval` 可绕，检查语法树就够，还能指出行列。
- **脚本契约：重跑时输入要相同。** `pull` 不得覆盖本轮读过的文件；要固定旧素材，写 `file('sha256:…')`，不写本机绝对路径。
- **重跑的是同一个文件，不是重新写一遍。** agent 重新输出脚本时多一个空格，提示词就变了，会再付一次。所以脚本写成文件，用 `--code - < 文件` 传入；本轮未完成时脚本会存一份副本，提示里给出可以原样执行的 `pica run --code - < <副本>`。
- **输入都有名字，没有位置参数。** 以后加字段不会破坏已有的调用；直接写值会报错，并给出正确写法。
- **调用次数上限**调高到不妨碍正常批量。真超限时提示拆分脚本，不提示重跑，因为重跑同样会超限。

**`plan` 与 `run` 共用脚本引擎**（`argc-repl/durable`），换一个宿主。它可以下载素材、查实时价格，不提交、不上传、不写文件。规则只有两条：

1. **遇到第一个没做过的任务之前**，每一步标 `hit`（复用）或 `known`（报价即提交时的报价）；**它的结果一旦交还给脚本，之后的都标 `estimated`**。文件对象携带自己的来源（哪一步的哪个位置，或 `file()` / `job()`），供 `plan` 报告来源、`boards.db` 记录依赖图和本机画布连线，不进入参数和任务身份；非文件的 JS 值（文字、数字）不追踪来源。
2. **没做过的任务，结果里只有文件给占位**：可以传给下一步，个数取自参数或默认值。下游计价要用到它的时长、尺寸时，标为“取决于上游”。脚本去读其他还不存在的值（文字、坐标）时，`plan` 就停在那里，报出已经算清的步骤和停下的字段。

不编造假的文字和数字：假值会让循环次数算错、让 `JSON.parse` 报假错误。最常见的“图生视频”只传文件，能一路报到底。

**`plan` 不承诺总价上限**：按结果分支、失败后换模型都要跑了才知道。预算按报价累计来拦，报价为 `estimate` 的模型仍可能超出（§6）。

单个请求的报价也分三档：`exact`、`upper`（可证明的上限）、`estimate`。来源是 fal 的实时单价；按 token、百万像素等计费、单价本身算不出总价的，由 `packages/fal` 的计价补充按 endpoint 给公式，没有公式就是报不出价（§6）。没有写明张数的图片模型属于 `estimate`，现有代码误标为 `exact`，第 1 步修正。

### SQL 视图与 `spec(id)`

- 目录：`models`（含跨 provider 统一的 `task`、`takes`、`makes` 三列，后两列是输入、输出的媒介，只用于查找，不参与调用；同时直接带 `unit_price`、`unit`、`default_usd`（按模型默认参数调用一次的花费，建本机缓存时用与报价相同的计价算出；`hf` 的积分在查询时按配置里的 `usdPerCredit` 折算，两家可直接比价；参数决定价格的为 null）、`default_credits`、`quotable`、`popularity_rank`、`released_at`、`updated_at`、`tags`、`family`、`kind`、`license` 便于单表筛选，不再另拆 `rates` 表；`unit_price` 为美元单价，`default_credits` 为积分计费厂商的默认请求估算积分）、`model_fields`（`dir`、`path`、`type`、`required`、`is_file`、`default_value`、`enum_values`、`description`）、`examples`（厂商自带的示例提示词与输入）、`models_fts`（对 `id`、名称、说明、标签、示例全文检索）、`model_schemas`（每个模型的原生 `inputSchema` / `outputSchema` JSON，供 `spec(id)` 与 `generate` 使用）。
- **`spec(id)` 同步 SQL 函数**：在 `SELECT`、`WHERE`、`ORDER BY`、`JOIN` 中均可调用，直接读取本机目录并用 `renderSpecs` 渲染 TypeScript 签名（带目录价格，单次查询内按 id 缓存）。直接写出的 id 不存在时报 `MODEL_NOT_FOUND` 并给出相近的 id（漏写 `fal:` 也认得）；从行里来的（例如历史任务用过、后来下架的模型）返回 `NULL`。限制只在输出阶段生效：单次查询结果超过 10 个不同签名时，只完整输出前 10 个，其余显示 id 并给出查下一批的 SQL，不报错。
- 账本：`jobs`（提示词单独成列）、`attempts`、`files`（含本地 `path`）、`job_files`、`spend`、`jobs_fts`（对历史提示词全文检索）。
- 账号：`accounts`（`id`、`provider`、`account`、`priority`、`plan`、`balance_usd`、`credits`、`usd_per_credit`、`state`、`trouble`），来自配置，余额在查询时实时向厂商读，不缓存；读不到的账号照样有一行，并写明原因。`id` 就是 `attempts.provider`，可以直接和 `spend` 连。余额经 `Provider.balance` 读取；fal 有文档的账单接口要专门权限，普通 key 用的是它网页后台那个接口（`rest.fal.ai/billing/user_balance`），失效时只影响这一列。美元和积分各占一列，不折算成一个数。
- 配置：`config`（`key`、`value`、`file`），当前目录实际生效的值，以及是哪个 `pica.config.ts` 写的（`null` 为默认值）。它只读不改；要改就编辑 `file` 指的文件。
- **结构可以自省**：`sqlite_schema`、`PRAGMA table_info` 返回上面全部表和视图，带列注释，不加载任何数据、不联网。表的说明只写一处（`packages/cli/src/tables.ts`），`--help`、自省和报错提示都从它生成。结构与数据不能在一条 SQL 里一起查，否则数据表会显示为空，所以直接拒绝。
- **脚本里没有 `query()`**：查询结果每次可能不同，拿它拼参数会让重跑变成新任务、再付一次。先查，再把选中的 `job_…`、`sha256:…` 写进脚本。
- 目录表（含 `spec(id)`）与账本表按 SQL 实际引用惰性加载：只查账本时不打开目录也不联网；查目录时返回附 `snapshot_at`。
- `pica query --help` 直接列出全部视图、列说明、`spec(id)` 与检索示例；常见报错（未知列、未知表、FTS5 语法）附直接可改写的提示。

内置厂商的公共目录由站点包各自采集，独立私有包 `packages/catalog`（不进 CLI bundle）在 CI 编排并发布到 Cloudflare R2（`https://static.celados.com/pica/catalog/v1/`）：`fal` 每小时刷新，`hf` 每 6 小时经专用账号的 MCP over HTTP 客户端刷新（OAuth 令牌以 AES-GCM 加密存在独立私有 R2 桶，先读后刷新再条件写回，CLI 自身继续走 `mcpx`）：

- **公共目录只是一个来源**。HTTP 扩展能用本地文件、团队托管或自行采集的目录。`catalog.export` 运行指定扩展的免费采集器，原子写出本地 JSON；分发由作者负责。查询合并各站，执行按前缀加载；来源失效不会阻止其他站点工作。详见[扩展契约](2026-12-30-provider-extensions.md#5-目录和执行)。
- **契约与版本**：单份高压缩 zstd JSON（`<sha256>.json.zst`，不可变，含全量 `inputSchema`/`outputSchema`），末尾用条件 PUT（`If-Match`）更新 `latest.json`（`no-cache`，`{ format: 1, sha256, size, generatedAt, url, models }`）。格式号在路径中：向 v1 增加可选字段保持兼容，旧 CLI 忽略未知字段；破坏性变更发往 `v2/`，旧 `v1/` 保留不动，旧 CLI 仍可在逐渐变旧的数据上继续工作，并在 `snapshot_at` 看到时效。边界解析器与类型在 `packages/core/src/catalog.ts`，损坏或格式不符的包会被拒绝并保留本机旧版。
- **本机缓存**：放在可随时删除的 `$XDG_CACHE_HOME/pica`。首次使用目录时同步下载并向 stderr 打印一行提示（离线则明确报错说明原因）；之后直接读本机 SQLite 缓存。文件名带 CLI 自己的表版本号，新 CLI 升级表结构时直接从本地已有的 `package.json.zst` 重建表，无需重新下载。距上次检查超过 1 小时后，由同一二进制的后台分离进程静默检查 `latest.json`，哈希变化时下载校验、建成一份新文件名的库，最新的那份即为当前库，绝不覆盖正在被读的旧库（macOS 上库文件被替换后，已打开它的进程会一直报 `disk I/O error`），旧库被接替满一小时后清理（单机单实例、遇杀可接管、失败退避、可用 `PICA_NO_REFRESH=1`/`PICA_OFFLINE=1` 关闭，读进程永不被阻塞也不见半份文件）。
- **`spec(id)` 与 `generate`**：内置站点均直接读本机目录，不需要 key、账号或向厂商查 schema；遇到本机不存在的 id 时最多每分钟同步检查一次 `latest.json`。付费提交前仍实时向厂商询价。

查询读的是账本的内存副本与只读目录副本，怎么写都改不到账本。视图是明确挑选的列，不含 `wire`、`ticket`、`draft` 和 `source_url`，因为里面可能有仍然有效的签名地址。

## 9. 云端叠加与应用

- `picaCloud()` 实现同一个 Provider 类型，前缀 `pica:`。精选模型（统一过的参数、多模式合一、固定默认值）是它的目录，CLI 用同一个 `spec(id)` 读到。CLI 只看到价格，看不到积分。
- 团队共享历史、跨机器去重由云端按组织完成，本地账本照常记录本机的部分。
- 积分扣款、文件登记、任务成功在云端是同一个事务，所以业务整体提供，不拆成插件。
- 产品应用直接调用云端 API，不运行本地执行器（Worker 和 Convex 里没有 SQLite 与文件系统）。终端用户的额度归应用，云端用 `subject` 区分用户并返回成本。

## 10. 落地顺序

每步独立可验收，前一步通过再开下一步。

0. **骨架（已完成）**：仓库、`core`、`fal`、`pica peek`、随代码迁来的计价与 schema 测试。
1. **地基**，不花钱：
   - 账本与执行器，配假 provider。
   - `File` 与 `{"$file"}`，SVG 放开；`peek` 渲染原生 schema，本地校验参数；fal 实现 `describe`、`prepare` 和文件标记；修正报价标记；不认识的 fal 状态算读取异常而不是等待。
   - 移出精选目录和映射（`catalog.ts` 的模型表、`routes.ts`），Delta 自带的那份继续用；其中的计价公式改写成按 endpoint 的计价补充。模型 id 改为 `fal:…`。
   - argc-repl 补一个通用能力：宿主终止本轮。引擎内部已有不可捕获的 `stop()`（`CALL_LIMIT` 在用），要开放给宿主，并把“停收新调用”与“取消在途调用”分开。时钟和随机数由 Pica 自己的语法检查拒绝，不用改 argc。
   - 验收：oracle 测试在任意交错的崩溃、丢应答、并发、作废和重跑下，下面的不变量全部成立。
2. **一次真实生成（已完成）**：`fal:` 模型、`run`（原 `repl`）、`pull`、`job.*`、顺带收尾、预算、只含账本的 `query`。
   - 验收：图生视频两步脚本，中途杀掉进程再跑，fal 侧只有两个请求；两个进程同时跑同一脚本，同样只有两个请求。
3. **找得到，换得了（已完成）**：目录快照与完整 `query`、`plan`、`config.*`、R2。
   - 验收：两个模型家族的 agent 零知识完成同一任务书；R2 与 fs 跑同一套存储契约测试。
   - 验收结果（2026-12-30）：GPT 与 Gemini 系各一个 agent 只凭 CLI 自带说明做完，分别花 $0.009 和 $0.043；重跑不再付费，文件不变。
   - fal 的查价接口每个 key 约每分钟十次。实时价读不到时立刻用目录里的单价，报价标为 `estimate`；key 被拒仍然报错。
   - fal 会把已停用的模型继续列为可用（如 `fal-ai/sana`），靠 `packages/fal/src/catalog.ts` 里一张带日期的排除表剔除；已公布下线日期的看 `retires_at` 和 `replacement`，过期即从目录消失。
4. **Higgsfield（已完成）**：写作 `hf:<model>`，`higgsfield({ account, usdPerCredit })`，两个账号都用上（§6 的换账号规则）。
   - **经 `mcpx` 调用**，它已经持有两个账号的授权，每次调用都指定账号；Pica 不自己做 OAuth。调用层可替换，以后能换成直连。
   - `generate_{image,video,audio,3d}` 只是提交通道，真正的模型在 `params.model`；按模型的输出类型选工具，签名取自 `models_explore`。`*_batch` 不用：每个任务要有自己的身份和花费。
   - `medias[].value` 填 `File`，提交前换成它的素材 id。素材 id 只属于一个账号，换账号要重传。报价用 `estimate_*_cost`，实际花费取 `job_status` 的 credits，按配置里“一个 credit 值多少美元”折算，经 core 的 `credit` meter 进统一 `RateCard`。
   - 不收 `model: "auto"` 和大于 1 的 `count`、`batch_size`（用 `take`）。付款方式放账号配置，不放模型参数；调用 `generate_{image,video,audio}` 时显式传 `use_unlim: false`，避免返回 `unlim_choice` 追问而非提交。
   - 不能对账（付费实测）：传入的 `run_id` 不回显，历史和 `job_status` 里的参数都被改写过，任何匹配都是猜。所以 `recover: { kind: 'none' }`：应答丢失立即停在 `CHECK_BY_HAND`，由人去站点历史里看，不自动重发，也不换账号。
   - 实测（2026-12-30，两个账号各跑一遍“出图 → 以图改图”，共 1 credit）：每步只扣一次，余额变化与账本一致；中途超时后重跑能接上；排在前面的账号不可用时，查签名、报价、提交都换到下一个。
   - 服务端会悄悄改掉不认识的参数值并照样收费（`adjustments`），所以本地按签名先校验不可省。
   - `minUrl`、`waveformUrl` 是给网页看的预览，只留地址，不算产物。
   - 目录采集已在 CI 启用（2026-12-30）：采集账号免费且积分为零，仍能看到全部 201 个模型，签名与 credits 同付费账号一致；令牌连续轮换两次成功。登录与重新授权见 `packages/catalog/README.md`。
   - 未实测：视频、音频、3D 的付费返回；额度用尽和并发超限时的真实文案（认不出就停下，不会重复付费）。
5. **云端接入**：发布两个包，`apps/pica` 改用它们，积分与加价移到 Convex 侧；`picaCloud` provider 与 `auth.*`；云端按尝试 id 幂等。
6. **切换团队 CLI**：命令名已先行切换（2026-12-30）：`pica` 由本仓库的 GitHub release 安装，Delta 的云端 CLI 改名 `pica-cloud`，两者并存。剩下的：先查云端近期是否还有直接调用 `job.submit` 或 HTTP 接口的；有，就为它们保留旧身份的查找。再停收新的 YAML 清单，等在途的跑完，再删 Delta 的 `cli/` 和清单后端（`reconcile.ts`、`manifests` 等表）。

第 6 步之前，Delta 里的旧 CLI（`pica-cloud`）照常可用，fal 协议代码会短暂重复，改动只在本仓库做。精选目录始终归 Delta。

不迁移云端的旧任务身份：旧清单在新 CLI 里跑不了，不会有人原样重跑；旧成品可以当素材引用。Delta 仓库里除 `apps/pica` 自身外没有调用方，仓库外的由第 6 步检查。

一处能力变化：旧清单由服务器一路推进到底，新脚本退出后只有已提交的那一步继续，下游要等下次运行。

**不变量：**

- 每次可能收费的提交，发送前都已有落账的尝试和预算占用。
- 没有 `job.retry` 的授权，不会对结论未知或可能已收费的尝试再发一次。
- 一个外部请求最多被一次尝试认领。
- 迟到、重复或作废后的回执，不改变任务当前结果，也不减少已记的花费。
- 每个未完成的状态，都有自动推进或明确的命令出口。
- 没过发送闸门的请求不会发出；宿主终止本轮后、尝试作废后，闸门都不放行。
- 允许同一尝试再次过闸门的厂商（`resubmit`），每次过闸门是独立的一次发送（谁发的、何时发的）；一次发送的拒绝或无应答，只对它自己成立。迟到的旧拒绝不能把后一次已收费的发送记成免费。
- 能列出请求的厂商（`lookup`）必须先给回执，不能当场给结果：没有回执的请求会被另一个相同的尝试认走。

**怎样证明：** `packages/testkit` 有一个假厂商（三种恢复方式、有价无价、实际花费、多文件，出什么错由测试决定）和一份 provider 契约。模拟世界用真实的账本与执行器、多个进程对着假厂商跑：固定种子加每次全新的随机种子，失败时给出可重放的种子。假厂商、fal、Higgsfield 都过同一份契约。`bun run mutants` 逐一改坏上面这些保护，每一处都必须被测试发现。

## 11. 已验证与待验证

已验证：

- 迁来的计价、结果、探测测试全部通过，去掉积分后成本不变。
- `run` 与 `plan` 共用同一套全局函数与 `argc-repl/durable` 引擎（3.0.0 从 `createRepl` 迁出，见[改名提案](2026-12-30-run-command.md)）。
- 普通异常形式的 `PENDING` 会被 `try/catch`、`allSettled`、`race` 吞掉，并以成功退出。
- `one_attempt` 索引在随机交错模拟中没有重复付费（§3）。只是模型，正式实现仍需第 1 步的 oracle 测试。

真实 fal 实测（2026-12-29，共花约 $0.06，用 `flux/schnell` 和 `ltx-video/image-to-video`）：

- **两步脚本验收通过**：第二步在跑时杀掉再跑、两个进程同时跑，fal 侧都只有两个请求。
- **丢回执能找回**：请求真实送达、应答扣下、进程杀掉，重跑约 20 秒后从列表认领，没有第二个请求。请求没送到 fal 的，停在 `unknown`，不重发。
- **列表只含已开始执行的请求**：完成后约 1–3 秒可见，带请求体；一个排队 98 秒的请求在开始前一直查不到。所以“没找到”确实不能当作“没发出”。
- **失败的请求也在列表里**（`status_code` 422），被正确排除，没有误认领。
- **参数错误和素材取不到的 422 不收费**。余额减少的数额和账本记的花费完全一致。
- **结果文件响应头写明缓存 60 天**，远长于排队时间；这不等于承诺保存 60 天。
- **普通 key 读不了账单和用量接口**（403，需要管理权限的 key），所以结算用自己的计价，不查账单。

仍未实测：素材上传地址的有效期、5xx 是否收费、账号关闭请求存储时列表是否还带请求体。

## 12. 待定

- **是否开源、何时开源**：仓库先设为私有。裸版的定位适合像 tap 那样公开，但公开前要定许可证。
