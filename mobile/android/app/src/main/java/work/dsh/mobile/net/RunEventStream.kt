package work.dsh.mobile.net

import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import okhttp3.Request
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.io.IOException

/**
 * 一次运行事件流连接（SSE `GET /runs/{id}/events`）。
 *
 * 服务端按 `Last-Event-ID` 从断点之后续传；不带时从头重放本次执行的全部事件。Run 结束后服务端主动关闭连接，
 * Flow 随之正常结束；网络断开时 Flow 以 [IOException] 结束，由调用方决定是否续传（见 chat/ChatController 的 trackRun）。
 */
class RunEventStream(private val api: DshApi) : RunEvents {

    override fun connect(runId: String, lastEventId: String?): Flow<RunEvent> = callbackFlow {
        val request = Request.Builder()
            .url(api.runEventsUrl(runId))
            .header("Accept", "text/event-stream")
            .apply { if (lastEventId != null) header("Last-Event-ID", lastEventId) }
            .build()
        val listener = object : EventSourceListener() {
            override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                val event = parse(data) ?: return
                trySend(event)
            }

            override fun onClosed(eventSource: EventSource) {
                close()
            }

            override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                val failure = when {
                    response != null && !response.isSuccessful ->
                        ApiException(response.code, "http_${response.code}", "实时进度连接被拒绝（${response.code}）")
                    t is IOException -> t
                    else -> IOException("实时进度连接中断", t)
                }
                close(failure)
            }
        }
        val source = EventSources.createFactory(api.streamClient).newEventSource(request, listener)
        awaitClose { source.cancel() }
    }

    companion object {
        /** 解析一条事件；格式不对的事件跳过（与网页相同）。 */
        fun parse(data: String): RunEvent? = runCatching { DshApi.json.decodeFromString(RunEvent.serializer(), data) }.getOrNull()
    }
}
