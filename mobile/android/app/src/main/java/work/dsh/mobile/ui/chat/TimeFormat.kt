package work.dsh.mobile.ui.chat

import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

/** 列表与段首的时间：今天只显示时分，昨天显示“昨天”，今年显示月日，更早显示年月日。无法解析时原样返回。 */
object TimeFormat {
    private val time = DateTimeFormatter.ofPattern("HH:mm", Locale.CHINA)
    private val monthDay = DateTimeFormatter.ofPattern("M月d日", Locale.CHINA)
    private val full = DateTimeFormatter.ofPattern("yyyy年M月d日", Locale.CHINA)

    /** 对话列表右侧的简短时间。 */
    fun short(iso: String, now: ZonedDateTime = ZonedDateTime.now()): String {
        val at = parse(iso, now.zone) ?: return iso
        val days = java.time.temporal.ChronoUnit.DAYS.between(at.toLocalDate(), now.toLocalDate())
        return when {
            days == 0L -> at.format(time)
            days == 1L -> "昨天"
            at.year == now.year -> at.format(monthDay)
            else -> at.format(full)
        }
    }

    /** 段首“话题 · 时间”里的时间：带时分。 */
    fun withTime(iso: String, now: ZonedDateTime = ZonedDateTime.now()): String {
        val at = parse(iso, now.zone) ?: return iso
        val days = java.time.temporal.ChronoUnit.DAYS.between(at.toLocalDate(), now.toLocalDate())
        val date = when {
            days == 0L -> "今天"
            days == 1L -> "昨天"
            at.year == now.year -> at.format(monthDay)
            else -> at.format(full)
        }
        return "$date ${at.format(time)}"
    }

    private fun parse(iso: String, zone: ZoneId): ZonedDateTime? =
        runCatching { Instant.parse(iso).atZone(zone) }.getOrNull()
            ?: runCatching { ZonedDateTime.parse(iso).withZoneSameInstant(zone) }.getOrNull()
}
