---
type: Reference
title: Pica Live 样例画布
description: 用本地合成素材检查真实二进制内的查看器、比较与审阅。
---

# 样例画布

在仓库根目录运行 `bun run viewer`。需安装 Bun 和含 libx264 的 ffmpeg。命令会构建 CLI，在系统临时目录生成一份独立画布，并通过该版本的 `pica live` 打开。没有厂商请求，也不读取已有项目或账本。

- 山海之间、远岫、听海和陶器习作分别覆盖图片、视频、声音和 3D 联动。播放时切换正在听的候选，检查时间不跳。3D 拖动旋转，Shift 拖动平移，聚焦模型后也可以用方向键。
- 潮汐印记可在详情复制 SVG 源码。附件与版本可换模型和下载不同格式。分段和海岸手记分别展示带时间的文字与正文。图与文字混合，不能比较。
- 初次打开可见加载状态，禁用浏览器缓存并降低网速可延长观察时间。原始模型是不可预览的 FBX，无法读取是刻意截断的 PNG。下载用的 FBX、OBJ 与训练权重只用于验证格式和访问路径。
- 左右键翻页，P 选中，X 划掉，N 写意见，I 切换详情，C 比较，空格播放，逗号和句号逐帧，+、- 和 0 缩放与重置。Esc 依次退出比较、缩放和大图。

无头检查时先运行 `bun run build`，再用 `bun tooling/viewer/sample.ts --prepare` 生成数据并取得临时目录。把它作为 `PICA_HOME` 启动 `bun packages/cli/dist/pica --live-server`，通过本机注册记录和样例库的 board、trace 建立链接。结束后停止该进程。页面与服务共用 [候选划分](src/assets.ts)，规则见[看结果](../../docs/proposals/2026-12-31-asset-viewer.md)。
