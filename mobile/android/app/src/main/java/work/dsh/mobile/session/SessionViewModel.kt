package work.dsh.mobile.session

import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.HttpUrl
import work.dsh.mobile.BuildConfig
import work.dsh.mobile.DshApplication
import work.dsh.mobile.diag.DiagnosticLog
import work.dsh.mobile.net.ApiException
import work.dsh.mobile.net.AuthListener
import work.dsh.mobile.net.CookieStore
import work.dsh.mobile.net.DshApi
import work.dsh.mobile.net.SessionUser
import work.dsh.mobile.net.SharedCookieJar
import work.dsh.mobile.net.WebViewCookieStore
import work.dsh.mobile.update.HttpUpdateSource
import work.dsh.mobile.update.UpdateController
import java.io.IOException

sealed interface AppState {
    data object Checking : AppState
    data class LoggedOut(val notice: String? = null) : AppState
    data object MustChangePassword : AppState
    data class LoggedIn(val user: SessionUser) : AppState
}

/**
 * App 的登录状态。原生是唯一的登录入口：WebView 遇到会话失效或需要改密时经桥回到这里。
 */
class SessionViewModel(application: Application) : AndroidViewModel(application) {
    private val preferences = application.getSharedPreferences("dsh-work", Context.MODE_PRIVATE)
    private val cookies: CookieStore = WebViewCookieStore()
    private val device = DeviceIdentity.load(preferences)
    val diagnostics: DiagnosticLog = (application as DshApplication).diagnostics

    /** 任何接口遇到会话失效或需要改密时回到原生登录（WebView 经桥报告的情况走同样的出口）。 */
    private val authListener = object : AuthListener {
        override fun onAuthExpired() {
            viewModelScope.launch { this@SessionViewModel.onAuthExpired() }
        }

        override fun onPasswordChangeRequired() {
            viewModelScope.launch { this@SessionViewModel.onPasswordChangeRequired() }
        }
    }

    private val _state = MutableStateFlow<AppState>(AppState.Checking)
    val state: StateFlow<AppState> = _state.asStateFlow()

    private val _busy = MutableStateFlow(false)
    val busy: StateFlow<Boolean> = _busy.asStateFlow()

    private val _error = MutableStateFlow<String?>(null)
    val error: StateFlow<String?> = _error.asStateFlow()

    var server: HttpUrl = ServerAddress.parse(preferences.getString("server", null) ?: BuildConfig.DEFAULT_BASE_URL, BuildConfig.DEBUG)
        ?: ServerAddress.parse("https://m.example.com:4174")!!
        private set

    /** 当前服务器的接口；更换服务器时重建。 */
    var api = createApi()
        private set

    private fun createApi() = DshApi(server, SharedCookieJar(cookies), authListener = authListener).also {
        it.onFailure = { method, path, status, code -> diagnostics.log("api", "$method $path -> $status $code") }
    }

    /** 应用内更新：始终问当前填写的服务器（登录前也能检查，强制更新时不登录也能升级）。 */
    val updates = UpdateController(
        currentVersionCode = BuildConfig.VERSION_CODE,
        cacheDir = application.cacheDir,
        scope = viewModelScope,
        source = { HttpUpdateSource(server) },
    )

    init {
        refresh()
    }

    /** 启动或回到前台时核对会话。 */
    fun refresh() {
        viewModelScope.launch {
            _state.value = try {
                AppState.LoggedIn(api.session())
            } catch (error: ApiException) {
                when (error.code) {
                    "password_change_required" -> AppState.MustChangePassword
                    else -> if (error.status == 401) AppState.LoggedOut() else AppState.LoggedOut(error.message)
                }
            } catch (error: IOException) {
                AppState.LoggedOut("无法连接服务器：${error.message ?: "网络错误"}")
            }
        }
    }

    fun login(serverInput: String, username: String, password: String) = perform {
        val address = ServerAddress.parse(serverInput, BuildConfig.DEBUG) ?: throw ApiException(
            0,
            "invalid_server",
            if (BuildConfig.DEBUG) "服务器地址必须是 https:// 开头的地址（测试包也可用 http://localhost、10.0.2.2）" else "服务器地址必须是 https:// 开头的地址",
        )
        if (address != server) {
            server = address
            preferences.edit().putString("server", address.toString()).apply()
            cookies.clear()
            api = createApi()
        }
        val result = api.login(username.trim(), password, device)
        diagnostics.log("session", if (result.mustChangePassword) "登录成功，需要改密" else "登录成功")
        _state.value = if (result.mustChangePassword) AppState.MustChangePassword else AppState.LoggedIn(api.session())
    }

    fun changePassword(currentPassword: String, newPassword: String) = perform {
        api.changePassword(currentPassword, newPassword)
        _state.value = AppState.LoggedIn(api.session())
    }

    fun logout() = perform {
        runCatching { api.logout() }
        cookies.clear()
        clearUserCache()
        diagnostics.log("session", "本机退出")
        _state.value = AppState.LoggedOut()
    }

    /** 会话失效（接口 401 或 WebView 报告）。 */
    fun onAuthExpired() {
        if (_state.value !is AppState.LoggedIn) return
        cookies.clear()
        diagnostics.log("session", "会话失效，回到登录页")
        _state.value = AppState.LoggedOut("登录已失效，请重新登录")
    }

    /** 需要先修改初始密码（接口或 WebView 报告）。 */
    fun onPasswordChangeRequired() {
        if (_state.value !is AppState.LoggedIn) return
        _state.value = AppState.MustChangePassword
    }

    /** 本机缓存的对话列表（按账号分文件）。 */
    fun conversationCacheFile(userId: String): java.io.File =
        java.io.File(getApplication<Application>().filesDir, "cache/conversations-${userId.hashCode().toUInt().toString(16)}.json")

    /** 退出登录时删除本机缓存的对话列表。 */
    private fun clearUserCache() {
        java.io.File(getApplication<Application>().filesDir, "cache").deleteRecursively()
    }

    fun clearError() {
        _error.value = null
    }

    private fun perform(block: suspend () -> Unit) {
        if (_busy.value) return
        viewModelScope.launch {
            _busy.value = true
            _error.value = null
            try {
                block()
            } catch (error: ApiException) {
                _error.value = error.message
            } catch (error: IOException) {
                _error.value = "无法连接服务器：${error.message ?: "网络错误"}"
            } finally {
                _busy.value = false
            }
        }
    }
}
