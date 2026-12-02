package work.dsh.mobile.chat

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import work.dsh.mobile.net.ConversationBackend
import work.dsh.mobile.net.ConversationTarget
import work.dsh.mobile.net.DshApi
import work.dsh.mobile.net.WorkbenchAgent
import java.io.File
import java.io.IOException

/** 对话列表第一页的本地缓存：启动时先显示，弱网下也能看到列表。 */
interface ConversationCache {
    suspend fun read(): List<ConversationTarget>?
    suspend fun write(items: List<ConversationTarget>)
}

/** 缓存在应用私有目录的 JSON 文件里（每个账号一个文件，退出登录时删除）。 */
class FileConversationCache(
    private val file: File,
    private val io: CoroutineDispatcher = Dispatchers.IO,
) : ConversationCache {
    private val serializer = ListSerializer(ConversationTarget.serializer())

    override suspend fun read(): List<ConversationTarget>? = withContext(io) {
        runCatching { if (file.exists()) DshApi.json.decodeFromString(serializer, file.readText()) else null }.getOrNull()
    }

    override suspend fun write(items: List<ConversationTarget>) = withContext(io) {
        runCatching {
            file.parentFile?.mkdirs()
            val temp = File(file.parentFile, "${file.name}.tmp")
            temp.writeText(DshApi.json.encodeToString(serializer, items))
            temp.renameTo(file)
        }
        Unit
    }
}

data class ConversationListState(
    val items: List<ConversationTarget> = emptyList(),
    /** 还没有任何内容（没有缓存）时的首次加载。 */
    val loading: Boolean = true,
    /** 下拉刷新或后台刷新中。 */
    val refreshing: Boolean = false,
    val loadingMore: Boolean = false,
    val hasMore: Boolean = false,
    val query: String = "",
    /** 当前显示的是本地缓存（还没取到服务器最新数据）。 */
    val fromCache: Boolean = false,
    val error: String? = null,
    val notificationUnread: Int = 0,
)

/**
 * 对话列表（网页对应 stores/collab-conversations.ts）：本人的单聊（按 AI 同事聚合）与群组，按最近活动排序，
 * 服务端分页与搜索。没有推送（用户 2026-11-29 决定一期不做），页面可见时每分钟和回到前台时刷新未读。
 * 迟到的旧请求不覆盖新结果。
 */
class ConversationListController(
    private val backend: ConversationBackend,
    private val cache: ConversationCache,
    private val scope: CoroutineScope,
) {
    private val _state = MutableStateFlow(ConversationListState())
    val state: StateFlow<ConversationListState> = _state.asStateFlow()

    private var generation = 0
    private var nextCursor: String? = null
    private var searchJob: Job? = null
    private var pollJob: Job? = null

    /** 首次进入：先显示缓存，再取服务器数据。 */
    fun start() {
        scope.launch {
            val cached = cache.read()
            if (cached != null && _state.value.items.isEmpty() && _state.value.query.isEmpty()) {
                _state.update { it.copy(items = cached, loading = false, fromCache = true) }
            }
        }
        refresh()
    }

    /** 重新取第一页（保持当前搜索），同时刷新通知角标。 */
    fun refresh() {
        val current = ++generation
        val query = _state.value.query
        _state.update { it.copy(refreshing = true, error = null) }
        scope.launch {
            try {
                val page = backend.conversationTargets(query.ifBlank { null }, null)
                if (current != generation) return@launch
                nextCursor = page.nextCursor
                _state.update {
                    it.copy(items = page.items, loading = false, refreshing = false, fromCache = false, hasMore = page.nextCursor != null)
                }
                if (query.isBlank()) cache.write(page.items)
            } catch (error: CancellationException) {
                throw error
            } catch (error: IOException) {
                if (current == generation) {
                    _state.update { it.copy(loading = false, refreshing = false, error = ChatController.describe(error)) }
                }
            }
        }
        scope.launch {
            try {
                val unread = backend.notificationUnreadCount()
                _state.update { it.copy(notificationUnread = unread) }
            } catch (error: CancellationException) {
                throw error
            } catch (_: IOException) {
                // 角标刷新失败时保留原值。
            }
        }
    }

    fun loadMore() {
        val cursor = nextCursor ?: return
        if (_state.value.loadingMore) return
        val current = generation
        _state.update { it.copy(loadingMore = true) }
        scope.launch {
            try {
                val page = backend.conversationTargets(_state.value.query.ifBlank { null }, cursor)
                if (current != generation) return@launch
                val known = _state.value.items.map { it.key }.toSet()
                nextCursor = page.nextCursor
                _state.update { state ->
                    state.copy(items = state.items + page.items.filter { it.key !in known }, hasMore = page.nextCursor != null)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: IOException) {
                if (current == generation) _state.update { it.copy(error = ChatController.describe(error)) }
            } finally {
                _state.update { it.copy(loadingMore = false) }
            }
        }
    }

    /** 搜索：输入停顿 300 毫秒后查询。 */
    fun search(query: String) {
        _state.update { it.copy(query = query) }
        searchJob?.cancel()
        searchJob = scope.launch {
            delay(SEARCH_DEBOUNCE_MS)
            refresh()
        }
    }

    /**
     * 打开对话对象时标记已读：只读到列表中最后一条消息的时间，之后到达的消息仍算未读。本地先清零，失败时由下次刷新纠正。
     */
    fun markRead(target: ConversationTarget) {
        if (target.unreadCount <= 0 && !target.mentioned) return
        _state.update { state ->
            state.copy(items = state.items.map { if (it.key == target.key) it.copy(unreadCount = 0, mentioned = false) else it })
        }
        scope.launch {
            try {
                backend.markConversationRead(target.type, target.id, target.lastMessage?.sentAt)
            } catch (error: CancellationException) {
                throw error
            } catch (_: IOException) {
                // 写入失败不打扰员工：下次刷新会重新显示未读。
            }
        }
    }

    /** 页面可见期间每分钟刷新一次；进入后台时停止。 */
    fun startPolling() {
        if (pollJob?.isActive == true) return
        pollJob = scope.launch {
            while (true) {
                delay(POLL_INTERVAL_MS)
                refresh()
            }
        }
    }

    fun stopPolling() {
        pollJob?.cancel()
        pollJob = null
    }

    /** 新建单聊时选择 AI 同事。 */
    suspend fun agents(): List<WorkbenchAgent> = backend.agents()

    companion object {
        const val POLL_INTERVAL_MS = 60_000L
        const val SEARCH_DEBOUNCE_MS = 300L
    }
}
