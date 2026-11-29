package work.dsh.mobile.diag

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DiagnosticLogTest {
    @get:Rule
    val folder = TemporaryFolder()

    @Test
    fun `removes query strings, credentials, e-mail addresses and line breaks`() {
        assertEquals("GET /api/workbench/v1/me/conversation-targets?… 500", DiagnosticLog.sanitize("GET /api/workbench/v1/me/conversation-targets?query=库存 500"))
        assertEquals("Cookie=… after", DiagnosticLog.sanitize("Cookie: dsh_session=abc after"))
        assertEquals("user …@… failed", DiagnosticLog.sanitize("user zhang@example.com failed"))
        assertEquals("a b", DiagnosticLog.sanitize("a\nb"))
    }

    @Test
    fun `keeps the newest half when the file grows too large`() {
        val log = DiagnosticLog(folder.newFile("diag.log"), maxBytes = 2_000)
        repeat(100) { log.log("api", "line $it") }
        val text = log.read()
        assertTrue(text.length <= 2_000)
        assertTrue(text.contains("line 99"))
        assertFalse(text.contains("line 0\n"))
        log.clear()
        assertEquals("", log.read())
    }
}
