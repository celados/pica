---
type: Proposal
title: 变更：`pica repl` 改名 `pica run`
description: >
  命令只留两个动词：`plan` 试跑，`run` 执行。`repl` 名不副实，改名并换掉它的自动说明；
  破坏性改动，随 3.0.0 发布，是画布与审阅提案的前置。
status: draft # draft | accepted | superseded
version: 0.2
generated: { by: claude-code/claude-opus-5-6, at: '2026-12-30T18:10:00+08:00' }
tags: [pica, cli, commands, breaking]
---

# 变更：`pica repl` 改名 `pica run`

方向由东东 2026-12-30 认可。配套的新需求见[画布与审阅](2026-12-30-live-review.md)，它在这两个命令上加 `--review`。本变更不依赖它，可以先做、先发。

## 1. 变更

```text
pica plan --code - < clip.js   试跑，不花钱（不变）
pica run  --code - < clip.js   执行，只有它会付费（原 pica repl）
```

`query`、`job.*`、`config.*` 不变。脚本的写法、`generate` / `file` / `job`、任务身份、账本都不变，**改名不会让任何任务重新付费**。

## 2. 理由

- **它不是 REPL。** 每次都是全新环境，什么都不保留；通用说明还得专门写一句 “`_` is always undefined”。它做的事是把一份脚本跑到完成，没完就再跑一遍。
- **账本早就这么叫。** `attempts.run`、`perRunUsd` 说的都是“一次 run”。
- **`plan` / `run` 是一对**：同一份脚本，先试跑，再执行。

没有采用的名字：

| 名字                   | 不用的原因                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `plan.exec`、`plan.*`  | 像是照存好的计划执行。计划不会存成产物，`run` 是重新跑脚本，读到真实结果后可能和计划不同 |
| `estimate`             | 太窄。它还检查参数、判断复用、列出依赖，价格只是其中一项                                 |
| `exec`                 | 与 `run` 同义，却多一个账本里没有的说法                                                  |
| `run --wait`、`*.wait` | `run` 本来就等生成完成。等人看是另一件事，叫 `--review`                                  |

## 3. 怎么改

- **`run` 自己定义命令**，像 `plan` 那样直接用 `argc-repl/durable` 的 `runTurn` 与 `settle`，不再用 `createRepl` 挂载。两个原因：`createRepl` 会带出一段讲 REPL 的通用说明；它也不能加 `--review` 这样的输入。留意它原本顺带做的事不能丢：输出截断与落盘、`$pica.effects`、每次运行的记录、`endGraceMs`。
- **脚本里的根变量仍是 `pica`**，`plan` 也统一成它。跟着命令改名会让 `const run = …` 的旧脚本被拒绝，让 `typeof run` 变成另一个值，也就是另一个付费请求。
- **执行时不建会话**（需要 `argc-repl` 4.2.0）。否则脚本结束后会保存快照，局部数据一大就在付费之后报错。
- **目录**：`packages/cli/src/repl/` 改名 `script/`，它同时服务 `plan` 和 `run`。运行记录从 `~/.cache/pica/repl/` 换到 `~/.cache/pica/run/`，旧目录不迁移，它是可删的缓存。
- **所有提示一起换**：首屏说明、`guide.md`、`pica.d.ts`、`PENDING` 的续跑命令、`usage.ts`、`tables.ts`、README、AGENTS.md，以及主提案 §1、§8、§10、§11 中的现行说法。历史记录（评审文档）不改。
- **旧命令不保留别名**，只给一句话：`pica repl` 失败并提示同样参数的 `pica run …`。先确认 argc 的 `onUsageError` 能接到未知命令；接不到就在 argc 补上，不在 Pica 里拦 `argv`。
- 版本 3.0.0。Pica 仓库外没有引用：`~/workspace/docs`、`config/pica`、Delta 里都没有 `pica repl`（2026-12-30 查过）。

`tap repl` 不改。它也许同样该改，但那是 tap 自己的决定。

## 4. 验收

- `bun run check`、`bun run mutants` 通过。
- 除旧命令的提示和历史文档外，全仓库搜不到 `pica repl`。
- 用 2.0.0 做完的脚本，换 `pica run` 重跑：全部命中，花费为零。
- 含 600 万字符局部变量的脚本，生成后正常返回。
- 用到 `const run`、`typeof run` 的旧脚本，行为与任务身份都不变。
- 2.0.0 留下的 `PENDING`，换 `pica run` 能接上，厂商侧没有第二个请求。
- `bun run exam` 两个模型家族都不因改名多走弯路。
