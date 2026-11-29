package work.dsh.mobile.chat

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import work.dsh.mobile.net.ApiException
import work.dsh.mobile.net.ChatMessage
import work.dsh.mobile.net.ConversationSegment
import work.dsh.mobile.net.RunDetail
import work.dsh.mobile.net.RunError
import work.dsh.mobile.net.RunRef
import work.dsh.mobile.net.RunResult
import work.dsh.mobile.net.UploadSource
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class ChatControllerTest {
    private val backend = FakeChatBackend()
    private val events = FakeRunEvents()
    private var keys = 0
    private var changes = 0

    private fun controller(scope: CoroutineScope) = ChatController(
        agentId = "agent-1",
        backend = backend,
        events = events,
        scope = scope,
        onConversationChanged = { changes++ },
        newKey = { "key-${++keys}" },
    )

    private fun segment(sessionId: String, runId: String, status: String, at: String = "2026-11-28T10:00:00Z") =
        ConversationSegment(sessionId, "话题 $sessionId", at, at, 1, RunRef(runId, status))

    @Test
    fun `loads segments with their latest run and streams the running answer`() = runControllerTest { scope ->
        backend.segments += segment("s2", "r2", "running", "2026-11-28T11:00:00Z")
        backend.segments += segment("s1", "r1", "succeeded")
        backend.runs["r1"] = RunDetail("r1", "a0", "succeeded", "s1", messages = listOf(ChatMessage("m1", "user", "你好", runId = "r1"), ChatMessage("m2", "assistant", "您好", runId = "r1")))
        backend.runs["r2"] = RunDetail("r2", "attempt-1", "running", "s2", messages = listOf(ChatMessage("m3", "user", "查库存", runId = "r2")))

        val chat = controller(scope)
        chat.load()
        advanceUntilIdle()

        val loaded = chat.state.value
        assertFalse(loaded.loading)
        assertEquals(listOf("s2", "s1"), loaded.segments.map { it.info.sessionId })
        assertTrue(loaded.running)
        assertEquals(listOf("r2" to null), events.connections)

        events.emit("r2", event("e1", "r2", "run.started"))
        events.emit("r2", event("e2", "r2", "tool.started", tool = "查询库存"))
        runCurrent()
        assertEquals("正在调用工具：查询库存", chat.state.value.live["r2"]?.activity)

        events.emit("r2", event("e3", "r2", "assistant.delta", "一号仓"))
        events.emit("r2", event("e4", "r2", "assistant.delta", "有 12 件"))
        runCurrent()
        // 回答增量节流刷新：40 毫秒内合并为一次。
        assertEquals("", chat.state.value.live["r2"]?.text)
        advanceTimeBy(41)
        assertEquals("一号仓有 12 件", chat.state.value.live["r2"]?.text)
        val streaming = buildChatItems(chat.state.value).filterIsInstance<ChatItem.Streaming>().single()
        assertEquals("一号仓有 12 件", streaming.text)

        backend.runs["r2"] = backend.runs.getValue("r2").copy(
            status = "succeeded",
            messages = backend.runs.getValue("r2").messages + ChatMessage("m4", "assistant", "一号仓有 12 件", runId = "r2"),
        )
        events.emit("r2", event("e5", "r2", "run.completed"))
        advanceUntilIdle()

        val done = chat.state.value
        assertNull(done.live["r2"])
        assertEquals("succeeded", done.latestRun?.status)
        assertFalse(done.running)
        assertTrue(buildChatItems(done).none { it is ChatItem.Streaming })
        assertTrue(changes > 0)
    }

    @Test
    fun `resumes the event stream from the last event after a disconnect`() = runControllerTest { scope ->
        backend.segments += segment("s1", "r1", "running")
        backend.runs["r1"] = RunDetail("r1", "attempt-1", "running", "s1")
        val chat = controller(scope)
        chat.load()
        advanceUntilIdle()

        events.emit("r1", event("e7", "r1", "assistant.delta", "部分"))
        events.disconnect("r1")
        advanceUntilIdle()

        assertEquals(listOf("r1" to null, "r1" to "e7"), events.connections)
        assertEquals("部分", chat.state.value.live["r1"]?.text)
    }

    @Test
    fun `starts a new conversation and resends with the same idempotency key after a network failure`() = runControllerTest { scope ->
        val chat = controller(scope)
        chat.load()
        advanceUntilIdle()
        backend.fail("startRun", IOException("timeout"))

        val file = UploadSource("照片.jpg", "image/jpeg", 3) { "abc".byteInputStream() }
        assertTrue(chat.send("  帮我盘点  ", listOf(file)))
        advanceUntilIdle()

        val failed = chat.state.value.pending.single()
        assertEquals("帮我盘点", failed.text)
        assertEquals(listOf("照片.jpg"), failed.fileNames)
        assertTrue(failed.error!!.contains("网络连接失败"))

        chat.resend(failed.id)
        advanceUntilIdle()

        val sent = backend.calls.filter { !it.startsWith("agentConversation") && !it.startsWith("run ") }
        assertEquals(
            listOf(
                "createSession 帮我盘点 agent-1",
                "upload session-new 照片.jpg",
                "startRun session-new 帮我盘点 key-2 file-1",
                "startRun session-new 帮我盘点 key-2 file-1",
            ),
            sent,
        )
        assertTrue(chat.state.value.pending.isEmpty())
        assertEquals("run-new", chat.state.value.latestRun?.id)
        assertEquals("run-new" to null, events.connections.last())
    }

    @Test
    fun `continues the latest conversation when the server allows it`() = runControllerTest { scope ->
        backend.segments += segment("s1", "r1", "succeeded")
        backend.runs["r1"] = RunDetail("r1", "a0", "succeeded", "s1")
        backend.continueSessionId = "s1"
        val chat = controller(scope)
        chat.load()
        advanceUntilIdle()

        chat.send("再查一次", emptyList())
        advanceUntilIdle()

        assertTrue(backend.calls.none { it.startsWith("createSession") })
        assertTrue(backend.calls.contains("startRun s1 再查一次 key-2 "))
    }

    @Test
    fun `cleans up after the server rejects the first message of a new conversation`() = runControllerTest { scope ->
        val chat = controller(scope)
        chat.load()
        advanceUntilIdle()
        backend.fail("startRun", ApiException(422, "DATA_POLICY_BLOCKED", "消息含有受保护的数据，未发送"))

        chat.send("身份证号是 110…", listOf(UploadSource("a.txt", "text/plain", 1) { "a".byteInputStream() }))
        advanceUntilIdle()

        assertTrue(backend.calls.contains("deleteFile session-new file-1"))
        assertTrue(backend.calls.contains("deleteSession session-new"))
        assertEquals("消息含有受保护的数据，未发送", chat.state.value.pending.single().error)

        val id = chat.state.value.pending.single().id
        assertEquals("身份证号是 110…", chat.pendingText(id))
        chat.discard(id)
        assertTrue(chat.state.value.pending.isEmpty())
    }

    @Test
    fun `does not send when the agent is unavailable`() = runControllerTest { scope ->
        backend.agent = backend.agent.copy(available = false)
        val chat = controller(scope)
        chat.load()
        advanceUntilIdle()
        assertFalse(chat.send("你好", emptyList()))
        assertTrue(backend.calls.none { it.startsWith("startRun") })
    }

    @Test
    fun `retries a failed run and ignores events of the old attempt`() = runControllerTest { scope ->
        backend.segments += segment("s1", "r1", "failed")
        backend.runs["r1"] = RunDetail("r1", "attempt-1", "failed", "s1", result = RunResult(error = RunError(message = "模型超时", retryable = true)))
        val chat = controller(scope)
        chat.load()
        advanceUntilIdle()

        val outcome = buildChatItems(chat.state.value).filterIsInstance<ChatItem.Outcome>().single()
        assertEquals("模型超时", outcome.text)
        assertTrue(outcome.canRetry)

        chat.retry()
        advanceUntilIdle()
        assertTrue(backend.calls.contains("retry r1"))
        assertTrue(chat.state.value.running)

        // 从头重放：旧 Attempt 的终态事件不结束新的执行。
        events.emit("r1", event("old", "r1", "run.failed", attempt = "attempt-1"))
        events.emit("r1", event("started", "r1", "run.started", attempt = "attempt-2"))
        events.emit("r1", event("new", "r1", "assistant.delta", "重试后的回答", attempt = "attempt-2"))
        advanceTimeBy(41)
        assertEquals("重试后的回答", chat.state.value.live["r1"]?.text)
        assertEquals("running", chat.state.value.live["r1"]?.status)
    }

    @Test
    fun `does not offer retry when the failure is not retryable`() = runControllerTest { scope ->
        backend.segments += segment("s1", "r1", "failed")
        backend.runs["r1"] = RunDetail("r1", "attempt-1", "failed", "s1", result = RunResult(error = RunError(message = "无权限", retryable = false)))
        val chat = controller(scope)
        chat.load()
        advanceUntilIdle()
        assertFalse(chat.state.value.canRetry)
    }

    @Test
    fun `reduce maps run events like the web page`() {
        var live = LiveRun("r", "a", "queued")
        live = ChatController.reduce(live, event("1", "r", "run.started"))
        assertEquals("running", live.status)
        live = ChatController.reduce(live, event("2", "r", "approval.required"))
        assertEquals("awaiting_approval", live.status)
        assertEquals("等待权限确认", live.activity)
        live = ChatController.reduce(live, event("3", "r", "assistant.delta", "半"))
        live = ChatController.reduce(live, event("4", "r", "assistant.completed", "完整回答"))
        assertEquals("完整回答", live.text)
        live = ChatController.reduce(live, event("5", "r", "run.cancelled"))
        assertEquals("cancelled", live.status)
    }

    @Test
    fun `backs off between reconnects`() {
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 15_000L, 15_000L), (1..6).map { ChatController.backoffMs(it) })
    }
}
