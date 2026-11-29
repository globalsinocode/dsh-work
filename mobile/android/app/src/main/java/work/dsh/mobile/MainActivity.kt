package work.dsh.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import work.dsh.mobile.session.AppState
import work.dsh.mobile.session.SessionViewModel
import work.dsh.mobile.ui.ChangePasswordScreen
import work.dsh.mobile.ui.DshTheme
import work.dsh.mobile.ui.HomeScreen
import work.dsh.mobile.ui.LoginScreen
import work.dsh.mobile.ui.UpdateDialog

class MainActivity : ComponentActivity() {
    private val session: SessionViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            DshTheme {
                Surface(Modifier.fillMaxSize()) { App(session) }
            }
        }
    }
}

@Composable
private fun App(session: SessionViewModel) {
    val state by session.state.collectAsStateWithLifecycle()
    val busy by session.busy.collectAsStateWithLifecycle()
    val error by session.error.collectAsStateWithLifecycle()
    val update by session.updates.state.collectAsStateWithLifecycle()
    // 正式包启动和回到前台时自动检查更新（至少间隔 6 小时）；测试包只在“我”页面手动检查。
    LifecycleEventEffect(Lifecycle.Event.ON_START) {
        if (!BuildConfig.DEBUG) session.updates.checkIfDue()
    }
    UpdateDialog(update, onDownload = session.updates::download, onDismiss = session.updates::dismiss)
    when (val current = state) {
        AppState.Checking -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        is AppState.LoggedOut -> LoginScreen(
            defaultServer = session.server.toString(),
            notice = current.notice,
            error = error,
            busy = busy,
            onLogin = session::login,
        )
        AppState.MustChangePassword -> ChangePasswordScreen(
            error = error,
            busy = busy,
            onSubmit = session::changePassword,
            onCancel = session::logout,
        )
        is AppState.LoggedIn -> HomeScreen(
            user = current.user,
            server = session.server,
            api = session.api,
            diagnostics = session.diagnostics,
            conversationCache = session.conversationCacheFile(current.user.id),
            onLogout = session::logout,
            onCheckUpdate = session.updates::checkNow,
            onAuthExpired = session::onAuthExpired,
            onPasswordChangeRequired = session::onPasswordChangeRequired,
        )
    }
}
