package work.dsh.mobile.ui.chat

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.ZoneId
import java.time.ZonedDateTime

class TimeFormatTest {
    private val now = ZonedDateTime.of(2026, 11, 29, 14, 0, 0, 0, ZoneId.of("Asia/Shanghai"))

    @Test
    fun `formats list times relative to today in the local time zone`() {
        assertEquals("13:05", TimeFormat.short("2026-11-29T05:05:00Z", now))
        assertEquals("昨天", TimeFormat.short("2026-11-28T05:05:00Z", now))
        // 前一天 UTC 晚上是本地今天凌晨
        assertEquals("00:30", TimeFormat.short("2026-11-28T16:30:00.000Z", now))
        assertEquals("10月3日", TimeFormat.short("2026-10-03T05:05:00Z", now))
        assertEquals("2025年12月31日", TimeFormat.short("2025-12-31T05:05:00Z", now))
        assertEquals("刚刚", TimeFormat.short("刚刚", now))
    }

    @Test
    fun `formats segment times with the clock time`() {
        assertEquals("今天 13:05", TimeFormat.withTime("2026-11-29T05:05:00Z", now))
        assertEquals("10月3日 13:05", TimeFormat.withTime("2026-10-03T05:05:00+00:00", now))
    }
}
