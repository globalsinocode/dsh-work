package work.dsh.mobile.diag

import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * App 内的脱敏诊断日志（移动端方案 v0.1“一键导出脱敏诊断日志”）。
 *
 * 只记录排查问题需要的事件：接口失败（方法、路径、状态码、错误码）、实时进度连接的断开与重连、登录状态变化、
 * 未捕获的崩溃。不记录消息内容、文件名、账号、密码、Cookie 或查询参数。路径中的 ID 保留（定位执行记录需要）。
 *
 * 日志写在应用私有目录，超过 [maxBytes] 时只保留后一半。员工在“我”页面导出后自己决定发给谁。
 */
class DiagnosticLog(private val file: File, private val maxBytes: Long = 256 * 1024) {
    private val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", Locale.ROOT).apply { timeZone = TimeZone.getDefault() }

    @Synchronized
    fun log(tag: String, message: String) {
        runCatching {
            file.parentFile?.mkdirs()
            file.appendText("${format.format(Date())} [$tag] ${sanitize(message)}\n")
            if (file.length() > maxBytes) trim()
        }
    }

    @Synchronized
    fun read(): String = runCatching { if (file.exists()) file.readText() else "" }.getOrDefault("")

    @Synchronized
    fun clear() {
        runCatching { file.delete() }
    }

    private fun trim() {
        val text = file.readText()
        val keepFrom = text.length / 2
        val lineStart = text.indexOf('\n', keepFrom).let { if (it < 0) keepFrom else it + 1 }
        file.writeText(text.substring(lineStart))
    }

    companion object {
        /** 兜底脱敏：去掉换行、查询参数、Cookie 与看起来像令牌或邮箱的内容。 */
        fun sanitize(message: String): String = message
            .replace(Regex("[\\r\\n]+"), " ")
            .replace(Regex("\\?[^\\s]*"), "?…")
            .replace(Regex("(?i)(cookie|set-cookie|authorization|password|token)\\s*[:=]\\s*\\S+"), "$1=…")
            .replace(Regex("[\\w.+-]+@[\\w-]+\\.[\\w.-]+"), "…@…")
            .take(500)
    }
}
