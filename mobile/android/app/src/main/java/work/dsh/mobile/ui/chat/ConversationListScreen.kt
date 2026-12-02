package work.dsh.mobile.ui.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import work.dsh.mobile.chat.ChatController
import work.dsh.mobile.chat.ConversationListController
import work.dsh.mobile.net.ConversationTarget
import work.dsh.mobile.net.WorkbenchAgent
import java.io.IOException

/**
 * 原生对话列表（移动端方案 v0.1）：单聊与群组按最近活动排序，带本地缓存、搜索、下拉刷新与未读数。
 * 点单聊进入原生单聊，点群组打开员工端群组页（WebView）。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationListScreen(
    controller: ConversationListController,
    onOpen: (ConversationTarget) -> Unit,
    onStartAgentChat: (WorkbenchAgent) -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    var picking by remember { mutableStateOf(false) }

    Column(modifier) {
        TopAppBar(
            title = { Text("对话") },
            actions = {
                IconButton(onClick = { picking = true }) { Icon(Icons.Filled.Add, contentDescription = "与 AI 同事新建对话") }
            },
        )
        OutlinedTextField(
            value = state.query,
            onValueChange = controller::search,
            singleLine = true,
            placeholder = { Text("搜索 AI 同事或群组") },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            shape = RoundedCornerShape(24.dp),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
        )
        val error = state.error
        if (error != null && state.items.isNotEmpty()) {
            Surface(color = MaterialTheme.colorScheme.surfaceVariant, modifier = Modifier.fillMaxWidth()) {
                Text(
                    if (state.fromCache) "$error，显示的是上次的列表" else error,
                    style = MaterialTheme.typography.labelMedium,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }
        }
        PullToRefreshBox(
            isRefreshing = state.refreshing && !state.loading,
            onRefresh = controller::refresh,
            modifier = Modifier.fillMaxSize(),
        ) {
            when {
                state.loading && state.items.isEmpty() -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                state.items.isEmpty() && error != null -> ErrorRetry(error, controller::refresh, Modifier.align(Alignment.Center))
                state.items.isEmpty() -> Text(
                    if (state.query.isBlank()) "还没有对话，点右上角“+”找 AI 同事聊聊" else "没有找到相关的对话",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                )
                else -> LazyColumn(Modifier.fillMaxSize()) {
                    items(state.items, key = { it.key }) { target ->
                        ConversationRow(target) { onOpen(target) }
                        HorizontalDivider(Modifier.padding(start = 72.dp))
                    }
                    if (state.hasMore) {
                        item(key = "more") {
                            LaunchedEffect(state.items.size) { controller.loadMore() }
                            Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                            }
                        }
                    }
                }
            }
        }
    }

    if (picking) {
        AgentPicker(controller, onDismiss = { picking = false }, onPick = {
            picking = false
            onStartAgentChat(it)
        })
    }
}

@Composable
private fun ConversationRow(target: ConversationTarget, onClick: () -> Unit) {
    ClickableRow(onClick) {
        Row(
            Modifier.padding(horizontal = 16.dp, vertical = 10.dp).heightIn(min = 52.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Avatar(target.name, group = !target.isAgent)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        target.name + if (target.isAgent && !target.available) "（不可用）" else "",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = if (target.unreadCount > 0 && !target.muted) FontWeight.SemiBold else null,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    val at = target.lastMessage?.sentAt ?: target.lastActiveAt
                    if (at.isNotBlank()) {
                        Text(TimeFormat.short(at), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        preview(target),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (target.unreadCount > 0) {
                        Badge(
                            containerColor = if (target.muted) MaterialTheme.colorScheme.outline else MaterialTheme.colorScheme.error,
                        ) { Text(if (target.unreadCount >= 100) "99+" else target.unreadCount.toString()) }
                    } else if (target.mentioned) {
                        Box(Modifier.size(8.dp).padding(0.dp)) {
                            Surface(color = MaterialTheme.colorScheme.error, shape = CircleShape, modifier = Modifier.fillMaxSize()) {}
                        }
                    }
                }
            }
        }
    }
}

/** 预览：群组带发言人；有人 @ 我时在前面标出（与网页 CollabTargetList 一致）。 */
private fun preview(target: ConversationTarget): String {
    val message = target.lastMessage ?: return target.description
    val author = if (!target.isAgent && message.authorName.isNotBlank()) "${message.authorName}：" else ""
    val mention = if (target.mentioned) "[有人@我] " else ""
    return mention + author + message.text.replace('\n', ' ')
}

@Composable
private fun AgentPicker(controller: ConversationListController, onDismiss: () -> Unit, onPick: (WorkbenchAgent) -> Unit) {
    var agents by remember { mutableStateOf<List<WorkbenchAgent>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var attempt by remember { mutableStateOf(0) }
    LaunchedEffect(attempt) {
        error = null
        try {
            agents = controller.agents()
        } catch (cause: IOException) {
            error = ChatController.describe(cause)
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = {},
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
        title = { Text("选择 AI 同事") },
        text = {
            val list = agents
            when {
                error != null -> ErrorRetry(error ?: "", { attempt++ })
                list == null -> Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                list.isEmpty() -> Text("当前没有可用的 AI 同事")
                else -> LazyColumn(Modifier.heightIn(max = 420.dp)) {
                    items(list, key = { it.id }) { agent ->
                        ClickableRow({ onPick(agent) }) {
                            Row(Modifier.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                Avatar(agent.name, group = false)
                                Column(Modifier.weight(1f)) {
                                    Text(agent.name, style = MaterialTheme.typography.titleSmall)
                                    if (agent.description.isNotBlank()) {
                                        Text(agent.description, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
    )
}
