package work.dsh.mobile.chat

import work.dsh.mobile.net.Artifact
import work.dsh.mobile.net.ChatMessage
import work.dsh.mobile.net.RunStatus

/** 单聊列表里的一行。[key] 在列表中唯一且稳定，用于 LazyColumn。 */
sealed interface ChatItem {
    val key: String

    /** 段首“话题 · 时间”。 */
    data class SegmentHeader(override val key: String, val title: String, val createdAt: String) : ChatItem

    data class Message(override val key: String, val message: ChatMessage, val artifacts: List<Artifact>) : ChatItem

    /** 某一轮停止或失败、没有回复（标在它的问题下）。 */
    data class RunNote(override val key: String, val text: String, val failed: Boolean) : ChatItem

    /** 正在执行：流式输出的回答（可能为空）与当前进度。 */
    data class Streaming(override val key: String, val text: String, val activity: String?) : ChatItem

    /** 最近一次执行失败或已停止：说明与“重试”。 */
    data class Outcome(override val key: String, val text: String, val failed: Boolean, val canRetry: Boolean) : ChatItem

    data class SegmentError(override val key: String, val sessionId: String, val text: String) : ChatItem

    data class Pending(override val key: String, val message: PendingMessage) : ChatItem
}

/**
 * 把单聊状态展开成按时间从旧到新的行（纯函数，单元测试覆盖）。规则与网页 RunMessageList 相同：
 * 成果挂在该 Run 最后一条助手回复下；停止或失败、没有回复的历史轮次在其问题下标出。
 */
fun buildChatItems(state: ChatState): List<ChatItem> {
    val items = mutableListOf<ChatItem>()
    val newest = state.segments.firstOrNull()
    for (segment in state.segments.asReversed()) {
        val info = segment.info
        items += ChatItem.SegmentHeader("header:${info.sessionId}", info.title, info.createdAt)
        val run = segment.run
        if (run == null) {
            if (segment.error != null) items += ChatItem.SegmentError("error:${info.sessionId}", info.sessionId, segment.error)
            continue
        }
        val lastAssistantByRun = mutableMapOf<String, String>()
        run.messages.forEach { if (!it.isUser && it.runId != null) lastAssistantByRun[it.runId] = it.id }
        val repliedRuns = lastAssistantByRun.keys
        val artifacts = run.artifacts
        val notes = (run.threadRuns ?: emptyList()).associateBy { it.runId }
        val live = state.live[run.id]
        val isLatest = segment === newest
        for (message in run.messages) {
            val attached = if (!message.isUser && message.runId != null && lastAssistantByRun[message.runId] == message.id) {
                artifacts.filter { it.runId == message.runId || (it.runId.isEmpty() && message.runId == run.id) }
            } else {
                emptyList()
            }
            items += ChatItem.Message("message:${info.sessionId}:${message.id}", message, attached)
            // 历史轮次：问题之后没有回复且已停止或失败。当前这一轮由下面的 Outcome 说明。
            val runId = message.runId
            if (message.isUser && runId != null && runId != run.id && runId !in repliedRuns) {
                val note = notes[runId]
                if (note != null && (note.status == RunStatus.FAILED || note.status == RunStatus.CANCELLED)) {
                    items += ChatItem.RunNote("note:$runId", noteText(note.status, note.stoppedBy), note.status == RunStatus.FAILED)
                }
            }
        }
        val status = state.statusOf(run)
        if (RunStatus.isActive(status)) {
            // 实时回答在终态详情到达前显示；已经出现在详情里的本轮回复不再重复。
            val text = if (run.id in repliedRuns) "" else live?.text.orEmpty()
            items += ChatItem.Streaming("streaming:${run.id}", text, live?.activity ?: activityFor(status))
        } else if (live != null && live.text.isNotEmpty() && run.id !in repliedRuns) {
            // 终态详情还没取到：先显示事件流给出的回答。
            items += ChatItem.Streaming("streaming:${run.id}", live.text, null)
        }
        if (isLatest && (status == RunStatus.FAILED || status == RunStatus.CANCELLED)) {
            val text = if (status == RunStatus.FAILED) {
                val error = run.result.error
                listOfNotNull(error?.message?.ifBlank { null } ?: "执行失败", error?.suggestion?.ifBlank { null }).joinToString("。")
            } else {
                noteText(status, run.stoppedBy)
            }
            items += ChatItem.Outcome("outcome:${run.id}", text, status == RunStatus.FAILED, state.canRetry)
        }
    }
    state.pending.forEach { items += ChatItem.Pending("pending:${it.id}", it) }
    return items
}

private fun noteText(status: String, stoppedBy: String?): String = when (status) {
    RunStatus.CANCELLED -> if (stoppedBy.isNullOrBlank()) "已停止" else "已由 $stoppedBy 停止"
    else -> "执行失败，没有回复"
}

private fun activityFor(status: String): String? = when (status) {
    RunStatus.QUEUED -> "排队中"
    RunStatus.AWAITING_APPROVAL -> "等待审批，处理后会自动继续"
    else -> null
}
