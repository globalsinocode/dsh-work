package work.dsh.mobile.update

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import work.dsh.mobile.chat.runControllerTest
import java.io.File
import java.io.IOException
import java.security.MessageDigest

private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

private fun release(versionCode: Int, minSupported: Int = 0, apk: ByteArray = "apk-$versionCode".toByteArray()) = AndroidRelease(
    available = true,
    versionCode = versionCode,
    versionName = "0.${versionCode / 1000}.${versionCode % 1000}",
    minSupportedVersionCode = minSupported,
    releaseNotes = "修复若干问题",
    size = apk.size.toLong(),
    sha256 = sha256(apk),
    downloadPath = "/auth/workbench/mobile-app/android/dsh-work-android-0.${versionCode / 1000}.${versionCode % 1000}.apk",
)

@OptIn(ExperimentalCoroutinesApi::class)
class UpdateControllerTest {
    @get:Rule
    val folder = TemporaryFolder()

    private class FakeSource : UpdateSource {
        var latest: AndroidRelease? = null
        var failing = false
        var failDownload = false
        var checks = 0
        var downloads = 0

        override suspend fun latest(): AndroidRelease? {
            checks++
            if (failing) throw IOException("offline")
            return latest
        }

        override suspend fun download(release: AndroidRelease, target: File, onProgress: (Long, Long) -> Unit) {
            downloads++
            if (failDownload) throw IOException("连接中断")
            onProgress(release.size / 2, release.size)
            target.parentFile?.mkdirs()
            target.writeBytes(ByteArray(release.size.toInt()))
            onProgress(release.size, release.size)
        }
    }

    private var now = 0L

    private fun controller(source: FakeSource, scope: kotlinx.coroutines.CoroutineScope, current: Int = 2000) =
        UpdateController(current, folder.root, scope, { source }, clock = { now }, autoInterval = 1000)

    @Test
    fun `auto check prompts for a newer version and stays quiet when up to date or offline`() = runControllerTest { scope ->
        val source = FakeSource()
        val updates = controller(source, scope)

        source.latest = release(2000)
        updates.checkIfDue()
        advanceUntilIdle()
        assertEquals(UpdateState.Idle, updates.state.value)

        // 不到间隔不再检查。
        updates.checkIfDue()
        advanceUntilIdle()
        assertEquals(1, source.checks)

        now += 1000
        source.failing = true
        updates.checkIfDue()
        advanceUntilIdle()
        assertEquals(UpdateState.Idle, updates.state.value)

        now += 1000
        source.failing = false
        source.latest = release(2001)
        updates.checkIfDue()
        advanceUntilIdle()
        assertEquals(UpdateState.Available(release(2001), required = false), updates.state.value)
    }

    @Test
    fun `dismissed optional version is not prompted again automatically, but a required one cannot be dismissed`() = runControllerTest { scope ->
        val source = FakeSource()
        val updates = controller(source, scope)
        source.latest = release(2001)
        updates.checkIfDue()
        advanceUntilIdle()
        updates.dismiss()
        assertEquals(UpdateState.Idle, updates.state.value)

        now += 1000
        updates.checkIfDue()
        advanceUntilIdle()
        assertEquals(UpdateState.Idle, updates.state.value)

        // 手动检查仍然显示。
        updates.checkNow()
        advanceUntilIdle()
        assertTrue(updates.state.value is UpdateState.Available)
        updates.dismiss()

        now += 1000
        source.latest = release(2002, minSupported = 2002)
        updates.checkIfDue()
        advanceUntilIdle()
        assertEquals(UpdateState.Available(release(2002, 2002), required = true), updates.state.value)
        updates.dismiss()
        assertEquals(UpdateState.Available(release(2002, 2002), required = true), updates.state.value)
    }

    @Test
    fun `manual check reports up to date and failures`() = runControllerTest { scope ->
        val source = FakeSource()
        val updates = controller(source, scope)
        updates.checkNow()
        assertEquals(UpdateState.Checking, updates.state.value)
        advanceUntilIdle()
        assertEquals(UpdateState.UpToDate, updates.state.value)

        source.failing = true
        updates.checkNow()
        advanceUntilIdle()
        val failed = updates.state.value as UpdateState.Failed
        assertNull(failed.release)
        assertTrue(failed.message.contains("offline"))
    }

    @Test
    fun `download moves to ready, retries after a failure and reuses the downloaded package`() = runControllerTest { scope ->
        val source = FakeSource()
        val updates = controller(source, scope)
        source.latest = release(2001)
        updates.checkNow()
        advanceUntilIdle()

        source.failDownload = true
        updates.download()
        advanceUntilIdle()
        val failed = updates.state.value as UpdateState.Failed
        assertEquals(release(2001), failed.release)

        source.failDownload = false
        updates.download()
        advanceUntilIdle()
        val ready = updates.state.value as UpdateState.Ready
        assertTrue(ready.apk.isFile)
        assertEquals(2, source.downloads)

        // 再次检查时直接复用已下载的包。
        updates.dismiss()
        updates.checkNow()
        advanceUntilIdle()
        assertTrue(updates.state.value is UpdateState.Ready)
        assertEquals(2, source.downloads)

        // 已经是最新版（装好之后）：清理缓存的安装包。
        source.latest = release(2000)
        updates.dismiss()
        updates.checkNow()
        advanceUntilIdle()
        assertFalse(ready.apk.exists())
    }
}

class HttpUpdateSourceTest {
    @get:Rule
    val folder = TemporaryFolder()

    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() = server.shutdown()

    private fun json(release: AndroidRelease) = """{"available":true,"versionCode":${release.versionCode},"versionName":"${release.versionName}",""" +
        """"minSupportedVersionCode":${release.minSupportedVersionCode},"releaseNotes":"${release.releaseNotes}","publishedAt":"2026-11-29T10:00:00Z",""" +
        """"size":${release.size},"sha256":"${release.sha256}","downloadPath":"${release.downloadPath}"}"""

    @Test
    fun `latest reads the public release endpoint and treats a missing endpoint as no update`() = runTest {
        val source = HttpUpdateSource(server.url("/"))
        server.enqueue(MockResponse().setBody(json(release(2001))))
        assertEquals(release(2001).copy(), source.latest())
        assertEquals(HttpUpdateSource.LATEST_PATH, server.takeRequest().path)

        server.enqueue(MockResponse().setBody("""{"available":false}"""))
        assertNull(source.latest())

        server.enqueue(MockResponse().setResponseCode(404))
        assertNull(source.latest())
    }

    @Test
    fun `download verifies the digest and keeps nothing when it does not match`() = runTest {
        val apk = "signed-apk".toByteArray()
        val good = release(2001, apk = apk)
        val source = HttpUpdateSource(server.url("/"))
        val target = File(folder.root, "updates/dsh-work-2001.apk")

        server.enqueue(MockResponse().setBody(Buffer().write(apk)))
        var progress = 0L
        source.download(good, target) { downloaded, _ -> progress = downloaded }
        assertEquals(apk.size.toLong(), progress)
        assertEquals("signed-apk", target.readText())
        assertEquals(good.downloadPath, server.takeRequest().path)

        target.delete()
        server.enqueue(MockResponse().setBody(Buffer().write("tampered!!".toByteArray())))
        try {
            source.download(good, target) { _, _ -> }
            fail("应当校验失败")
        } catch (error: IOException) {
            assertTrue(error.message!!.contains("校验"))
        }
        assertFalse(target.exists())
        assertEquals(listOf<String>(), target.parentFile!!.list()!!.toList())
    }

    @Test
    fun `download refuses a path on another host`() = runTest {
        val source = HttpUpdateSource(server.url("/"))
        try {
            source.download(release(2001).copy(downloadPath = "//evil.example.com/a.apk"), File(folder.root, "a.apk")) { _, _ -> }
            fail("应当拒绝")
        } catch (error: IOException) {
            assertTrue(error.message!!.contains("下载地址"))
        }
    }
}
