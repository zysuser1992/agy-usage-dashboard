---
name: usage-analytics
description: 查询 Antigravity 历史 Token 用量、等效 API 成本、缓存命中率排行，以及诊断当前会话上下文窗口大小、构成占比与大体积步骤。当用户询问“花了多少 token/钱”、“用量统计”、“上下文占了多少”、“为什么上下文这么大”或“打开用量大盘”时使用。
---

# AGY 用量与上下文分析

本技能配合 `agy-usage-dashboard` 插件的 MCP 工具与右侧辅助面板使用：

1. **历史用量与成本查询**：
   - 调用 `get_usage_summary`（或 `open_usage_dashboard`），按用户要求传入 `preset`（`today` / `24h` / `7d` / `14d` / `30d` / `all`）以及可选的 `project` / `model` 筛选条件。
   - 该工具会在聊天流中内嵌渲染可交互的统计视图，并返回精确汇总文本供你解读。
2. **当前会话上下文诊断**：
   - 调用 `analyze_session_context`（留空 `conversationId` 时自动定位当前会话），即可获取当前上下文窗口占用百分比、系统基线/工具输出/模型回复/用户输入四项占比、Top 大体积步骤以及派生子代理的累计消耗。
   - 若上下文占用已进入黄警/红警区间，直接建议用户执行 `/compact` 压缩上下文，并点出占用最高的 1–3 个具体步骤。
3. **打开实时监控侧边栏**：
   - 当用户希望持续观察上下文实时增长时，提示其可在右侧辅助面板打开 [上下文监控](sidecar://agy-usage-dashboard/context_monitor/)，或在左侧边栏打开「用量统计」全屏页。
