package work.dsh.mobile.markdown

/*
 * AI 回答的 Markdown 解析（纯 Kotlin，不依赖 Android，单元测试覆盖）。界面渲染见 ui/chat/MarkdownText.kt。
 *
 * 只支持回答里常见的语法：标题、段落、无序/有序列表（一层缩进）、引用、代码块、表格、分隔线，
 * 行内的粗体、斜体、删除线、行内代码与链接。不支持的语法按原文显示，不会丢内容。
 * 流式输出时文本可能停在半个语法中间（例如未闭合的 ``` 或 **），解析结果同样按原文显示，不会报错。
 */

sealed interface MdBlock {
    data class Heading(val level: Int, val text: List<MdSpan>) : MdBlock
    data class Paragraph(val text: List<MdSpan>) : MdBlock
    data class ListItem(val ordered: Boolean, val marker: String, val depth: Int, val text: List<MdSpan>) : MdBlock
    data class Quote(val text: List<MdSpan>) : MdBlock
    data class Code(val language: String, val code: String) : MdBlock
    data class Table(val header: List<List<MdSpan>>, val rows: List<List<List<MdSpan>>>) : MdBlock
    data object Rule : MdBlock
}

/** 一段行内文本及其样式。[url] 只会是 http/https 链接。 */
data class MdSpan(
    val text: String,
    val bold: Boolean = false,
    val italic: Boolean = false,
    val strike: Boolean = false,
    val code: Boolean = false,
    val url: String? = null,
)

object Markdown {
    private val heading = Regex("^(#{1,6})\\s+(.*?)\\s*#*\\s*$")
    private val bullet = Regex("^(\\s*)([-*+])\\s+(.*)$")
    private val ordered = Regex("^(\\s*)(\\d{1,9})[.)]\\s+(.*)$")
    private val fence = Regex("^\\s*(```|~~~)\\s*([\\w+#.-]*).*$")
    private val rule = Regex("^\\s*([-*_])(\\s*\\1){2,}\\s*$")
    private val tableDivider = Regex("^\\s*\\|?\\s*:?-{2,}:?\\s*(\\|\\s*:?-{2,}:?\\s*)*\\|?\\s*$")

    fun parse(source: String): List<MdBlock> {
        val lines = source.replace("\r\n", "\n").split('\n')
        val blocks = mutableListOf<MdBlock>()
        val paragraph = mutableListOf<String>()
        fun flushParagraph() {
            if (paragraph.isNotEmpty()) {
                blocks += MdBlock.Paragraph(inline(paragraph.joinToString("\n")))
                paragraph.clear()
            }
        }

        var index = 0
        while (index < lines.size) {
            val line = lines[index]
            val fenceMatch = fence.matchEntire(line)
            when {
                fenceMatch != null -> {
                    flushParagraph()
                    val marker = fenceMatch.groupValues[1]
                    val code = mutableListOf<String>()
                    index++
                    while (index < lines.size && !lines[index].trimStart().startsWith(marker)) {
                        code += lines[index]
                        index++
                    }
                    blocks += MdBlock.Code(fenceMatch.groupValues[2], code.joinToString("\n"))
                }
                line.isBlank() -> flushParagraph()
                heading.matchEntire(line) != null -> {
                    flushParagraph()
                    val match = heading.matchEntire(line)!!
                    blocks += MdBlock.Heading(match.groupValues[1].length, inline(match.groupValues[2]))
                }
                rule.matches(line) -> {
                    flushParagraph()
                    blocks += MdBlock.Rule
                }
                isTableStart(lines, index) -> {
                    flushParagraph()
                    val header = cells(line)
                    index += 2
                    val rows = mutableListOf<List<List<MdSpan>>>()
                    while (index < lines.size && lines[index].contains('|') && lines[index].isNotBlank()) {
                        rows += cells(lines[index]).map { inline(it) }
                        index++
                    }
                    blocks += MdBlock.Table(header.map { inline(it) }, rows)
                    continue
                }
                line.trimStart().startsWith(">") -> {
                    flushParagraph()
                    val quote = mutableListOf<String>()
                    while (index < lines.size && lines[index].trimStart().startsWith(">")) {
                        quote += lines[index].trimStart().removePrefix(">").removePrefix(" ")
                        index++
                    }
                    blocks += MdBlock.Quote(inline(quote.joinToString("\n")))
                    continue
                }
                bullet.matchEntire(line) != null -> {
                    flushParagraph()
                    val match = bullet.matchEntire(line)!!
                    blocks += MdBlock.ListItem(false, "•", depth(match.groupValues[1]), inline(match.groupValues[3]))
                }
                ordered.matchEntire(line) != null -> {
                    flushParagraph()
                    val match = ordered.matchEntire(line)!!
                    blocks += MdBlock.ListItem(true, "${match.groupValues[2]}.", depth(match.groupValues[1]), inline(match.groupValues[3]))
                }
                else -> {
                    // 列表项的续行（缩进）并入上一项。
                    val last = blocks.lastOrNull()
                    if (paragraph.isEmpty() && last is MdBlock.ListItem && line.startsWith("  ")) {
                        blocks[blocks.lastIndex] = last.copy(text = merge(last.text + MdSpan("\n") + inline(line.trim())))
                    } else {
                        paragraph += line
                    }
                }
            }
            index++
        }
        flushParagraph()
        return blocks
    }

    private fun depth(indent: String): Int = (indent.replace("\t", "    ").length / 2).coerceAtMost(3)

    private fun isTableStart(lines: List<String>, index: Int): Boolean =
        index + 1 < lines.size && lines[index].contains('|') && tableDivider.matches(lines[index + 1])

    private fun cells(line: String): List<String> {
        var text = line.trim()
        if (text.startsWith("|")) text = text.substring(1)
        if (text.endsWith("|") && !text.endsWith("\\|")) text = text.dropLast(1)
        return text.split(Regex("(?<!\\\\)\\|")).map { it.trim().replace("\\|", "|") }
    }

    /** 行内语法 → 文本片段。未闭合的标记按原文保留。 */
    fun inline(text: String): List<MdSpan> {
        val spans = mutableListOf<MdSpan>()
        parseInline(text, Style(), spans)
        return merge(spans)
    }

    private data class Style(val bold: Boolean = false, val italic: Boolean = false, val strike: Boolean = false)

    private fun parseInline(text: String, style: Style, out: MutableList<MdSpan>) {
        val plain = StringBuilder()
        fun emitPlain() {
            if (plain.isNotEmpty()) {
                out += MdSpan(plain.toString(), style.bold, style.italic, style.strike)
                plain.clear()
            }
        }

        var i = 0
        while (i < text.length) {
            val c = text[i]
            // 反斜杠转义标点
            if (c == '\\' && i + 1 < text.length && text[i + 1] in ESCAPABLE) {
                plain.append(text[i + 1])
                i += 2
                continue
            }
            if (c == '`') {
                val end = text.indexOf('`', i + 1)
                if (end > i + 1) {
                    emitPlain()
                    out += MdSpan(text.substring(i + 1, end), style.bold, style.italic, style.strike, code = true)
                    i = end + 1
                    continue
                }
            }
            if (c == '[') {
                val link = parseLink(text, i)
                if (link != null) {
                    emitPlain()
                    val (label, url, end) = link
                    val linked = mutableListOf<MdSpan>()
                    parseInline(label, style, linked)
                    out += linked.map { it.copy(url = url) }
                    i = end
                    continue
                }
            }
            val delimiter = when {
                text.startsWith("**", i) -> "**"
                text.startsWith("__", i) && boundaryBefore(text, i) -> "__"
                text.startsWith("~~", i) -> "~~"
                c == '*' -> "*"
                c == '_' && boundaryBefore(text, i) -> "_"
                else -> null
            }
            if (delimiter != null) {
                val end = findClosing(text, i + delimiter.length, delimiter)
                if (end > i + delimiter.length) {
                    emitPlain()
                    val inner = text.substring(i + delimiter.length, end)
                    val next = when (delimiter) {
                        "**", "__" -> style.copy(bold = true)
                        "~~" -> style.copy(strike = true)
                        else -> style.copy(italic = true)
                    }
                    parseInline(inner, next, out)
                    i = end + delimiter.length
                    continue
                }
            }
            plain.append(c)
            i++
        }
        emitPlain()
    }

    /** `_` 只在词首起作用，避免把 snake_case 当成斜体。 */
    private fun boundaryBefore(text: String, index: Int) = index == 0 || !text[index - 1].isLetterOrDigit()

    private fun findClosing(text: String, from: Int, delimiter: String): Int {
        var i = from
        while (i <= text.length - delimiter.length) {
            if (text[i] == '\\') {
                i += 2
                continue
            }
            if (text[i] == '`') {
                val end = text.indexOf('`', i + 1)
                if (end > 0) {
                    i = end + 1
                    continue
                }
            }
            if (text.startsWith(delimiter, i) && !text[i - 1].isWhitespace()) {
                // 单个 * 不能是 ** 的一半
                if (delimiter.length == 1 && (text.getOrNull(i + 1) == delimiter[0] || text.getOrNull(i - 1) == delimiter[0])) {
                    i += 2
                    continue
                }
                // `***` 结尾：粗体的结束标记取后两个，前一个留给里面的斜体。
                if (delimiter.length == 2 && text.getOrNull(i + 2) == delimiter[0]) {
                    return i + 1
                }
                if (delimiter == "_" || delimiter == "__") {
                    val after = text.getOrNull(i + delimiter.length)
                    if (after != null && after.isLetterOrDigit()) {
                        i++
                        continue
                    }
                }
                return i
            }
            i++
        }
        return -1
    }

    /** `[文字](https://…)`；不是 http/https 的地址按原文显示。 */
    private fun parseLink(text: String, start: Int): Triple<String, String, Int>? {
        val close = text.indexOf("](", start)
        if (close < 0 || text.substring(start + 1, close).contains('\n')) return null
        val end = text.indexOf(')', close + 2)
        if (end < 0) return null
        val url = text.substring(close + 2, end).trim().substringBefore(' ')
        if (!url.startsWith("https://") && !url.startsWith("http://")) return null
        return Triple(text.substring(start + 1, close), url, end + 1)
    }

    private fun merge(spans: List<MdSpan>): List<MdSpan> {
        val result = mutableListOf<MdSpan>()
        for (span in spans) {
            if (span.text.isEmpty()) continue
            val last = result.lastOrNull()
            if (last != null && last.copy(text = "") == span.copy(text = "")) result[result.lastIndex] = last.copy(text = last.text + span.text)
            else result += span
        }
        return result
    }

    private const val ESCAPABLE = "\\`*_{}[]()#+-.!|~>"
}
