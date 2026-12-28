---
name: Office 文档（平台内置）
description: 平台内置的通用方法：生成或修改商务级 Word（docx）、Excel（xlsx）、PowerPoint（pptx）和 PDF 文件，并在交付前执行 verify_artifact 质检，能看图时再逐页审查视觉预览。目录中有更专门的文档类 Skill 时优先使用后者。
version: 1.2.1
allowed-tools: [read, glob, grep]
---

# Office 文档

适用于用户要求交付 Word、Excel、PPT 或 PDF 文件，或修改已有的此类成果。只要求文字回答时不必使用。需要配色、字号阶梯与排版自检细则时，可读取本 Skill 目录下的 `references/office-design-standards.md`。

## 先确认工具链与数据口径

1. 执行说明列出了当前执行容器实际可用的工具（`python3` 及 `python-docx`、`openpyxl`、`python-pptx`、`pandas`，`pandoc`，LibreOffice `soffice`，`pdftoppm`）。只使用已列出的工具，不联网安装依赖。
2. 内容来自用户上传文件时，先激活目录中的“文件分析（平台内置）”完成程序化核算与口径核对，数据算准后再写入文档。
3. 修改已有成果时，从 `input/original/` 只读读取原件，修改后将完整文件写到 `output/<原文件名>`（沿用原名以形成新版本）。脚本在命令中直接运行（`python3 - <<'EOF' ... EOF`），不要把脚本留在 `output/`。

## 商务级制作标准

- **Word（`.docx`）**：使用 `python-docx` 生成。
  - 建立清晰层级（封面/标题区 → 核心结论摘要框 → 编号正文标题 → 数据表格 → 行动建议）；使用内置标题样式以便生成目录导航，严禁用连续空格或空行凑排版。
  - 中文字体显式设置 `Noto Sans CJK SC`（或兼容无衬线字体），保持统一克制的商务配色（1 个主色 + 1 个强调色 + 中性灰），避免高饱和杂色。
  - 表格设置浅底表头、合理列宽、数字右对齐、单元格内边距与 `cantSplit`（防止单行跨页截断）和 `tblHeader`（跨页重复表头）。
- **Excel（`.xlsx`）**：使用 `openpyxl`（数据处理可配 `pandas`）生成。
  - 复杂分析分为“总览 / 看板”与“明细数据”多 Sheet；删除无用的默认空 Sheet。
  - 所有合计、占比、差异、同比环比一律使用真实 Excel 公式（如 `=SUM(...)`、`=IFERROR((B2-C2)/C2, 0)`），禁止把计算结果写死为纯文本。
  - 统一数字格式（金额 `#,##0.00`、整数 `#,##0`、百分比 `0.0%`、日期 `yyyy-mm-dd`），冻结表头首行，开启筛选，按内容最大显示宽度（中文按 2 字符宽估算）自动设置列宽并留 4 字符安全余量，避免 `###` 截断；配置横向/缩放打印适应页宽。
  - 严禁宏、外部工作簿链接、DDE 或 `WEBSERVICE` 等远程数据公式。
- **PowerPoint（`.pptx`）**：使用 `python-pptx` 生成。
  - 使用 16:9 宽屏（13.333 × 7.5 英寸），统一母版配色与字号阶梯（标题 24–28pt、卡片小标题 14–16pt、正文 12–14pt）。
  - 每页聚焦一个核心观点，使用行动型结论标题（Action Title）；正文精炼、留白充足（单页文字一般不超过 200–300 字，防止文本框溢出或遮挡）。
  - 数据优先用简洁表格或高分辨率图表（`dpi >= 150`）呈现，绝不让文字与图形重叠；不要嵌入音视频或外部链接。
- **PDF**：由 `docx`/`xlsx`/`pptx` 经 `soffice --headless --convert-to pdf --outdir output <文件>` 转换，或由 HTML/脚本生成；生成后同样走下面的质检闭环。

## 交付前强制质检闭环

产出文件写入 `output/` 顶层后，向用户回复前**必须**执行以下闭环。第 3、4 步只在本次可用 `read_image` 时执行；不可用时跳过，不要声称核对过视觉效果：
1. **调用 `verify_artifact`**：传入 `{ "path": "<文件名>" }`；可用 `read_image` 时加上 `"renderPreview": true`（多页文档可按需设置 `maxPreviewPages`，默认前 6 页）。
2. **修复静态与公式错误**：若 `verify_artifact` 报任何 `error`（如平台合规拦截、Excel 公式错误 `#REF!`/`#DIV/0!`/`#VALUE!`/`#NAME?`/`#N/A`、空文档等）或严重 `warning`（如空 Sheet、PPT 单页字数过密、未替换占位符），立即修改脚本重新生成。
3. **视觉逐页审查（`read_image`）**：对 `verify_artifact` 返回的 `previewImages`（位于 `work/verify-preview/...`），立即调用 `read_image` 逐页检查：
   - 文字或数字是否被截断（如 Excel 出现 `###`、PPT 文字超出文本框或重叠）；
   - 中文是否正常显示（无方框乱码）；
   - 表格列宽、分页与对齐是否美观清晰，图表标签是否遮挡。
4. **发现视觉缺陷必须返工复验**：修改脚本调整列宽/字号/分页/边距后重新生成，再次运行 `verify_artifact(renderPreview: true)` 并用 `read_image` 复核受影响页面，确认无误后再交付。
5. 工具链不可用或执行容器受限时，改为输出当前可用格式（如 Markdown 或 CSV）并如实说明原因。
