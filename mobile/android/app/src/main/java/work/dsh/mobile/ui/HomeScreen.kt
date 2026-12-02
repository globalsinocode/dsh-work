package work.dsh.mobile.ui

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Face
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Person
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import okhttp3.HttpUrl
import work.dsh.mobile.BuildConfig
import work.dsh.mobile.chat.ConversationListController
import work.dsh.mobile.chat.FileConversationCache
import work.dsh.mobile.diag.DiagnosticLog
import work.dsh.mobile.net.ConversationTarget
import work.dsh.mobile.net.DshApi
import work.dsh.mobile.net.SessionUser
import work.dsh.mobile.ui.chat.ChatScreen
import work.dsh.mobile.ui.chat.ConversationListScreen
import work.dsh.mobile.web.FileSaver
import work.dsh.mobile.web.WorkbenchWebView
import java.io.File

/**
 * 底部导航（移动端方案 v0.1）：“对话”是原生页面；“群组”“通知”是 WebView 里的员工端协作模式页面；“我”是原生页面。
 * 没有系统推送（一期不做），“通知”标签的角标在 App 可见时每分钟刷新。
 */
enum class HomeTab(val label: String, val path: String?, val icon: ImageVector) {
    Chats("对话", null, Icons.AutoMirrored.Filled.List),
    Groups("群组", "/c/groups", Icons.Filled.Face),
    Notifications("通知", "/c/notifications", Icons.Filled.Notifications),
    Me("我", null, Icons.Filled.Person),
}

/** 盖在底部导航之上的页面：原生单聊，或 WebView 里的群组页。按返回逐层关闭。 */
sealed interface Overlay {
    val key: String

    data class AgentChat(val agentId: String, val title: String, val sessionId: String?) : Overlay {
        override val key get() = "agent:$agentId"
    }

    data class Group(val workspaceId: String) : Overlay {
        override val key get() = "group:$workspaceId"
    }
}

@Composable
fun HomeScreen(
    user: SessionUser,
    server: HttpUrl,
    api: DshApi,
    diagnostics: DiagnosticLog,
    conversationCache: File,
    onLogout: () -> Unit,
    onCheckUpdate: () -> Unit,
    onAuthExpired: () -> Unit,
    onPasswordChangeRequired: () -> Unit,
) {
    val context = LocalContext.current
    val origin = remember(server) { DshApi.originOf(server) }
    var tab by rememberSaveable { mutableStateOf(HomeTab.Chats) }
    val overlays = remember(server, user.id) { mutableStateListOf<Overlay>() }
    val canGoBack = remember { mutableStateMapOf<String, Boolean>() }
    var pendingFiles by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }

    val scope = rememberCoroutineScope()
    val list = remember(api, user.id) { ConversationListController(api, FileConversationCache(conversationCache), scope) }
    LaunchedEffect(list) { list.start() }
    LifecycleEventEffect(Lifecycle.Event.ON_START) {
        list.refresh()
        list.startPolling()
    }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { list.stopPolling() }
    val listState by list.state.collectAsStateWithLifecycle()

    val chooser = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        pendingFiles?.onReceiveValue(selectedUris(result.resultCode, result.data))
        pendingFiles = null
    }

    fun openAgentChat(agentId: String, title: String, sessionId: String?) {
        // 已经打开的同一个单聊提到最上层，不重复叠加。
        overlays.removeAll { it is Overlay.AgentChat && it.agentId == agentId }
        overlays += Overlay.AgentChat(agentId, title, sessionId)
    }

    fun openTarget(target: ConversationTarget) {
        list.markRead(target)
        if (target.isAgent) openAgentChat(target.id, target.name, null)
        else {
            overlays.removeAll { it is Overlay.Group && it.workspaceId == target.id }
            overlays += Overlay.Group(target.id)
        }
    }

    fun showChatList() {
        overlays.clear()
        tab = HomeTab.Chats
        list.refresh()
    }

    // 回调对象里的同名方法会遮住外层参数，先取别名。
    val authExpired = onAuthExpired
    val passwordChangeRequired = onPasswordChangeRequired
    val backStates = canGoBack
    val webViews = remember(server) { mutableMapOf<String, WorkbenchWebView>() }
    DisposableEffect(webViews) {
        onDispose { webViews.values.forEach { it.destroy() } }
    }

    fun webViewFor(key: String, path: String): WorkbenchWebView = webViews.getOrPut(key) {
        WorkbenchWebView(
            context,
            origin,
            object : WorkbenchWebView.Callbacks {
                override fun onAuthExpired() = authExpired()
                override fun onPasswordChangeRequired() = passwordChangeRequired()
                override fun onSaveFile(fileName: String, mimeType: String, base64: String) =
                    FileSaver.save(context, fileName, mimeType, base64)

                override fun onChooseFiles(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
                    pendingFiles?.onReceiveValue(null)
                    pendingFiles = callback
                    val intent = params.createIntent().apply {
                        if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                        }
                    }
                    return runCatching { chooser.launch(intent) }.onFailure {
                        pendingFiles = null
                        callback.onReceiveValue(null)
                    }.isSuccess
                }

                override fun onHistoryChanged(canGoBack: Boolean) {
                    backStates[key] = canGoBack
                }

                override fun onOpenAgentChat(agentId: String, sessionId: String?) = openAgentChat(agentId, "对话", sessionId)

                override fun onOpenChatList() = showChatList()
            },
        ).also { it.loadUrl(server.resolve(path).toString()) }
    }

    fun closeOverlay(overlay: Overlay) {
        overlays.remove(overlay)
        webViews.remove(overlay.key)?.destroy()
        canGoBack.remove(overlay.key)
        if (overlays.isEmpty()) list.refresh()
    }

    val top = overlays.lastOrNull()
    BackHandler(enabled = top != null) {
        val current = top ?: return@BackHandler
        if (current is Overlay.Group && canGoBack[current.key] == true) webViews[current.key]?.goBack()
        else closeOverlay(current)
    }
    val tabKey = "tab:${tab.name}"
    BackHandler(enabled = top == null && (canGoBack[tabKey] == true || tab != HomeTab.Chats)) {
        if (canGoBack[tabKey] == true) webViews[tabKey]?.goBack() else tab = HomeTab.Chats
    }

    when (top) {
        is Overlay.AgentChat -> key(top.key) {
            ChatScreen(
                agentId = top.agentId,
                focusSessionId = top.sessionId,
                initialTitle = top.title,
                api = api,
                onBack = { closeOverlay(top) },
                onConversationChanged = list::refresh,
            )
        }
        is Overlay.Group -> key(top.key) {
            val view = webViewFor(top.key, "/c/chats/group/${Uri.encode(top.workspaceId)}")
            AndroidView(
                factory = { (view.parent as? ViewGroup)?.removeView(view); view },
                modifier = Modifier.fillMaxSize().systemBarsPadding().imePadding(),
            )
        }
        null -> Scaffold(
            bottomBar = {
                NavigationBar {
                    HomeTab.entries.forEach { item ->
                        NavigationBarItem(
                            selected = item == tab,
                            onClick = {
                                // 再次点“通知”时刷新，回到列表页时更新角标。
                                if (item == HomeTab.Notifications && (tab == item || webViews.containsKey("tab:${item.name}"))) webViews["tab:${item.name}"]?.reload()
                                if (tab == HomeTab.Notifications && item != tab) list.refresh()
                                tab = item
                            },
                            icon = {
                                val badge = when (item) {
                                    HomeTab.Chats -> listState.items.sumOf { if (it.muted) 0 else it.unreadCount }
                                    HomeTab.Notifications -> listState.notificationUnread
                                    else -> 0
                                }
                                if (badge > 0) {
                                    BadgedBox(badge = { Badge { Text(if (badge > 99) "99+" else badge.toString()) } }) {
                                        Icon(item.icon, contentDescription = null)
                                    }
                                } else {
                                    Icon(item.icon, contentDescription = null)
                                }
                            },
                            label = { Text(item.label) },
                        )
                    }
                }
            },
        ) { padding ->
            when (tab) {
                HomeTab.Chats -> ConversationListScreen(
                    controller = list,
                    onOpen = ::openTarget,
                    onStartAgentChat = { openAgentChat(it.id, it.name, null) },
                    // 顶栏自己处理状态栏留白，这里只留出底部导航。
                    modifier = Modifier.padding(bottom = padding.calculateBottomPadding()).fillMaxSize(),
                )
                HomeTab.Me -> ProfilePane(user, origin, diagnostics, onLogout, onCheckUpdate, Modifier.padding(padding).fillMaxSize())
                else -> key(tab) {
                    val view = webViewFor(tabKey, tab.path!!)
                    AndroidView(
                        factory = { (view.parent as? ViewGroup)?.removeView(view); view },
                        modifier = Modifier.padding(padding).consumeWindowInsets(padding).imePadding().fillMaxSize(),
                    )
                }
            }
        }
    }
}

@Composable
private fun ProfilePane(
    user: SessionUser,
    origin: String,
    diagnostics: DiagnosticLog,
    onLogout: () -> Unit,
    onCheckUpdate: () -> Unit,
    modifier: Modifier,
) {
    val context = LocalContext.current
    Column(modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(user.name, style = MaterialTheme.typography.headlineSmall)
        if (user.title.isNotBlank() || user.department.isNotBlank()) {
            Text(listOf(user.title, user.department).filter { it.isNotBlank() }.joinToString(" · "))
        }
        Text("服务器：$origin", style = MaterialTheme.typography.bodySmall)
        Text("版本：${BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodySmall)
        OutlinedButton(onClick = onCheckUpdate, modifier = Modifier.fillMaxWidth()) { Text("检查更新") }
        OutlinedButton(onClick = { exportDiagnostics(context, diagnostics, origin) }, modifier = Modifier.fillMaxWidth()) { Text("导出诊断日志") }
        Text("遇到问题时导出日志发给管理员。日志不含消息内容、文件名、账号或密码。", style = MaterialTheme.typography.bodySmall)
        Box(Modifier.padding(top = 12.dp)) {
            OutlinedButton(onClick = onLogout, modifier = Modifier.fillMaxWidth()) { Text("退出登录") }
        }
        Text("退出只影响这台手机，电脑上的登录不受影响。", style = MaterialTheme.typography.bodySmall)
    }
}

/** 把诊断日志写成文本文件，用系统分享发出去（员工自己选择发给谁）。 */
private fun exportDiagnostics(context: Context, diagnostics: DiagnosticLog, origin: String) {
    val dir = File(context.cacheDir, "diagnostics").apply { mkdirs() }
    val file = File(dir, "dsh-work-诊断日志.txt")
    val header = buildString {
        appendLine("dsh-work Android ${BuildConfig.VERSION_NAME}（${BuildConfig.VERSION_CODE}）")
        appendLine("设备：${Build.MANUFACTURER} ${Build.MODEL}，Android ${Build.VERSION.RELEASE}（API ${Build.VERSION.SDK_INT}）")
        appendLine("服务器：$origin")
        appendLine()
    }
    file.writeText(header + diagnostics.read().ifBlank { "（暂无记录）\n" })
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    val send = Intent(Intent.ACTION_SEND)
        .setType("text/plain")
        .putExtra(Intent.EXTRA_STREAM, uri)
        .putExtra(Intent.EXTRA_SUBJECT, "dsh-work 诊断日志")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    try {
        context.startActivity(Intent.createChooser(send, "导出诊断日志"))
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(context, "没有可用于分享的应用", Toast.LENGTH_SHORT).show()
    }
}

private fun selectedUris(resultCode: Int, data: Intent?): Array<Uri>? {
    if (resultCode != Activity.RESULT_OK || data == null) return null
    val clip = data.clipData
    if (clip != null && clip.itemCount > 0) return Array(clip.itemCount) { clip.getItemAt(it).uri }
    return data.data?.let { arrayOf(it) }
}
