---
name: HTML 页面（平台内置）
description: 平台内置的通用方法：根据方案、数据或对话内容生成单文件、无外链、商务级可读的交互式 HTML 报告或数据看板，交付前必须调用 verify_artifact 校验。目录中有更专门的页面或报告类 Skill 时优先使用后者。
version: 1.2.0
allowed-tools: [read, glob, grep]
---

# HTML 页面

适用于用户要求“做成网页 / HTML / 页面 / 可视化报告 / 数据看板 / 演示页”等需要交付可预览页面的场景。只要求文字回答或 Markdown 时不必使用。需要 CSS 设计变量、内联 SVG 图表范式与检查清单时，可读取本 Skill 目录下的 `references/html-design-system.md`。

## 先核实内容与信息架构

1. 内容来自用户文件时，先激活目录中的“文件分析（平台内置）”，完成程序化核算并保留出处。所有展示数值与图表数据先算准再写入，绝不编造示例数充当真实数据（确需示意时显式标注“示意”）。
2. 按高管可读的视觉层级组织页面：
   - **顶部标题区**：主标题、分析范围/日期与核心一句话结论；
   - **KPI 指标卡区**：3～5 个最核心指标（大号等宽数字 `tabular-nums` + 环比/同比变动徽标）；
   - **可视化图表区**：用内联 SVG 或原生 Canvas 呈现趋势/构成/对比（带清晰的数值标注、坐标轴与图例，避免重叠）；
   - **结构化明细与洞察区**：带表头与右对齐数字的表格、关键归因卡片与行动建议；
   - **口径与来源注脚**：说明统计口径、数据来源与生成时间。

## 严格单文件与技术规范

- **绝对零外链资源**：只生成一个 `.html` 文件，所有 CSS 写在 `<style>`，交互写在 `<script>`；严禁引用任何 `http://`、`https://`、`//` 外部 CSS、JS、CDN（如 ECharts/Chart.js/Tailwind CDN）、网络字体或远程图片。执行环境与预览沙箱均断网，任何外链都会加载失败。
- **标准头部与语义结构**：包含 `<!DOCTYPE html>`、`<meta charset="UTF-8">`、`<meta name="viewport" content="width=device-width, initial-scale=1">` 和清晰 `<title>`；使用 `header`、`main`、`section`、`table` 等语义标签。
- **克制设计系统**：通过 `:root` CSS 变量统一主色、强调色、中性灰、圆角、阴影与间距；使用系统中文字体栈（`-apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif`），正文字号 ≥ 14px，对比度充足；避免堆砌花哨渐变、多余副标签或无意义说明。
- **响应式与打印友好**：桌面端合理最大宽度（如 `1120px` 居中网格），移动端自动折行且不出现页面级横向溢出（宽表包裹在 `overflow-x: auto` 容器中）；添加 `@media print` 去掉按钮/阴影并设置 `break-inside: avoid`。
- **渐进增强脚本**：核心数据与图表在无脚本时仍完整可见；仅在确有价值时使用简洁原生 JS 实现筛选、排序、Tab 切换或展开详情，严禁语法错误。

## 生成与交付前强制自检

1. `write` 工具不能写 `.html`，在 `bash` 中用 `python3` 或 heredoc 将完整页面写入 `output/<有意义的文件名>.html`（不要在 `output/` 留下草稿或中间脚本）。
2. **交付前必须调用 `verify_artifact({ "path": "<文件名>.html" })`**：
   - 确认 `status` 无 `error`（零外部资源引用、UTF-8 编码无乱码、文件大小合规）；
   - 若提示缺少 doctype/charset、正文过短或存在 `TODO`/`Lorem ipsum`/`{{...}}` 占位符，立即修正并重新调用 `verify_artifact` 验证通过。
3. 回答中简要概述页面结构与核心结论，不要把大段 HTML 源码贴进对话。
4. 不能运行命令时，改为输出结构等价的 Markdown 并说明原因。
