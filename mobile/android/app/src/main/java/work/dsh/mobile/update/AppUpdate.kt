package work.dsh.mobile.update

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.coroutines.cancellation.CancellationException

/**
 * 应用内更新（docs/design/android-distribution.md）：服务端 `/auth/workbench/mobile-app/android` 给出最新版本，
 * 有新版时提示员工下载；APK 下载到 App 缓存目录并校验 SHA-256，再交给系统安装器。签名不同的包系统会拒绝安装。
 */
@Serializable
data class AndroidRelease(
    val available: Boolean = false,
    val versionCode: Int = 0,
    val versionName: String = "",
    val minSupportedVersionCode: Int = 0,
    val releaseNotes: String = "",
    val size: Long = 0,
    val sha256: String = "",
    val downloadPath: String = "",
)

/** 取最新版本、下载安装包（[HttpUpdateSource] 实现；单元测试用假实现）。 */
interface UpdateSource {
    /** 服务端没有可用版本时返回 null。 */
    suspend fun latest(): AndroidRelease?

    /** 下载到 [target]，校验大小和 SHA-256；不符时抛 [IOException] 且不留下文件。 */
    suspend fun download(release: AndroidRelease, target: File, onProgress: (downloaded: Long, total: Long) -> Unit)
}

class HttpUpdateSource(
    private val server: HttpUrl,
    client: OkHttpClient = OkHttpClient(),
) : UpdateSource {
    private val http = client.newBuilder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    override suspend fun latest(): AndroidRelease? = withContext(Dispatchers.IO) {
        val url = server.resolve(LATEST_PATH) ?: error("无效地址")
        http.newCall(Request.Builder().url(url).get().build()).execute().use { response ->
            // 旧版服务端没有这个接口：当作没有新版本。
            if (response.code == 404) return@use null
            if (!response.isSuccessful) throw IOException("检查更新失败（HTTP ${response.code}）")
            val release = json.decodeFromString(AndroidRelease.serializer(), response.body?.string().orEmpty())
            release.takeIf {
                it.available && it.versionCode > 0 && it.size > 0 && SHA256.matches(it.sha256) &&
                    it.downloadPath.startsWith("/") && !it.downloadPath.startsWith("//")
            }
        }
    }

    override suspend fun download(release: AndroidRelease, target: File, onProgress: (Long, Long) -> Unit): Unit = withContext(Dispatchers.IO) {
        // 只从当前服务器下载（downloadPath 是站内路径）。
        val url = server.resolve(release.downloadPath)?.takeIf { it.host == server.host && it.port == server.port }
            ?: throw IOException("下载地址无效")
        target.parentFile?.mkdirs()
        val partial = File(target.parentFile, "${target.name}.partial")
        try {
            http.newBuilder().readTimeout(60, TimeUnit.SECONDS).build()
                .newCall(Request.Builder().url(url).get().build()).execute().use { response ->
                    if (!response.isSuccessful) throw IOException("下载失败（HTTP ${response.code}）")
                    val body = response.body ?: throw IOException("下载失败")
                    val digest = MessageDigest.getInstance("SHA-256")
                    var downloaded = 0L
                    body.byteStream().use { input ->
                        partial.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            while (true) {
                                val read = input.read(buffer)
                                if (read < 0) break
                                downloaded += read
                                if (downloaded > release.size) throw IOException("安装包大小不对")
                                digest.update(buffer, 0, read)
                                output.write(buffer, 0, read)
                                onProgress(downloaded, release.size)
                            }
                        }
                    }
                    if (downloaded != release.size) throw IOException("安装包没有下载完整")
                    val hex = digest.digest().joinToString("") { "%02x".format(it) }
                    if (hex != release.sha256) throw IOException("安装包校验失败")
                }
            if (!partial.renameTo(target)) throw IOException("无法保存安装包")
            Unit
        } finally {
            partial.delete()
        }
    }

    companion object {
        const val LATEST_PATH = "/auth/workbench/mobile-app/android"
        private val SHA256 = Regex("^[0-9a-f]{64}$")
        private val json = Json { ignoreUnknownKeys = true }
    }
}

sealed interface UpdateState {
    data object Idle : UpdateState

    /** 手动检查中（自动检查不显示）。 */
    data object Checking : UpdateState

    /** 手动检查的结果：已是最新。 */
    data object UpToDate : UpdateState

    data class Available(val release: AndroidRelease, val required: Boolean) : UpdateState

    data class Downloading(val release: AndroidRelease, val required: Boolean, val downloaded: Long, val total: Long) : UpdateState

    data class Ready(val release: AndroidRelease, val required: Boolean, val apk: File) : UpdateState

    data class Failed(val release: AndroidRelease?, val required: Boolean, val message: String) : UpdateState
}

/**
 * 检查与下载更新的状态。自动检查（启动、回到前台，至少间隔 [autoInterval]）失败时不打扰；
 * 员工选“以后再说”的版本在本次运行中不再自动提示。强制更新（当前版本低于 minSupportedVersionCode）不能关闭。
 */
class UpdateController(
    private val currentVersionCode: Int,
    private val cacheDir: File,
    private val scope: CoroutineScope,
    private val source: () -> UpdateSource,
    private val clock: () -> Long = System::currentTimeMillis,
    private val autoInterval: Long = 6 * 60 * 60 * 1000L,
) {
    private val _state = MutableStateFlow<UpdateState>(UpdateState.Idle)
    val state: StateFlow<UpdateState> = _state.asStateFlow()

    private var lastAutoCheck = Long.MIN_VALUE
    private var dismissedVersionCode = 0
    private var job: Job? = null

    private val updatesDir get() = File(cacheDir, "updates")

    /** 启动或回到前台时调用：距上次自动检查不到 [autoInterval] 时跳过。 */
    fun checkIfDue() {
        val now = clock()
        if (lastAutoCheck != Long.MIN_VALUE && now - lastAutoCheck < autoInterval) return
        if (_state.value != UpdateState.Idle) return
        lastAutoCheck = now
        check(manual = false)
    }

    /** “我”页面的“检查更新”。 */
    fun checkNow() {
        if (_state.value is UpdateState.Downloading) return
        check(manual = true)
    }

    private fun check(manual: Boolean) {
        job?.cancel()
        if (manual) _state.value = UpdateState.Checking
        job = scope.launch {
            val release = try {
                source().latest()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                _state.value = if (manual) UpdateState.Failed(null, false, "检查更新失败：${error.message ?: "网络错误"}") else UpdateState.Idle
                return@launch
            }
            if (release == null || release.versionCode <= currentVersionCode) {
                cleanUp(null)
                _state.value = if (manual) UpdateState.UpToDate else UpdateState.Idle
                return@launch
            }
            val required = release.minSupportedVersionCode > currentVersionCode
            if (!manual && !required && release.versionCode == dismissedVersionCode) {
                _state.value = UpdateState.Idle
                return@launch
            }
            // 缓存里的包只在校验通过后才改成正式文件名，大小一致即可复用。
            val cached = apkFile(release)
            _state.value = if (cached.isFile && cached.length() == release.size) UpdateState.Ready(release, required, cached)
            else UpdateState.Available(release, required)
        }
    }

    fun download() {
        val (release, required) = when (val current = _state.value) {
            is UpdateState.Available -> current.release to current.required
            is UpdateState.Failed -> (current.release ?: return) to current.required
            else -> return
        }
        job?.cancel()
        _state.value = UpdateState.Downloading(release, required, 0, release.size)
        job = scope.launch {
            val target = apkFile(release)
            try {
                cleanUp(target)
                var lastReported = -1L
                source().download(release, target) { downloaded, total ->
                    // 每 1% 更新一次界面。
                    val step = (total / 100).coerceAtLeast(1)
                    if (downloaded / step != lastReported) {
                        lastReported = downloaded / step
                        _state.value = UpdateState.Downloading(release, required, downloaded, total)
                    }
                }
                _state.value = UpdateState.Ready(release, required, target)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                target.delete()
                _state.value = UpdateState.Failed(release, required, "下载失败：${error.message ?: "网络错误"}")
            }
        }
    }

    /** 关闭提示；强制更新不能关闭。 */
    fun dismiss() {
        val required = when (val current = _state.value) {
            is UpdateState.Available -> current.required
            is UpdateState.Downloading -> current.required
            is UpdateState.Ready -> current.required
            is UpdateState.Failed -> current.required
            else -> false
        }
        if (required) return
        when (val current = _state.value) {
            is UpdateState.Available -> dismissedVersionCode = current.release.versionCode
            is UpdateState.Ready -> dismissedVersionCode = current.release.versionCode
            is UpdateState.Downloading -> {
                dismissedVersionCode = current.release.versionCode
                job?.cancel()
            }
            UpdateState.Checking -> job?.cancel()
            else -> Unit
        }
        _state.value = UpdateState.Idle
    }

    private fun apkFile(release: AndroidRelease) = File(updatesDir, "dsh-work-${release.versionCode}.apk")

    /** 删掉其他版本的安装包（装好新版后旧包没有用处）。 */
    private fun cleanUp(keep: File?) {
        updatesDir.listFiles()?.filter { it != keep }?.forEach { it.delete() }
    }
}
