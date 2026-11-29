package work.dsh.mobile.net

/** 单聊页用到的接口（[DshApi] 实现；单元测试用假实现）。 */
interface ChatBackend {
    suspend fun agentConversation(agentId: String, cursor: String?): AgentConversation
    suspend fun run(runId: String): RunDetail
    suspend fun createSession(title: String, agentId: String): CreatedSession
    suspend fun deleteSession(sessionId: String)
    suspend fun startRun(sessionId: String, prompt: String, idempotencyKey: String, fileIds: List<String>): RunDetail
    suspend fun uploadSessionFile(sessionId: String, file: UploadSource): UploadedFile
    suspend fun deleteSessionFile(sessionId: String, fileId: String)
    suspend fun cancelRun(runId: String): RunDetail
    suspend fun retryRun(runId: String): RunDetail
}

/** 对话列表页用到的接口（[DshApi] 实现；单元测试用假实现）。 */
interface ConversationBackend {
    suspend fun conversationTargets(query: String?, cursor: String?): Page<ConversationTarget>
    suspend fun markConversationRead(type: String, id: String, upTo: String?)
    suspend fun agents(): List<WorkbenchAgent>
    suspend fun notificationUnreadCount(): Int
}

/** 运行事件流（[RunEventStream] 实现；单元测试用假实现）。 */
fun interface RunEvents {
    fun connect(runId: String, lastEventId: String?): kotlinx.coroutines.flow.Flow<RunEvent>
}
