# Office 文档商务排版与视觉自检规范

## 1. 字体与配色基线
- **中文字体**：容器已预装 `Noto Sans CJK SC`，建议在 `python-docx` / `python-pptx` / `openpyxl` / `matplotlib` 中优先指定 `Noto Sans CJK SC`（或同时设置西文与东亚字体属性 `w:eastAsia="Noto Sans CJK SC"`），避免 LibreOffice 渲染 PDF 时中文退化或产生方框。
- **克制商务配色**：
  - 主色（标题、表头、重点数据）：深靛蓝 `#1E3A5F` 或深青灰 `#1F4E79`
  - 强调色（增长/正向、风险/负向）：青绿 `#0F766E`、砖红 `#B91C1C`、琥珀 `#B45309`
  - 辅助底色（斑马纹、摘要底框）：浅灰蓝 `#F4F6F9`，边框 `#D9E2EC`
  - 正文主色：深炭灰 `#1F2937`（比纯黑更柔和），注释灰 `#6B7280`

## 2. Word（python-docx）排版要点
- 页边距：上下 2.2cm、左右 2.2–2.5cm。
- 字号阶梯：封面大标题 22–26pt、一级标题 16pt 加粗、二级标题 13pt 加粗、正文 10.5–11pt（1.25–1.35 倍行距）、表注/页脚 9pt。
- 表格防断行：在表头行设置 `<w:tblHeader/>`，在所有数据行设置 `<w:cantSplit/>`，确保跨页时表头自动重复且单行不被拦腰截断。

## 3. Excel（openpyxl）制作与防错要点
- **公式优先**：汇总行使用 `SUM`/`AVERAGE`/`SUBTOTAL`，比率一律包裹 `IFERROR(..., 0)` 避免除零 `#DIV/0!`。
- **列宽计算**：按每列最长单元格的视觉宽度计算（ASCII 计 1，中文/全角字符计 2），最终列宽 = `min(max_width + 4, 48)`，开启长文本列 `wrap_text=True` 并显式设置合理行高。
- **打印与视图**：`ws.freeze_panes = 'A2'`、`ws.auto_filter.ref = ...`、设置 `ws.page_setup.fitToWidth = 1` 与 `ws.sheet_properties.pageSetUpPr.fitToPage = True`，保证导出 PDF 时不把一张宽表拆成左右两半页。

## 4. PowerPoint（python-pptx）排版与防溢出要点
- 画布尺寸：`prs.slide_width = Inches(13.333)`，`prs.slide_height = Inches(7.5)`。
- 安全边距：左右至少 0.6 英寸，顶部标题区 0.4–1.1 英寸，底部页脚区预留 0.4 英寸，避免元素贴边。
- 信息密度控制：每页最多 3～4 个视觉卡片或 5～6 条短句要点；文本框务必启用 `word_wrap = True`，留足高度余量（中文行高按字号的 1.4 倍预估）。

## 5. 视觉审查（`read_image`）必查 5 项
1. **无截断**：无 `###`、无被裁切的标题或单元格文字。
2. **无重叠**：图表标签、图例、文本框、页脚之间无互相覆盖。
3. **无乱码**：所有中文、符号与货币单位清晰可读，无空心方框。
4. **分页合理**：无孤立标题留在页尾、无窄列换行成竖排单字。
5. **数据一致**：总览页关键数字与明细页/正文结论完全一致。
