package work.dsh.mobile.chat

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.transformWhile
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import work.dsh.mobile.net.AgentSummary
import work.dsh.mobile.net.ApiException
import work.dsh.mobile.net.ChatBackend
import work.dsh.mobile.net.ConversationSegment
import work.dsh.mobile.net.RunDetail
import work.dsh.mobile.net.RunEvent
import work.dsh.mobile.net.RunEvents
import work.dsh.mobile.net.RunStatus
import work.dsh.mobile.net.UploadSource
import java.io.IOException
import java.util.UUID

/** 单聊里的一段会话与它最近一次执行的详情（详情含整段消息）。 */
data class Segment(val info: ConversationSegment, val run: RunDetail? = null, val error: String? = null)

/** 正在执行的 Run 的实时状态：由运行事件累积，执行结束并取到终态详情后移除。 */
data class LiveRun(
    val runId: String,
    val attemptId: String?,
    val status: String,
    /** 流式输出中的回答（本次 Attempt）。 */
    val text: String = "",
    /** 当前在做什么，如“正在调用工具：查询库存”；没有时显示“正在思考”。 */
    val activity: String? = null,
    /** 最后收到的事件 ID：断线或回到前台后带 `Last-Event-ID` 续传。 */
    val lastEventId: String? = null,
)

/** 还没有变成 Run 的一次发送（显示在列表末尾）。 */
data class PendingMessage(val id: String, val text: String, val fileNames: List<String>, val error: String? = null) {
    val sending: Boolean get() = error == null
}

data class ChatState(
    val agent: AgentSummary? = null,
    val loading: Boolean = true,
    val loadError: String? = null,
    /** 已加载的会话分段，新到旧（与接口一致）。 */
    val segments: List<Segment> = emptyList(),
    val hasEarlier: Boolean = false,
    val loadingEarlier: Boolean = false,
    val pending: List<PendingMessage> = emptyList(),
    val live: Map<String, LiveRun> = emptyMap(),
    /** 正在停止或重试的 Run。 */
    val busyRunId: String? = null,
    /** 一次性的操作失败提示，显示后由页面调用 [ChatController.consumeNotice] 清除。 */
    val notice: String? = null,
) {
    val canSend: Boolean get() = agent?.available == true

    /** 最新一段的最近一次执行（停止、重试只作用于它）。 */
    val latestRun: RunDetail? get() = segments.firstOrNull()?.run

    fun statusOf(run: RunDetail): String = live[run.id]?.status ?: run.status

    /** 最近一次执行仍在进行：输入框显示“停止”。 */
    val running: Boolean get() = latestRun?.let { RunStatus.isActive(statusOf(it)) } == true

    /** 失败或已停止的最近一次执行可以重试（与网页 CollabAgentChat 的 canRetry 同一口径）。 */
    val canRetry: Boolean
        get() {
            val run = latestRun ?: return false
            val status = statusOf(run)
            if (!canSend || (status != RunStatus.FAILED && status != RunStatus.CANCELLED)) return false
            if (run.result.pendingItems.any { it.kind == "external_effect_unknown" || it.kind == "external_effect_applied" }) return false
            return run.result.error?.retryable ?: true
        }
}

/**
 * 与一个 AI 同事的单聊（移动端方案 v0.1 原生单聊；网页对应 CollabAgentChat.vue）。
 *
 * - 多段会话按时间连续显示；每段内容读取该段最近一次执行（个人执行详情含整段会话的消息）。
 * - 发送：续写服务端给出的最近一段会话，没有时开启新会话；都经既有 `POST /sessions`、`POST /sessions/:id/runs`，
 *   不新增执行入口。每次发送生成一个幂等键，网络失败后重发沿用它，服务端不会重复执行。
 * - 流式输出：订阅运行事件，回答文本按 [flushIntervalMs] 节流刷新；断线后带 `Last-Event-ID` 续传；
 *   回到前台时先取执行详情对账再续传。终态事件到达后取终态详情替换实时内容。
 *
 * 所有状态修改都在 [scope]（主线程）上进行，接口调用在 IO 线程。
 */
class ChatController(
    private val agentId: String,
    private val backend: ChatBackend,
    private val events: RunEvents,
    private val scope: CoroutineScope,
    /** 列表需要刷新时调用（发送成功、执行结束）。 */
    private val onConversationChanged: () -> Unit = {},
    private val flushIntervalMs: Long = 40,
    private val newKey: () -> String = { UUID.randomUUID().toString() },
) {
    private val _state = MutableStateFlow(ChatState())
    val state: StateFlow<ChatState> = _state.asStateFlow()

    private var continueSessionId: String? = null
    private var nextCursor: String? = null
    private var generation = 0
    private val trackers = mutableMapOf<String, Job>()
    private val outgoing = linkedMapOf<String, Outgoing>()
    private val sendLock = Mutex()
    private var flushJob: Job? = null
    private var paused = false

    /** 一次发送的内部状态：会话、已上传的附件与幂等键在重发之间保留。 */
    private class Outgoing(val id: String, val text: String, val files: List<UploadSource>, val key: String) {
        var sessionId: String? = null
        var createdSession = false
        val uploaded = mutableListOf<String>()
        var error: String? = null
    }

    // ---- 加载 ----

    fun load() {
        val current = ++generation
        stopTrackers()
        _state.value = ChatState(loading = true)
        scope.launch {
            try {
                val page = backend.agentConversation(agentId, null)
                if (current != generation) return@launch
                continueSessionId = page.continueSessionId
                nextCursor = page.nextCursor
                _state.update {
                    it.copy(agent = page.agent, segments = page.items.map { item -> Segment(item) }, hasEarlier = page.nextCursor != null)
                }
                ensureRuns(page.items.map { it.sessionId }, current)
                if (current != generation) return@launch
                _state.update { it.copy(loading = false) }
                trackActiveRuns()
            } catch (error: CancellationException) {
                throw error
            } catch (error: IOException) {
                if (current == generation) _state.update { it.copy(loading = false, loadError = describe(error)) }
            }
        }
    }

    fun loadEarlier() {
        val cursor = nextCursor ?: return
        if (_state.value.loadingEarlier) return
        val current = generation
        _state.update { it.copy(loadingEarlier = true) }
        scope.launch {
            try {
                val page = backend.agentConversation(agentId, cursor)
                if (current != generation) return@launch
                val known = _state.value.segments.map { it.info.sessionId }.toSet()
                val added = page.items.filter { it.sessionId !in known }
                nextCursor = page.nextCursor
                _state.update { it.copy(segments = it.segments + added.map { item -> Segment(item) }, hasEarlier = page.nextCursor != null) }
                ensureRuns(added.map { it.sessionId }, current)
            } catch (error: CancellationException) {
                throw error
            } catch (error: IOException) {
                if (current == generation) notice("加载更早的对话失败：${describe(error)}")
            } finally {
                if (current == generation) _state.update { it.copy(loadingEarlier = false) }
            }
        }
    }

    /** 重新读取某一段（读取失败时的“重试”）。 */
    fun reloadSegment(sessionId: String) {
        val current = generation
        scope.launch { ensureRuns(listOf(sessionId), current, force = true) }
    }

    /**
     * 发送或执行结束后重取第一页：新会话与新执行出现在末尾，已展开的更早分段保留（与网页 reloadNewest 相同）。
     */
    private suspend fun reloadNewest(current: Int) {
        val page = backend.agentConversation(agentId, null)
        if (current != generation) return
        continueSessionId = page.continueSessionId
        val freshIds = page.items.map { it.sessionId }.toSet()
        val oldestFresh = page.items.lastOrNull()
        val existing = _state.value.segments.associateBy { it.info.sessionId }
        val older = _state.value.segments.filter {
            it.info.sessionId !in freshIds && (oldestFresh == null || it.info.lastActiveAt <= oldestFresh.lastActiveAt)
        }
        if (older.isEmpty()) nextCursor = page.nextCursor
        val merged = page.items.map { item ->
            val known = existing[item.sessionId]
            // 同一段换了最近一次执行时旧详情作废，下面 ensureRuns 重新读取。
            if (known != null && known.run?.id == item.latestRun?.id) known.copy(info = item) else Segment(item)
        } + older
        _state.update { it.copy(agent = page.agent, segments = merged, hasEarlier = nextCursor != null) }
        ensureRuns(page.items.map { it.sessionId }, current)
    }

    /** 同时在途的执行详情请求上限（与网页相同为 4），最新的几段最先就绪。 */
    private suspend fun ensureRuns(sessionIds: List<String>, current: Int, force: Boolean = false) {
        val gate = Semaphore(RUN_FETCH_CONCURRENCY)
        val targets = _state.value.segments.filter { segment ->
            if (segment.info.sessionId !in sessionIds) return@filter false
            val runId = segment.info.latestRun?.id ?: return@filter false
            val cached = segment.run
            force || cached == null || cached.id != runId || !RunStatus.isTerminal(cached.status)
        }
        kotlinx.coroutines.coroutineScope {
            targets.map { segment ->
                async {
                    gate.withPermit {
                        val runId = segment.info.latestRun!!.id
                        try {
                            val run = backend.run(runId)
                            if (current == generation) replaceRun(segment.info.sessionId, run, error = null)
                        } catch (error: CancellationException) {
                            throw error
                        } catch (error: IOException) {
                            if (current == generation) markSegmentError(segment.info.sessionId, describe(error))
                        }
                    }
                }
            }.awaitAll()
        }
    }

    private fun replaceRun(sessionId: String, run: RunDetail, error: String?) {
        _state.update { state ->
            state.copy(segments = state.segments.map { if (it.info.sessionId == sessionId) it.copy(run = run, error = error) else it })
        }
    }

    private fun markSegmentError(sessionId: String, message: String) {
        _state.update { state ->
            state.copy(segments = state.segments.map { if (it.info.sessionId == sessionId && it.run == null) it.copy(error = message) else it })
        }
    }

    /** 用执行详情更新对应分段（按 sessionId 找；找不到时忽略，下次重载会带上）。 */
    private fun upsertRun(run: RunDetail) {
        _state.update { state ->
            state.copy(
                segments = state.segments.map { segment ->
                    val matches = segment.info.latestRun?.id == run.id || segment.run?.id == run.id
                    if (matches) segment.copy(run = run, error = null) else segment
                },
            )
        }
    }

    // ---- 发送 ----

    /** 发送一条消息；返回 false 表示当前不能发送（AI 同事不可用或内容为空）。 */
    fun send(text: String, files: List<UploadSource>): Boolean {
        val prompt = text.trim()
        if (!_state.value.canSend || prompt.isEmpty()) return false
        val item = Outgoing(newKey(), prompt, files, newKey())
        outgoing[item.id] = item
        publishPending()
        scope.launch { deliver(item) }
        return true
    }

    /** 重发失败的消息：沿用同一个幂等键、会话与已上传的附件。 */
    fun resend(id: String) {
        val item = outgoing[id] ?: return
        if (item.error == null) return
        item.error = null
        publishPending()
        scope.launch { deliver(item) }
    }

    /** 放弃一条失败的消息，清理已上传、尚未使用的附件。 */
    fun discard(id: String) {
        val item = outgoing.remove(id) ?: return
        publishPending()
        val sessionId = item.sessionId ?: return
        val uploaded = item.uploaded.toList()
        scope.launch { uploaded.forEach { runCatching { backend.deleteSessionFile(sessionId, it) } } }
    }

    /** 失败的消息原文，放弃后放回输入框。 */
    fun pendingText(id: String): String? = outgoing[id]?.text

    private suspend fun deliver(item: Outgoing) = sendLock.withLock {
        // 按顺序发送：第一条还在创建会话时，第二条要等它完成后续写同一段会话。
        if (!outgoing.containsKey(item.id)) return@withLock
        val current = generation
        try {
            val sessionId = item.sessionId ?: (continueSessionId ?: backend.createSession(item.text, agentId).id.also { item.createdSession = true })
                .also { item.sessionId = it }
            while (item.uploaded.size < item.files.size) {
                item.uploaded += backend.uploadSessionFile(sessionId, item.files[item.uploaded.size]).id
            }
            val run = backend.startRun(sessionId, item.text, item.key, item.uploaded.toList())
            outgoing.remove(item.id)
            continueSessionId = sessionId
            _state.update { it.copy(live = it.live + (run.id to LiveRun(run.id, run.attemptId, run.status))) }
            publishPending()
            if (current == generation) {
                runCatching { reloadNewest(current) }
                trackRun(run.id)
            }
            onConversationChanged()
        } catch (error: CancellationException) {
            throw error
        } catch (error: ApiException) {
            // 服务端明确拒绝：已上传的附件不会再用，清理掉；新会话的首条被数据防护拦截时删除这个空会话（与网页相同）。
            val sessionId = item.sessionId
            if (sessionId != null) item.uploaded.forEach { runCatching { backend.deleteSessionFile(sessionId, it) } }
            item.uploaded.clear()
            if (error.code == "DATA_POLICY_BLOCKED" && item.createdSession && sessionId != null) {
                runCatching { backend.deleteSession(sessionId) }
                item.sessionId = null
                item.createdSession = false
            }
            item.error = error.message ?: "发送失败"
            publishPending()
        } catch (error: IOException) {
            item.error = "${describe(error)}，点按重发"
            publishPending()
        }
    }

    private fun publishPending() {
        _state.update { state ->
            state.copy(pending = outgoing.values.map { PendingMessage(it.id, it.text, it.files.map { file -> file.name }, it.error) })
        }
    }

    // ---- 停止与重试 ----

    fun stop() {
        val run = _state.value.latestRun ?: return
        if (_state.value.busyRunId != null || !_state.value.running) return
        _state.update { it.copy(busyRunId = run.id) }
        scope.launch {
            try {
                val snapshot = backend.cancelRun(run.id)
                // 停止接口可能先于终态落库返回“运行中”：此时等终态事件，不把页面改回执行中。
                if (RunStatus.isTerminal(snapshot.status)) finishRun(snapshot)
                else updateLive(run.id, push = true) { it.copy(activity = "正在停止…") }
            } catch (error: CancellationException) {
                throw error
            } catch (error: IOException) {
                notice("停止失败：${describe(error)}")
            } finally {
                _state.update { it.copy(busyRunId = null) }
            }
        }
    }

    fun retry() {
        val run = _state.value.latestRun ?: return
        if (_state.value.busyRunId != null || !_state.value.canRetry) return
        _state.update { it.copy(busyRunId = run.id) }
        scope.launch {
            try {
                val snapshot = backend.retryRun(run.id)
                trackers.remove(run.id)?.cancel()
                pendingLive.remove(run.id)
                upsertRun(snapshot)
                // 同一个 Run 换了新 Attempt：旧的实时内容与续传位置作废，事件流从头重放时按 Attempt 过滤旧事件。
                _state.update { it.copy(live = it.live + (snapshot.id to LiveRun(snapshot.id, snapshot.attemptId, snapshot.status))) }
                trackRun(snapshot.id)
            } catch (error: CancellationException) {
                throw error
            } catch (error: IOException) {
                notice("重试失败：${describe(error)}")
            } finally {
                _state.update { it.copy(busyRunId = null) }
            }
        }
    }

    // ---- 实时进度 ----

    /** 进入后台：断开事件流，保留续传位置。 */
    fun pause() {
        paused = true
        stopTrackers()
    }

    /** 回到前台：重取第一页对账（电脑上可能也发了消息），再续传仍在进行的执行。 */
    fun resume() {
        if (!paused) return
        paused = false
        if (_state.value.loading || _state.value.loadError != null) return
        val current = generation
        scope.launch {
            try {
                reloadNewest(current)
            } catch (error: CancellationException) {
                throw error
            } catch (_: IOException) {
                // 网络还没恢复：沿用已有内容，事件流续传会继续重试。
            }
            if (current == generation) trackActiveRuns()
        }
    }

    fun close() {
        generation++
        stopTrackers()
        flushJob?.cancel()
    }

    private fun trackActiveRuns() {
        val state = _state.value
        state.segments.mapNotNull { it.run }.filter { RunStatus.isActive(state.statusOf(it)) }.forEach { trackRun(it.id) }
        state.live.values.filter { RunStatus.isActive(it.status) }.forEach { trackRun(it.runId) }
    }

    private fun stopTrackers() {
        trackers.values.forEach { it.cancel() }
        trackers.clear()
    }

    private fun trackRun(runId: String) {
        if (paused || trackers[runId]?.isActive == true) return
        trackers[runId] = scope.launch { followRun(runId) }
    }

    /**
     * 订阅一次执行的事件直到终态。连接断开且执行未结束时，先取详情对账，再按退避间隔带续传位置重连。
     */
    private suspend fun followRun(runId: String) {
        var failures = 0
        while (true) {
            var terminal: RunEvent? = null
            try {
                events.connect(runId, currentLive(runId)?.lastEventId)
                    .transformWhile { event ->
                        emit(event)
                        !(isTerminalEvent(event.type) && acceptsAttempt(runId, event))
                    }
                    .collect { event ->
                        if (applyEvent(runId, event) && isTerminalEvent(event.type)) terminal = event
                        failures = 0
                    }
            } catch (error: CancellationException) {
                throw error
            } catch (error: ApiException) {
                // 无权访问或执行不存在：不再重连，按详情显示。
                if (error.status in 400..499) {
                    refreshAfterStreamEnd(runId)
                    return
                }
            } catch (_: IOException) {
                // 网络断开：下面对账后重连。
            }
            val ended = terminal
            if (ended != null) {
                loadTerminalSnapshot(runId, ended.attemptId)
                return
            }
            if (refreshAfterStreamEnd(runId)) return
            failures += 1
            delay(backoffMs(failures))
        }
    }

    /** 事件流结束却没收到终态：取详情。已结束时更新并返回 true。 */
    private suspend fun refreshAfterStreamEnd(runId: String): Boolean {
        val snapshot = try {
            backend.run(runId)
        } catch (error: CancellationException) {
            throw error
        } catch (_: IOException) {
            return false
        }
        if (RunStatus.isTerminal(snapshot.status)) {
            finishRun(snapshot)
            return true
        }
        upsertRun(snapshot)
        updateLive(runId, push = true) { it.copy(status = snapshot.status) }
        return false
    }

    /**
     * 终态事件可能早于执行状态落库：只接受这个 Attempt 的终态详情，最多等约 5 秒；等不到时保留事件给出的终态与已输出内容。
     */
    private suspend fun loadTerminalSnapshot(runId: String, attemptId: String?) {
        repeat(TERMINAL_SNAPSHOT_ATTEMPTS) { attempt ->
            if (attempt > 0) delay(TERMINAL_SNAPSHOT_RETRY_MS)
            val snapshot = try {
                backend.run(runId)
            } catch (error: CancellationException) {
                throw error
            } catch (_: IOException) {
                null
            }
            if (snapshot != null && RunStatus.isTerminal(snapshot.status) && (attemptId == null || snapshot.attemptId == attemptId)) {
                finishRun(snapshot)
                return
            }
        }
        onConversationChanged()
    }

    private fun finishRun(snapshot: RunDetail) {
        upsertRun(snapshot)
        pendingLive.remove(snapshot.id)
        _state.update { it.copy(live = it.live - snapshot.id) }
        onConversationChanged()
    }

    private fun acceptsAttempt(runId: String, event: RunEvent): Boolean {
        val attempt = currentLive(runId)?.attemptId ?: return true
        return event.attemptId == null || event.attemptId == attempt
    }

    /**
     * 把一条事件应用到实时状态（与网页 stores/tasks.ts 的 applyEvent 同一口径）。返回是否被接受。
     */
    private suspend fun applyEvent(runId: String, event: RunEvent): Boolean {
        if (event.isLate) return false
        val run = _state.value.segments.firstNotNullOfOrNull { segment -> segment.run?.takeIf { it.id == runId } }
        var live = currentLive(runId) ?: LiveRun(runId, run?.attemptId, run?.status ?: RunStatus.QUEUED)
        if (live.attemptId != null && event.attemptId != null && event.attemptId != live.attemptId) {
            // 等待审批后恢复执行会换新 Attempt、沿用同一条事件流：先确认服务端当前 Attempt，再接受它的事件；其他旧 Attempt 的事件忽略。
            if (live.status != RunStatus.AWAITING_APPROVAL) {
                putLive(live.copy(lastEventId = event.eventId), push = false)
                return false
            }
            val snapshot = runCatching { backend.run(runId) }.getOrNull()
            if (snapshot == null || snapshot.attemptId != event.attemptId) return false
            upsertRun(snapshot)
            live = live.copy(attemptId = snapshot.attemptId, text = "")
        }
        val next = reduce(live.copy(attemptId = live.attemptId ?: event.attemptId, lastEventId = event.eventId), event)
        putLive(next, push = event.type != "assistant.delta")
        return true
    }

    private fun putLive(live: LiveRun, push: Boolean) = updateLive(live.runId, push) { live }

    /**
     * 更新实时状态。回答文本的增量很密，先存下来、按 [flushIntervalMs] 合并刷新一次界面；状态变化立即刷新。
     */
    private fun updateLive(runId: String, push: Boolean, change: (LiveRun) -> LiveRun) {
        val current = currentLive(runId) ?: LiveRun(runId, null, RunStatus.QUEUED)
        pendingLive[runId] = change(current)
        if (push) {
            flushJob?.cancel()
            flushLive()
        } else if (flushJob?.isActive != true) {
            flushJob = scope.launch {
                delay(flushIntervalMs)
                flushLive()
            }
        }
    }

    /** 还没刷新到界面的实时状态（节流期间的回答增量）。 */
    private val pendingLive = mutableMapOf<String, LiveRun>()

    /** 最新的实时状态：先看未刷新的，再看界面上的。 */
    private fun currentLive(runId: String): LiveRun? = pendingLive[runId] ?: _state.value.live[runId]

    private fun flushLive() {
        if (pendingLive.isEmpty()) return
        val updates = pendingLive.toMap()
        pendingLive.clear()
        _state.update { it.copy(live = it.live + updates) }
    }

    private fun notice(message: String) {
        _state.update { it.copy(notice = message) }
    }

    fun consumeNotice() {
        _state.update { it.copy(notice = null) }
    }

    companion object {
        const val RUN_FETCH_CONCURRENCY = 4
        const val TERMINAL_SNAPSHOT_ATTEMPTS = 20
        const val TERMINAL_SNAPSHOT_RETRY_MS = 250L

        /** 单条消息长度上限（服务端校验 1～20000 个字符）。 */
        const val MAX_PROMPT_LENGTH = 20_000

        /** 每次最多附带的文件数（服务端校验）与单个文件大小上限（20 MB）。 */
        const val MAX_FILES = 5
        const val MAX_FILE_BYTES = 20L * 1024 * 1024

        fun isTerminalEvent(type: String) = type == "run.completed" || type == "run.failed" || type == "run.cancelled"

        /** 重连退避：1、2、4、8 秒，之后每 15 秒。 */
        fun backoffMs(failures: Int): Long = if (failures >= 5) 15_000 else 1_000L shl (failures - 1).coerceAtLeast(0)

        /** 事件 → 实时状态（纯函数，单元测试覆盖）。 */
        fun reduce(live: LiveRun, event: RunEvent): LiveRun {
            val status = when (event.type) {
                "run.queued" -> RunStatus.QUEUED
                "run.started", "approval.resolved", "run.cancel_requested" -> RunStatus.RUNNING
                "approval.required", "run.waiting" -> RunStatus.AWAITING_APPROVAL
                "run.cancelled" -> RunStatus.CANCELLED
                "run.failed" -> RunStatus.FAILED
                "run.completed" -> RunStatus.SUCCEEDED
                else -> live.status
            }
            val message = event.displayMessage
            val text = when {
                event.type == "assistant.delta" && message != null -> live.text + message
                event.type == "assistant.completed" && message != null -> message
                else -> live.text
            }
            val tool = event.metadataString("tool_name")
            val activity = when (event.type) {
                "run.queued" -> "排队中"
                "run.started", "approval.resolved" -> null
                "tool.started" -> if (tool != null) "正在调用工具：$tool" else "正在调用工具"
                "tool.completed" -> null
                "approval.required" -> "等待权限确认"
                "run.waiting" -> "等待动作审批，处理后会自动继续"
                "run.cancel_requested" -> "正在停止…"
                "assistant.delta", "assistant.completed" -> null
                else -> live.activity
            }
            return live.copy(status = status, text = text, activity = activity)
        }

        /** 给员工看的错误说明：服务端错误用服务端的说明，网络问题统一说法。 */
        fun describe(error: IOException): String = when (error) {
            is ApiException -> error.message ?: "请求失败"
            else -> "网络连接失败"
        }
    }
}
