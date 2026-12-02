package work.dsh.mobile.net

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/*
 * v0.1 原生页面用到的接口模型（移动端方案“接口约定”）。手写 OpenAPI 已删除，字段以服务端路由与
 * 员工端 apps/workbench-web/src/types/domain.ts 为准；只声明 App 用到的字段，其余字段解析时忽略。
 * 服务端新增字段不影响 App；字段缺失或为 null 时取这里的默认值。
 */

/** 分页结果（`{ items, nextCursor }`）。 */
@Serializable
data class Page<T>(val items: List<T> = emptyList(), val nextCursor: String? = null)

/** 对话列表的一行：与某个 AI 同事的单聊（`agent`）或一个群组（`group`）。 */
@Serializable
data class ConversationTarget(
    val type: String,
    /** 单聊为 AI 同事 ID，群组为项目空间 ID。 */
    val id: String,
    val name: String,
    val description: String = "",
    val avatarNames: List<String> = emptyList(),
    val lastMessage: LastMessage? = null,
    val lastActiveAt: String = "",
    /** 单聊：AI 同事当前是否可用；群组恒为 true。 */
    val available: Boolean = true,
    /** 已读位置之后他人发送的消息数，最多 100。 */
    val unreadCount: Int = 0,
    /** 群组已静音：未读弱化显示。 */
    val muted: Boolean = false,
    /** 群组里有 @ 我的未读提醒。 */
    val mentioned: Boolean = false,
) {
    val isAgent: Boolean get() = type == TYPE_AGENT
    val key: String get() = "$type:$id"

    companion object {
        const val TYPE_AGENT = "agent"
        const val TYPE_GROUP = "group"
    }
}

@Serializable
data class LastMessage(
    val role: String,
    val authorName: String = "",
    val text: String = "",
    val sentAt: String = "",
)

/** 与某个 AI 同事的单聊：会话分段（新到旧）与发送时续写的会话。 */
@Serializable
data class AgentConversation(
    val agent: AgentSummary,
    val items: List<ConversationSegment> = emptyList(),
    val nextCursor: String? = null,
    /** null：发送时开启新会话（首次对话或 AI 同事版本已变化）。 */
    val continueSessionId: String? = null,
)

@Serializable
data class AgentSummary(
    val id: String,
    val name: String,
    val description: String = "",
    val version: String = "",
    val available: Boolean = true,
)

/** 单聊里的一段会话；内容在该段最近一次执行的详情里（个人会话的执行详情含整段消息）。 */
@Serializable
data class ConversationSegment(
    val sessionId: String,
    val title: String = "",
    val createdAt: String = "",
    val lastActiveAt: String = "",
    val runCount: Int = 0,
    val latestRun: RunRef? = null,
)

@Serializable
data class RunRef(val id: String, val status: String = "")

/** 员工可见的 AI 同事（新建单聊时选择）。 */
@Serializable
data class WorkbenchAgent(
    val id: String,
    val name: String,
    val description: String = "",
    val welcomeMessage: String = "",
    val examplePrompts: List<String> = emptyList(),
)

/** 一次执行（Run）的详情。个人会话的详情带回整段多轮消息与各轮成果。 */
@Serializable
data class RunDetail(
    val id: String,
    val attemptId: String? = null,
    val status: String,
    val sessionId: String = "",
    val requestedBy: String = "",
    val messages: List<ChatMessage> = emptyList(),
    val steps: List<RunStep> = emptyList(),
    /** 整段会话各轮的成果；缺省时用本轮 `result.artifacts`。 */
    val threadArtifacts: List<Artifact>? = null,
    /** 多轮会话中各轮的执行状态（停止、失败的历史轮次在其问题下标出）。 */
    val threadRuns: List<ThreadRun>? = null,
    val result: RunResult = RunResult(),
    /** 已停止的执行：请求停止的员工姓名。 */
    val stoppedBy: String? = null,
) {
    val artifacts: List<Artifact> get() = threadArtifacts?.takeIf { it.isNotEmpty() } ?: result.artifacts
}

@Serializable
data class ChatMessage(
    val id: String,
    val role: String,
    val content: String = "",
    /** 输入预检拦截：消息未发送给模型。 */
    val notSentToModel: Boolean = false,
    val runId: String? = null,
    /** 用户消息附带的文件名。 */
    val attachments: List<String> = emptyList(),
) {
    val isUser: Boolean get() = role == "user"
}

@Serializable
data class RunStep(
    val id: String,
    val title: String = "",
    val detail: String = "",
    val status: String = "",
    val tool: String? = null,
)

/** 成果文件。下载地址：`/artifacts/{id}/versions/{version}/download`。 */
@Serializable
data class Artifact(
    val id: String,
    val name: String,
    val type: String = "",
    val version: Int = 1,
    val size: String = "",
    val runId: String = "",
)

@Serializable
data class ThreadRun(val runId: String, val status: String, val stoppedBy: String? = null)

@Serializable
data class RunResult(
    val artifacts: List<Artifact> = emptyList(),
    val error: RunError? = null,
    val pendingItems: List<PendingItem> = emptyList(),
)

@Serializable
data class RunError(
    val code: String = "",
    val message: String = "",
    val suggestion: String = "",
    val retryable: Boolean = true,
)

@Serializable
data class PendingItem(val kind: String = "")

@Serializable
data class CreatedSession(val id: String)

@Serializable
data class UploadedFile(val id: String, val name: String = "")

/** 运行事件（SSE `/runs/{id}/events` 的 data，字段为下划线命名）。 */
@Serializable
data class RunEvent(
    @SerialName("event_id") val eventId: String,
    @SerialName("run_id") val runId: String,
    @SerialName("attempt_id") val attemptId: String? = null,
    @SerialName("event_type") val type: String,
    @SerialName("display_message") val displayMessage: String? = null,
    @SerialName("safe_metadata") val metadata: JsonObject = JsonObject(emptyMap()),
) {
    fun metadataString(key: String): String? = (metadata[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    val isLate: Boolean get() = (metadata["late"] as? JsonPrimitive)?.content == "true"
}

/** Run 状态（与服务端一致）。 */
object RunStatus {
    const val QUEUED = "queued"
    const val RUNNING = "running"
    const val AWAITING_APPROVAL = "awaiting_approval"
    const val SUCCEEDED = "succeeded"
    const val FAILED = "failed"
    const val CANCELLED = "cancelled"

    fun isTerminal(status: String?): Boolean = status == SUCCEEDED || status == FAILED || status == CANCELLED

    fun isActive(status: String?): Boolean = status == QUEUED || status == RUNNING || status == AWAITING_APPROVAL
}
