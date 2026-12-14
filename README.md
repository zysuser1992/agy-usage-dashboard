# AGY Usage Dashboard

Google Antigravity 原生插件：提供**会话上下文大小实时诊断**（右侧辅助面板 Sidecar）与 **CC-Switch 增强版历史 Token 用量与成本分析大盘**（左侧边栏全屏 MCP App）。

## 核心功能

### 1. 右侧辅助面板 · 上下文监控（Sidecar）
- **自动跟随当前会话**：通过宿主注入的 `window.sidecar.conversationId` 实时跟踪当前活跃对话，每 1.5 秒 O(delta) 增量轮询，零模型 Token 开销。
- **窗口容量与预警**：展示当前上下文占用（含执行中工具结果的待结算增量）、模型上限占比分段进度条、200K 阶梯计费提示及超阈值 `/compact` 提醒。
- **增长趋势与构成拆解**：绘制逐步上下文增长曲线（自动标记 `/compact` 压缩回落点），拆解系统基线 / 工具返回 / 模型输出 / 用户输入占比，并定位 Top 6 大体积步骤。
- **子代理归属统计**：自动关联当前会话派生的 `invoke_subagent` 与 `/swarm` 子代理，单独汇总其模型、请求数、峰值上下文与累计成本。

<p align="center">
  <img src="assets/context-monitor.png" alt="右侧辅助面板 · 上下文监控（Sidecar）" width="380" />
</p>

### 2. 左侧边栏全屏页 · 用量统计（MCP App）
- **完整时间选择器**：支持 `当天 / 近 24 小时 / 近 7 天 / 近 14 天 / 近 30 天 / 全部` 快捷预设、分钟级起止时间输入、月历范围选择与「结束时间跟随当前时刻」动态滚动。
- **跨端多维筛选**：自动扫描本机 Antigravity App / CLI / IDE 日志，支持按端、主会话/子代理、项目、模型及已清理会话筛选。
- **交互式 KPI 与时序柱状图**：点击「总成本 / 总请求数 / 真实消耗 Tokens / 缓存命中率」卡片实时切换柱状图指标（`<=48h` 按小时聚合，`>48h` 按天聚合）。
- **四维明细表与账本留存**：提供「请求日志 / 会话排行 / 项目排行 / 模型」四 Tab，支持点击会话查看上下文详情；增量账本持久化至 `~/.gemini/antigravity/plugin_data/agy-usage-dashboard/`，删会话不丢历史账单，支持导出 CSV / JSON。
- **自定义单价与阶梯计费**：内置主流 Gemini / Claude 及 `gemini-4-carbon-high`、`gemini-4-neon-high` 等内部代号预设单价（含 `>200K` 阶梯价），左右两侧共享同一份 UI 配置。

![左侧边栏全屏页 · 用量统计（MCP App）](assets/usage-dashboard.png)

## 开发与本机安装

```bash
# 1. 安装前端打包依赖（仅开发构建时需要；运行时零外部依赖）
npm install

# 2. 构建单文件 MCP App 前端产物 dist/usage-dashboard.html
npm run build

# 3. 运行核心单元测试
npm test

# 4. 软链挂载到本机 Antigravity 插件目录
npm run install:local
```
