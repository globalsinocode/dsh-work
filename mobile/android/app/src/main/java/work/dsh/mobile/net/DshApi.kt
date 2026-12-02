package work.dsh.mobile.net

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.HttpUrl
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import okio.source
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.TimeUnit

/** 服务端返回的错误（`{ error: { code, message } }`）。网络错误是普通的 [IOException]。 */
class ApiException(val status: Int, val code: String, message: String) : IOException(message)

@Serializable
data class MobileLoginResult(val mustChangePassword: Boolean, val expiresInSeconds: Long)

@Serializable
data class SessionUser(
    val id: String,
    val name: String,
    val department: String = "",
    val title: String = "",
)

data class DeviceInfo(val id: String, val name: String)

/** 要上传的文件：按需打开读取，失败重试时可以再次打开。 */
class UploadSource(val name: String, val mimeType: String, val size: Long, val open: () -> InputStream)

/** 会话失效与需要改密的统一出口：任何接口遇到时都交给登录状态处理（原生是唯一登录入口）。 */
interface AuthListener {
    fun onAuthExpired()
    fun onPasswordChangeRequired()
}

/**
 * 员工端接口。路径与字段以服务端路由和集成测试为准（server/src/http/local-auth-routes.ts、
 * server/src/http/workbench/ 下的各个 routes 文件）；员工端 apps/workbench-web/src/api/client.ts 是同一组接口的网页调用方。
 */
class DshApi(
    private val baseUrl: HttpUrl,
    cookieJar: SharedCookieJar,
    client: OkHttpClient = OkHttpClient(),
    private val authListener: AuthListener? = null,
) : ChatBackend, ConversationBackend {
    private val http = client.newBuilder()
        .cookieJar(cookieJar)
        .addInterceptor(OriginInterceptor(originOf(baseUrl)))
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .build()

    /** 运行事件流用的客户端：服务端每 15 秒发心跳，读超时放宽到 45 秒，断开后由调用方续传。 */
    val streamClient: OkHttpClient = http.newBuilder().readTimeout(45, TimeUnit.SECONDS).build()

    // ---- 登录 ----

    suspend fun login(username: String, password: String, device: DeviceInfo): MobileLoginResult {
        val body = jsonBody(
            mapOf(
                "username" to username,
                "password" to password,
                "deviceId" to device.id,
                "deviceName" to device.name,
            ),
        )
        return call(post("/auth/workbench/mobile/login", body), notifyAuth = false) { json.decodeFromString<MobileLoginResult>(it) }
    }

    /** 当前登录用户；401 表示会话失效，403 `password_change_required` 表示需要先改密。 */
    suspend fun session(): SessionUser = call(get(api("/session")), notifyAuth = false) {
        val data = json.parseToJsonElement(it).jsonObject.getValue("data").jsonObject
        json.decodeFromJsonElement(SessionUser.serializer(), data.getValue("user"))
    }

    /** 修改密码；成功后服务端为本机换发新的 App 会话。 */
    suspend fun changePassword(currentPassword: String, newPassword: String) {
        call(post("/auth/workbench/password", jsonBody(mapOf("currentPassword" to currentPassword, "newPassword" to newPassword))), notifyAuth = false) {}
    }

    /** App 内退出只撤销本机会话。 */
    suspend fun logout() {
        call(post("/auth/workbench/logout", jsonBody(emptyMap())), notifyAuth = false) {}
    }

    // ---- 对话列表 ----

    /** 对话列表（单聊按 AI 同事聚合 + 群组），按最近活动排序，服务端分页与搜索。 */
    override suspend fun conversationTargets(query: String?, cursor: String?): Page<ConversationTarget> {
        val url = apiUrl("/me/conversation-targets").newBuilder()
            .apply { if (!query.isNullOrBlank()) addQueryParameter("query", query.trim()) }
            .apply { if (cursor != null) addQueryParameter("cursor", cursor) }
            .build()
        return data(get(url), Page.serializer(ConversationTarget.serializer()))
    }

    /** 本人在对话对象上的已读位置前进到 [upTo]（ISO 时间；缺省为当前时间），只进不退。 */
    override suspend fun markConversationRead(type: String, id: String, upTo: String?) {
        val body = buildJsonObject { if (!upTo.isNullOrBlank()) put("upTo", upTo) }
        call(post(api("/me/conversation-targets/${seg(type)}/${seg(id)}/read"), jsonBody(body))) {}
    }

    /** 员工可见的 AI 同事。 */
    override suspend fun agents(): List<WorkbenchAgent> = data(get(api("/agents")), ListSerializer(WorkbenchAgent.serializer()))

    /** 站内通知未读数（底部“通知”标签的角标）。 */
    override suspend fun notificationUnreadCount(): Int = data(get(api("/me/notifications/unread-count")), UnreadCount.serializer()).unread

    // ---- 单聊 ----

    /** 与某个 AI 同事的单聊分段（新到旧）。 */
    override suspend fun agentConversation(agentId: String, cursor: String?): AgentConversation {
        val url = apiUrl("/me/conversation-targets/agent/${seg(agentId)}/sessions").newBuilder()
            .apply { if (cursor != null) addQueryParameter("cursor", cursor) }
            .build()
        return data(get(url), AgentConversation.serializer())
    }

    override suspend fun run(runId: String): RunDetail = data(get(api("/runs/${seg(runId)}")), RunDetail.serializer())

    /** 开启新会话（固定 AI 同事当前版本）。标题取首条提问。 */
    override suspend fun createSession(title: String, agentId: String): CreatedSession {
        val body = buildJsonObject {
            put("title", title)
            put("agentId", agentId)
        }
        return data(post(api("/sessions"), jsonBody(body)), CreatedSession.serializer())
    }

    /** 删除（归档）会话：新会话的首条提问被拦截时清理空会话。 */
    override suspend fun deleteSession(sessionId: String) {
        call(Request.Builder().url(apiUrl("/sessions/${seg(sessionId)}")).delete().build()) {}
    }

    /**
     * 在会话中发起一次执行。[idempotencyKey] 由调用方为“这一次发送”生成一次，网络失败后重发沿用同一个，
     * 服务端据此返回同一个 Run，不会重复执行。
     */
    override suspend fun startRun(sessionId: String, prompt: String, idempotencyKey: String, fileIds: List<String>): RunDetail {
        val body = buildJsonObject {
            put("prompt", prompt)
            put("idempotencyKey", idempotencyKey)
            putJsonArray("fileIds") { fileIds.forEach { add(JsonPrimitive(it)) } }
        }
        return data(post(api("/sessions/${seg(sessionId)}/runs"), jsonBody(body)), RunDetail.serializer())
    }

    /** 上传会话附件：请求体是文件原始内容，文件名经 `X-File-Name`（encodeURIComponent 编码）。单个最大 20 MB。 */
    override suspend fun uploadSessionFile(sessionId: String, file: UploadSource): UploadedFile {
        val request = Request.Builder()
            .url(apiUrl("/sessions/${seg(sessionId)}/files"))
            .header("X-File-Name", encodeUriComponent(file.name))
            .post(StreamingBody(file.mimeType.toMediaTypeOrNull() ?: octetStream, file.size, file.open))
            .build()
        return data(request, UploadedFile.serializer())
    }

    /** 执行没有发起时清理已上传、尚未被引用的附件。 */
    override suspend fun deleteSessionFile(sessionId: String, fileId: String) {
        call(Request.Builder().url(apiUrl("/sessions/${seg(sessionId)}/files/${seg(fileId)}")).delete().build()) {}
    }

    override suspend fun cancelRun(runId: String): RunDetail = data(post(api("/runs/${seg(runId)}/cancel"), jsonBody(emptyMap())), RunDetail.serializer())

    override suspend fun retryRun(runId: String): RunDetail = data(post(api("/runs/${seg(runId)}/retry"), jsonBody(emptyMap())), RunDetail.serializer())

    fun runEventsUrl(runId: String): HttpUrl = apiUrl("/runs/${seg(runId)}/events")

    /**
     * 下载成果文件：[write] 在 IO 线程上读取响应体（不整体读入内存）。返回 [write] 的结果。
     */
    suspend fun <T> downloadArtifact(artifact: Artifact, write: (input: InputStream, mimeType: String) -> T): T = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(apiUrl("/artifacts/${seg(artifact.id)}/versions/${artifact.version}/download"))
            .header("Accept", "application/octet-stream")
            .get()
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw toApiException(response, response.body?.string().orEmpty(), notifyAuth = true)
            val body = response.body ?: throw IOException("下载内容为空")
            val type = body.contentType()?.let { "${it.type}/${it.subtype}" } ?: "application/octet-stream"
            body.byteStream().use { write(it, type) }
        }
    }

    /** 所有接口的出错日志都经过这里：只记方法、路径（不含查询参数）、状态码与错误码，不记请求内容。 */
    var onFailure: ((method: String, path: String, status: Int, code: String) -> Unit)? = null

    // ---- 内部 ----

    private fun api(path: String) = apiUrl(path)

    private fun apiUrl(path: String): HttpUrl = url("$API_BASE$path")

    private fun url(path: String): HttpUrl = baseUrl.resolve(path) ?: error("无效地址：$path")

    private fun get(url: HttpUrl) = Request.Builder().url(url).get().build()

    private fun post(path: String, body: RequestBody) = Request.Builder().url(url(path)).post(body).build()

    private fun post(url: HttpUrl, body: RequestBody) = Request.Builder().url(url).post(body).build()

    /** 读取信封 `{ data }` 里的数据。 */
    private suspend fun <T> data(request: Request, deserializer: DeserializationStrategy<T>): T = call(request) { text ->
        val element = json.parseToJsonElement(text).jsonObject["data"] ?: throw IOException("响应缺少 data")
        json.decodeFromJsonElement(deserializer, element)
    }

    private suspend fun <T> call(request: Request, notifyAuth: Boolean = true, parse: (String) -> T): T = withContext(Dispatchers.IO) {
        try {
            http.newCall(request.newBuilder().header("Accept", "application/json").build()).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) throw toApiException(response, text, notifyAuth)
                parse(text)
            }
        } catch (error: ApiException) {
            onFailure?.invoke(request.method, request.url.encodedPath, error.status, error.code)
            throw error
        } catch (error: IOException) {
            onFailure?.invoke(request.method, request.url.encodedPath, 0, error.javaClass.simpleName)
            throw error
        } catch (error: kotlinx.serialization.SerializationException) {
            onFailure?.invoke(request.method, request.url.encodedPath, -1, "bad_response")
            throw IOException("服务器返回的数据无法识别", error)
        }
    }

    private fun toApiException(response: Response, text: String, notifyAuth: Boolean): ApiException {
        val error = runCatching { json.parseToJsonElement(text).jsonObject["error"] as? JsonObject }.getOrNull()
        val code = error?.get("code")?.jsonPrimitive?.content ?: "http_${response.code}"
        val message = error?.get("message")?.jsonPrimitive?.content ?: "请求失败（${response.code}）"
        if (notifyAuth) {
            if (response.code == 401) authListener?.onAuthExpired()
            if (code == "password_change_required") authListener?.onPasswordChangeRequired()
        }
        return ApiException(response.code, code, message)
    }

    @Serializable
    private data class UnreadCount(val unread: Int = 0)

    /** 流式请求体：上传时边读边发，不把整个文件读进内存。 */
    private class StreamingBody(
        private val type: MediaType,
        private val length: Long,
        private val open: () -> InputStream,
    ) : RequestBody() {
        override fun contentType() = type
        override fun contentLength() = if (length >= 0) length else -1
        override fun writeTo(sink: BufferedSink) {
            open().source().use { sink.writeAll(it) }
        }
    }

    companion object {
        const val API_BASE = "/api/workbench/v1"

        /** 解析时忽略服务端新增字段；字段为 null 时取模型里的默认值。 */
        val json = Json {
            ignoreUnknownKeys = true
            coerceInputValues = true
            explicitNulls = false
        }
        private val jsonType = "application/json; charset=utf-8".toMediaType()
        private val octetStream = "application/octet-stream".toMediaType()

        private fun jsonBody(values: Map<String, String>): RequestBody =
            json.encodeToString(values).toRequestBody(jsonType)

        private fun jsonBody(value: JsonElement): RequestBody = value.toString().toRequestBody(jsonType)

        /** 路径片段编码（与网页的 encodeURIComponent 一致）。 */
        private fun seg(value: String) = encodeUriComponent(value)

        /** `scheme://host[:port]`，与浏览器发出的 Origin 相同（默认端口省略）。 */
        fun originOf(url: HttpUrl): String {
            val defaultPort = HttpUrl.defaultPort(url.scheme)
            return if (url.port == defaultPort) "${url.scheme}://${url.host}" else "${url.scheme}://${url.host}:${url.port}"
        }

        /** 与 JavaScript `encodeURIComponent` 相同：UTF-8 编码，只保留 `A-Z a-z 0-9 - _ . ! ~ * ' ( )`。 */
        fun encodeUriComponent(value: String): String {
            val out = StringBuilder()
            for (byte in value.toByteArray(Charsets.UTF_8)) {
                val c = byte.toInt() and 0xFF
                val ch = c.toChar()
                if (ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch in "-_.!~*'()") out.append(ch)
                else out.append('%').append(HEX[c shr 4]).append(HEX[c and 0x0F])
            }
            return out.toString()
        }

        private const val HEX = "0123456789ABCDEF"
    }
}
