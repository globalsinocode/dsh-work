# 单文件 HTML 报告设计规范

## 1. 推荐 CSS Design Tokens
```css
:root {
  --bg: #f8fafc;
  --surface: #ffffff;
  --border: #e2e8f0;
  --text: #0f172a;
  --muted: #475569;
  --primary: #1e3a5f;
  --accent: #0f766e;
  --danger: #b91c1c;
  --warn: #b45309;
  --radius: 10px;
}
```
- 数值展示统一加 `font-variant-numeric: tabular-nums;`，表格数值列一律 `text-align: right;`。
- 卡片采用 `1px solid var(--border)` + 极轻微阴影，保持信息呼吸感与高扫描效率。

## 2. 内联 SVG 图表规范
- 为每个 SVG 显式设置 `viewBox="0 0 <w> <h>"` 与 `width: 100%; height: auto;`，保证任意屏幕宽度清晰缩放。
- 柱状图/条形图直接在柱顶或右侧标注数值，减少读者视线来回对照坐标轴的负担。
- 折线图/多系列图明确标注图例与关键拐点数值；分类超过 8 项时改用横向条形图避免 X 轴标签斜排拥挤。
- 饼图/环形图不超过 6 个分片，其余合并为“其他”。

## 3. 交互与打印细节
- 可筛选/排序的表格：表头点击排序时更新指示箭头，筛选为空时显示友好空状态提示。
- `@media print`：隐藏筛选控件、设为纯白背景、给 `.card` 和 `tr` 加 `break-inside: avoid;`。

## 4. 交付前检查清单
- 无任何 `http://`、`https://`、`//` 形式的 `<script src>`、`<link href>`、`<img src>`、CSS `url()` 或 `@import`。
- 所有数字与“文件分析”核算结果 100% 一致，无 `NaN`、`undefined`、`TODO` 或占位文本。
- 已调用 `verify_artifact` 并通过全部校验。
