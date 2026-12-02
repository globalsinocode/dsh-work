package work.dsh.mobile.markdown

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownTest {
    @Test
    fun `parses headings, lists, quotes, rules and paragraphs`() {
        val blocks = Markdown.parse(
            """
            # 盘点结果

            本月共 **3** 个仓库。
            第二行

            - 一号仓
              续行说明
            - 二号仓
            1. 先核对
            2) 再上报
            > 注意：数据截至昨天
            ---
            """.trimIndent(),
        )
        assertEquals(MdBlock.Heading(1, listOf(MdSpan("盘点结果"))), blocks[0])
        assertEquals(MdBlock.Paragraph(listOf(MdSpan("本月共 "), MdSpan("3", bold = true), MdSpan(" 个仓库。\n第二行"))), blocks[1])
        assertEquals(MdBlock.ListItem(false, "•", 0, listOf(MdSpan("一号仓\n续行说明"))), blocks[2])
        assertEquals(MdBlock.ListItem(false, "•", 0, listOf(MdSpan("二号仓"))), blocks[3])
        assertEquals(MdBlock.ListItem(true, "1.", 0, listOf(MdSpan("先核对"))), blocks[4])
        assertEquals(MdBlock.ListItem(true, "2.", 0, listOf(MdSpan("再上报"))), blocks[5])
        assertEquals(MdBlock.Quote(listOf(MdSpan("注意：数据截至昨天"))), blocks[6])
        assertEquals(MdBlock.Rule, blocks[7])
        assertEquals(8, blocks.size)
    }

    @Test
    fun `keeps code blocks verbatim, including unfinished ones while streaming`() {
        val blocks = Markdown.parse("看这里：\n```kotlin\nval a = **b**\n```\n后文")
        assertEquals(MdBlock.Code("kotlin", "val a = **b**"), blocks[1])
        assertEquals(MdBlock.Paragraph(listOf(MdSpan("后文"))), blocks[2])

        val streaming = Markdown.parse("```\nline 1\nline 2")
        assertEquals(listOf(MdBlock.Code("", "line 1\nline 2")), streaming)
    }

    @Test
    fun `parses tables`() {
        val blocks = Markdown.parse("| 仓库 | 数量 |\n| --- | ---: |\n| 一号 | **12** |\n| 二号 | 7 |")
        val table = blocks.single() as MdBlock.Table
        assertEquals(listOf(listOf(MdSpan("仓库")), listOf(MdSpan("数量"))), table.header)
        assertEquals(2, table.rows.size)
        assertEquals(listOf(MdSpan("12", bold = true)), table.rows[0][1])
    }

    @Test
    fun `parses inline styles, code and safe links`() {
        assertEquals(
            listOf(
                MdSpan("用 "),
                MdSpan("a*b", code = true),
                MdSpan(" 和 "),
                MdSpan("斜体", italic = true),
                MdSpan("、"),
                MdSpan("删除", strike = true),
                MdSpan("、"),
                MdSpan("文档", url = "https://example.com/a"),
            ),
            Markdown.inline("用 `a*b` 和 *斜体*、~~删除~~、[文档](https://example.com/a)"),
        )
        // 非 http(s) 链接按原文显示
        assertEquals(listOf(MdSpan("[点我](javascript:alert(1))")), Markdown.inline("[点我](javascript:alert(1))"))
    }

    @Test
    fun `leaves unmatched markers and snake_case alone`() {
        assertEquals(listOf(MdSpan("这是 **未闭合")), Markdown.inline("这是 **未闭合"))
        assertEquals(listOf(MdSpan("stock_level_max")), Markdown.inline("stock_level_max"))
        assertEquals(listOf(MdSpan("2 * 3 = 6")), Markdown.inline("2 * 3 = 6"))
        assertEquals(listOf(MdSpan("*字面*")), Markdown.inline("\\*字面\\*"))
    }

    @Test
    fun `nests bold and italic`() {
        val spans = Markdown.inline("**粗体里有 *斜体***")
        assertTrue(spans.contains(MdSpan("斜体", bold = true, italic = true)))
        assertTrue(spans.contains(MdSpan("粗体里有 ", bold = true)))
    }
}
