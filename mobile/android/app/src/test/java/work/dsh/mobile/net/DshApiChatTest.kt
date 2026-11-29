package work.dsh.mobile.net

import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

class DshApiChatTest {
    private lateinit var server: MockWebServer
    private lateinit var api: DshApi
    private val auth = object : AuthListener {
        var expired = 0
        var mustChange = 0
        override fun onAuthExpired() { expired++ }
        override fun onPasswordChangeRequired() { mustChange++ }
    }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        api = DshApi(server.url("/"), SharedCookieJar(FakeCookieStore()), authListener = auth)
    }

    @After
    fun tearDown() = server.shutdown()

    @Test
    fun `reads the conversation list and ignores unknown or null fields`() = runTest {
        server.enqueue(
            MockResponse().setBody(
                """{"data":{"items":[{"type":"agent","id":"a1","name":"库存助手","description":null,"avatarNames":["库"],"lastMessage":{"role":"assistant","authorName":"库存助手","text":"好的","sentAt":"2026-11-29T05:00:00Z"},"lastActiveAt":"2026-11-29T05:00:00Z","available":true,"unreadCount":2,"muted":false,"extra":1}],"nextCursor":"c2"}}""",
            ),
        )
        val page = api.conversationTargets("库存 盘点", null)
        assertEquals("c2", page.nextCursor)
        val target = page.items.single()
        assertEquals("", target.description)
        assertEquals(2, target.unreadCount)
        assertTrue(target.isAgent)
        val request = server.takeRequest()
        assertEquals("/api/workbench/v1/me/conversation-targets?query=%E5%BA%93%E5%AD%98%20%E7%9B%98%E7%82%B9", request.path)
        assertNull(request.getHeader("Origin"))
    }

    @Test
    fun `starts a run with the idempotency key and the registered Origin`() = runTest {
        server.enqueue(MockResponse().setResponseCode(202).setBody("""{"data":{"id":"r1","attemptId":null,"status":"queued","sessionId":"s 1","messages":[],"result":{"artifacts":[],"error":null,"pendingItems":[]}}}"""))
        val run = api.startRun("s 1", "查库存", "key-1", listOf("f1", "f2"))
        assertEquals("queued", run.status)
        val request = server.takeRequest()
        assertEquals("/api/workbench/v1/sessions/s%201/runs", request.path)
        assertEquals(DshApi.originOf(server.url("/")), request.getHeader("Origin"))
        assertEquals("""{"prompt":"查库存","idempotencyKey":"key-1","fileIds":["f1","f2"]}""", request.body.readUtf8())
    }

    @Test
    fun `uploads the raw file with an encoded file name`() = runTest {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"data":{"id":"file-1","name":"盘点 表(1).xlsx"}}"""))
        val bytes = "PK-data".toByteArray()
        val file = UploadSource("盘点 表(1).xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes.size.toLong()) { bytes.inputStream() }
        assertEquals("file-1", api.uploadSessionFile("s1", file).id)
        val request = server.takeRequest()
        assertEquals("%E7%9B%98%E7%82%B9%20%E8%A1%A8(1).xlsx", request.getHeader("X-File-Name"))
        assertEquals("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", request.getHeader("Content-Type"))
        assertEquals("PK-data", request.body.readUtf8())
    }

    @Test
    fun `reports expired sessions and password changes to the auth listener`() = runTest {
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":{"code":"unauthenticated","message":"请先登录"}}"""))
        try {
            api.agents()
            fail("expected ApiException")
        } catch (error: ApiException) {
            assertEquals(401, error.status)
        }
        assertEquals(1, auth.expired)

        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":{"code":"password_change_required","message":"请先修改初始密码"}}"""))
        runCatching { api.run("r1") }
        assertEquals(1, auth.mustChange)
    }

    @Test
    fun `downloads an artifact as a stream`() = runTest {
        server.enqueue(MockResponse().setHeader("Content-Type", "application/pdf").setBody("%PDF-1.7"))
        val text = api.downloadArtifact(Artifact("art 1", "报告.pdf", version = 3)) { input, type -> "$type:${input.readBytes().decodeToString()}" }
        assertEquals("application/pdf:%PDF-1.7", text)
        assertEquals("/api/workbench/v1/artifacts/art%201/versions/3/download", server.takeRequest().path)
    }

    @Test
    fun `streams run events and resumes from the last event`() = runTest {
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "text/event-stream")
                .setBody(
                    "id: e1\nevent: run.started\ndata: {\"event_id\":\"e1\",\"run_id\":\"r1\",\"attempt_id\":\"a1\",\"sequence\":1,\"event_type\":\"run.started\",\"occurred_at\":\"t\",\"display_message\":null,\"safe_metadata\":{},\"trace_id\":\"x\"}\n\n" +
                        ": heartbeat 1\n\n" +
                        "id: e2\nevent: assistant.delta\ndata: {\"event_id\":\"e2\",\"run_id\":\"r1\",\"attempt_id\":\"a1\",\"sequence\":2,\"event_type\":\"assistant.delta\",\"occurred_at\":\"t\",\"display_message\":\"你好\",\"safe_metadata\":{\"late\":false}}\n\n",
                ),
        )
        val events = RunEventStream(api).connect("r1", "e0").toList()
        assertEquals(listOf("run.started", "assistant.delta"), events.map { it.type })
        assertEquals("你好", events[1].displayMessage)
        val request = server.takeRequest()
        assertEquals("/api/workbench/v1/runs/r1/events", request.path)
        assertEquals("e0", request.getHeader("Last-Event-ID"))
    }

    @Test
    fun `encodes like encodeURIComponent`() {
        assertEquals("a%2Fb%3Fc%3D%26%23%20!~*'()-_.", DshApi.encodeUriComponent("a/b?c=&# !~*'()-_."))
        assertEquals("%E4%BD%A0%F0%9F%98%80", DshApi.encodeUriComponent("你😀"))
    }
}
