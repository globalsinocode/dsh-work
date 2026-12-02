package work.dsh.mobile.ui.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import work.dsh.mobile.markdown.Markdown
import work.dsh.mobile.markdown.MdBlock
import work.dsh.mobile.markdown.MdSpan

/** 渲染 AI 回答的 Markdown（解析见 markdown/Markdown.kt）。链接点按后用系统浏览器打开。 */
@Composable
fun MarkdownText(source: String, modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.onSurface) {
    val blocks = remember(source) { Markdown.parse(source) }
    val linkColor = MaterialTheme.colorScheme.primary
    val codeBackground = MaterialTheme.colorScheme.surfaceVariant
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (block in blocks) {
            when (block) {
                is MdBlock.Heading -> Text(
                    annotated(block.text, linkColor, codeBackground),
                    color = color,
                    style = when (block.level) {
                        1 -> MaterialTheme.typography.titleLarge
                        2 -> MaterialTheme.typography.titleMedium
                        else -> MaterialTheme.typography.titleSmall
                    },
                )
                is MdBlock.Paragraph -> Text(annotated(block.text, linkColor, codeBackground), color = color, style = MaterialTheme.typography.bodyLarge)
                is MdBlock.ListItem -> Row(Modifier.padding(start = (block.depth * 16).dp)) {
                    Text(block.marker, color = color, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.width(if (block.ordered) 28.dp else 16.dp))
                    Text(annotated(block.text, linkColor, codeBackground), color = color, style = MaterialTheme.typography.bodyLarge)
                }
                is MdBlock.Quote -> Row(Modifier.height(IntrinsicSize.Min)) {
                    Box(Modifier.width(3.dp).fillMaxHeight().background(MaterialTheme.colorScheme.outlineVariant))
                    Text(
                        annotated(block.text, linkColor, codeBackground),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodyLarge,
                        modifier = Modifier.padding(start = 10.dp),
                    )
                }
                is MdBlock.Code -> Box(
                    Modifier
                        .fillMaxWidth()
                        .background(codeBackground, RoundedCornerShape(8.dp))
                        .horizontalScroll(rememberScrollState())
                        .padding(10.dp),
                ) {
                    Text(block.code, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium, color = color)
                }
                is MdBlock.Table -> MarkdownTable(block, color, linkColor, codeBackground)
                MdBlock.Rule -> HorizontalDivider(Modifier.padding(vertical = 4.dp))
            }
        }
    }
}

@Composable
private fun MarkdownTable(table: MdBlock.Table, color: Color, linkColor: Color, codeBackground: Color) {
    val columns = maxOf(table.header.size, table.rows.maxOfOrNull { it.size } ?: 0)
    Column(
        Modifier
            .horizontalScroll(rememberScrollState())
            .background(codeBackground.copy(alpha = 0.4f), RoundedCornerShape(8.dp))
            .padding(8.dp),
    ) {
        val allRows = listOf(table.header) + table.rows
        allRows.forEachIndexed { index, row ->
            Row {
                for (column in 0 until columns) {
                    val cell = row.getOrNull(column) ?: emptyList()
                    Text(
                        annotated(cell, linkColor, codeBackground),
                        color = color,
                        fontWeight = if (index == 0) FontWeight.SemiBold else null,
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.widthIn(min = 64.dp, max = 220.dp).padding(horizontal = 6.dp, vertical = 4.dp),
                    )
                }
            }
            if (index == 0) HorizontalDivider()
        }
    }
}

private fun annotated(spans: List<MdSpan>, linkColor: Color, codeBackground: Color): AnnotatedString = buildAnnotatedString {
    for (span in spans) {
        val style = SpanStyle(
            fontWeight = if (span.bold) FontWeight.SemiBold else null,
            fontStyle = if (span.italic) FontStyle.Italic else null,
            textDecoration = if (span.strike) TextDecoration.LineThrough else null,
            fontFamily = if (span.code) FontFamily.Monospace else null,
            background = if (span.code) codeBackground else Color.Unspecified,
        )
        val url = span.url
        if (url != null) {
            withLink(LinkAnnotation.Url(url, TextLinkStyles(SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline)))) {
                withStyle(style) { append(span.text) }
            }
        } else {
            withStyle(style) { append(span.text) }
        }
    }
}
