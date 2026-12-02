package work.dsh.mobile.chat

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import work.dsh.mobile.net.AgentConversation
import work.dsh.mobile.net.AgentSummary
import work.dsh.mobile.net.ChatBackend
import work.dsh.mobile.net.ChatMessage
import work.dsh.mobile.net.ConversationSegment
import work.dsh.mobile.net.CreatedSession
import work.dsh.mobile.net.RunDetail
import work.dsh.mobile.net.RunEvent
import work.dsh.mobile.net.RunEvents
import work.dsh.mobile.net.RunRef
import work.dsh.mobile.net.UploadSource
import work.dsh.mobile.net.UploadedFile
import java.io.IOException

/** 单聊页的假接口：按测试设定返回数据，并记录调用。 */
class FakeChatBackend : ChatBackend {
    var agent = AgentSummary("agent-1", "库存助手", available = true)
    var segments = mutableListOf<ConversationSegment>()
    var continueSessionId: String? = null
    val runs = mutableMapOf<String, RunDetail>()
    val calls = mutableListOf<String>()

    /** 依次抛出的错误（为空时正常返回）。按调用名取。 */
    val failures = mutableMapOf<String, ArrayDeque<IOException>>()

    var nextSessionId = "session-new"
    var nextRunId = "run-new"
    private var fileCounter = 0

    private fun record(call: String) {
        calls += call
        failures[call.substringBefore(' ')]?.removeFirstOrNull()?.let { throw it }
    }

    fun fail(name: String, error: IOException) {
        failures.getOrPut(name) { ArrayDeque() }.addLast(error)
    }

    override suspend fun agentConversation(agentId: String, cursor: String?): AgentConversation {
        record("agentConversation $agentId ${cursor ?: "-"}")
        return AgentConversation(agent, segments.toList(), null, continueSessionId)
    }

    override suspend fun run(runId: String): RunDetail {
        record("run $runId")
        return runs[runId] ?: throw IOException("missing $runId")
    }

    override suspend fun createSession(title: String, agentId: String): CreatedSession {
        record("createSession $title $agentId")
        return CreatedSession(nextSessionId)
    }

    override suspend fun deleteSession(sessionId: String) {
        record("deleteSession $sessionId")
    }

    override suspend fun startRun(sessionId: String, prompt: String, idempotencyKey: String, fileIds: List<String>): RunDetail {
        record("startRun $sessionId $prompt $idempotencyKey ${fileIds.joinToString(",")}")
        val run = RunDetail(
            nextRunId,
            attemptId = "attempt-1",
            status = "queued",
            sessionId = sessionId,
            messages = listOf(ChatMessage("m-$nextRunId", "user", prompt, runId = nextRunId)),
        )
        runs[run.id] = run
        segments.removeAll { it.sessionId == sessionId }
        segments.add(0, ConversationSegment(sessionId, prompt, "2026-11-29T05:00:00Z", "2026-11-29T05:00:00Z", 1, RunRef(run.id, run.status)))
        continueSessionId = sessionId
        return run
    }

    override suspend fun uploadSessionFile(sessionId: String, file: UploadSource): UploadedFile {
        record("upload $sessionId ${file.name}")
        return UploadedFile("file-${++fileCounter}", file.name)
    }

    override suspend fun deleteSessionFile(sessionId: String, fileId: String) {
        record("deleteFile $sessionId $fileId")
    }

    override suspend fun cancelRun(runId: String): RunDetail {
        record("cancel $runId")
        return runs.getValue(runId)
    }

    override suspend fun retryRun(runId: String): RunDetail {
        record("retry $runId")
        val retried = runs.getValue(runId).copy(attemptId = "attempt-2", status = "queued")
        runs[runId] = retried
        return retried
    }
}

/** 假的运行事件流：每次连接得到一个新通道，测试往里推事件或关闭。记录每次连接的续传位置。 */
class FakeRunEvents : RunEvents {
    val connections = mutableListOf<Pair<String, String?>>()
    private val channels = mutableMapOf<String, Channel<RunEvent>>()

    override fun connect(runId: String, lastEventId: String?): Flow<RunEvent> {
        connections += runId to lastEventId
        val channel = Channel<RunEvent>(Channel.UNLIMITED)
        channels[runId] = channel
        return channel.receiveAsFlow()
    }

    fun emit(runId: String, event: RunEvent) {
        channels.getValue(runId).trySend(event)
    }

    fun disconnect(runId: String, error: Throwable = IOException("reset")) {
        channels.getValue(runId).close(error)
    }
}

fun event(id: String, runId: String, type: String, message: String? = null, attempt: String = "attempt-1", tool: String? = null) = RunEvent(
    eventId = id,
    runId = runId,
    attemptId = attempt,
    type = type,
    displayMessage = message,
    metadata = JsonObject(if (tool != null) mapOf("tool_name" to JsonPrimitive(tool)) else emptyMap()),
)
