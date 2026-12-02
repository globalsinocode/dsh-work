package work.dsh.mobile.ui.chat

import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.AssistChip
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.launch
import work.dsh.mobile.chat.Attachments
import work.dsh.mobile.chat.ChatController
import work.dsh.mobile.chat.ChatItem
import work.dsh.mobile.chat.ChatState
import work.dsh.mobile.chat.buildChatItems
import work.dsh.mobile.net.Artifact
import work.dsh.mobile.net.DshApi
import work.dsh.mobile.net.RunEventStream
import work.dsh.mobile.net.UploadSource
import work.dsh.mobile.web.FileSaver
import java.io.File
import java.io.IOException

/**
 * 与一个 AI 同事的原生单聊（移动端方案 v0.1）。逻辑在 [ChatController]，这里只负责显示与系统交互
 * （选择文件、拍照、保存与打开成果、复制）。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    agentId: String,
    focusSessionId: String?,
    initialTitle: String,
    api: DshApi,
    onBack: () -> Unit,
    onConversationChanged: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val controller = remember(agentId) { ChatController(agentId, api, RunEventStream(api), scope, onConversationChanged) }
    LaunchedEffect(controller) { controller.load() }
    DisposableEffect(controller) { onDispose { controller.close() } }
    // 进入后台断开事件流，回到前台对账后续传（移动端方案“回前台带 Last-Event-ID 重连并对账”）。
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { controller.pause() }
    LifecycleEventEffect(Lifecycle.Event.ON_START) { controller.resume() }

    val state by controller.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.notice) {
        val notice = state.notice ?: return@LaunchedEffect
        snackbar.showSnackbar(notice)
        controller.consumeNotice()
    }

    var input by rememberSaveable(agentId) { mutableStateOf("") }
    val attachments = remember(agentId) { mutableStateListOf<UploadSource>() }
    val downloading = remember { mutableStateListOf<String>() }
    DisposableEffect(agentId) { onDispose { Attachments.clearPhotos(context) } }

    fun addPicked(picked: Attachments.Picked) {
        when (picked) {
            is Attachments.Picked.Ok -> if (attachments.size < ChatController.MAX_FILES) attachments += picked.file
            is Attachments.Picked.Rejected -> Toast.makeText(context, picked.reason, Toast.LENGTH_SHORT).show()
        }
    }

    val pickFiles = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris: List<Uri> ->
        val room = ChatController.MAX_FILES - attachments.size
        if (uris.size > room) Toast.makeText(context, "每次最多附带 ${ChatController.MAX_FILES} 个文件", Toast.LENGTH_SHORT).show()
        scope.launch { uris.take(room).forEach { addPicked(Attachments.fromUri(context, it)) } }
    }
    var photoTarget by remember { mutableStateOf<File?>(null) }
    val takePhoto = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
        val file = photoTarget
        photoTarget = null
        if (saved && file != null) scope.launch { addPicked(Attachments.preparePhoto(file)) } else file?.delete()
    }

    fun download(artifact: Artifact) {
        if (artifact.id in downloading) return
        downloading += artifact.id
        scope.launch {
            try {
                val saved = api.downloadArtifact(artifact) { stream, type -> FileSaver.write(context, artifact.name, type, stream) to type }
                FileSaver.finish(context, saved.first, artifact.name, saved.second)
            } catch (error: IOException) {
                Toast.makeText(context, "下载失败：${ChatController.describe(error)}", Toast.LENGTH_SHORT).show()
            } finally {
                downloading -= artifact.id
            }
        }
    }

    val items = remember(state) { buildChatItems(state).asReversed() }
    val listState = rememberLazyListState()
    // 新消息出现时，如果员工正停在最底部，保持在最底部（列表倒序排列，0 号是最新）。
    LaunchedEffect(items.firstOrNull()?.key, state.pending.size) {
        if (listState.firstVisibleItemIndex <= 1) listState.scrollToItem(0)
    }
    var focused by remember(agentId, focusSessionId) { mutableStateOf(focusSessionId == null) }
    LaunchedEffect(state.loading, items.size) {
        if (focused || state.loading) return@LaunchedEffect
        val index = items.indexOfFirst { it.key == "header:$focusSessionId" }
        if (index >= 0) listState.scrollToItem(index)
        focused = true
    }

    Scaffold(
        contentWindowInsets = WindowInsets(0),
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TopAppBar(
                navigationIcon = {
                    IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回对话列表") }
                },
                title = {
                    Column {
                        Text(state.agent?.name ?: initialTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (state.agent?.available == false) {
                            Text("当前不可用", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
                        }
                    }
                },
            )
        },
        bottomBar = {
            Column(Modifier.navigationBarsPadding().imePadding()) {
                HorizontalDivider()
                if (!state.loading && !state.canSend) {
                    Text(
                        "这位 AI 同事当前不可用，暂时不能发送消息",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.fillMaxWidth().padding(16.dp),
                        textAlign = TextAlign.Center,
                    )
                } else {
                    Composer(
                        text = input,
                        onTextChange = { if (it.length <= ChatController.MAX_PROMPT_LENGTH) input = it },
                        attachments = attachments,
                        onRemoveAttachment = { attachments.remove(it) },
                        running = state.running,
                        stopping = state.busyRunId != null,
                        enabled = !state.loading && state.canSend,
                        onPickFiles = { pickFiles.launch(arrayOf("*/*")) },
                        onTakePhoto = {
                            val (file, uri) = Attachments.newPhotoTarget(context)
                            photoTarget = file
                            runCatching { takePhoto.launch(uri) }.onFailure {
                                photoTarget = null
                                Toast.makeText(context, "没有可用的相机应用", Toast.LENGTH_SHORT).show()
                            }
                        },
                        onSend = {
                            if (controller.send(input, attachments.toList())) {
                                input = ""
                                attachments.clear()
                            }
                        },
                        onStop = controller::stop,
                    )
                }
            }
        },
    ) { padding ->
        Box(Modifier.padding(padding).fillMaxSize()) {
            when {
                state.loading && state.segments.isEmpty() -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                state.loadError != null -> Column(Modifier.align(Alignment.Center).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(state.loadError ?: "", textAlign = TextAlign.Center)
                    TextButton(onClick = controller::load) { Text("重试") }
                }
                items.isEmpty() -> Text(
                    "向 ${state.agent?.name ?: initialTitle} 提问吧",
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                else -> LazyColumn(
                    state = listState,
                    reverseLayout = true,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.Bottom),
                ) {
                    items(items, key = { it.key }) { item ->
                        ChatRow(
                            item = item,
                            state = state,
                            downloading = downloading,
                            onDownload = ::download,
                            onRetry = controller::retry,
                            onReloadSegment = controller::reloadSegment,
                            onResend = controller::resend,
                            onDiscard = { id ->
                                val text = controller.pendingText(id)
                                controller.discard(id)
                                if (text != null && input.isBlank()) input = text
                            },
                        )
                    }
                    if (state.hasEarlier) {
                        item(key = "earlier") {
                            LaunchedEffect(Unit) { controller.loadEarlier() }
                            Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) {
                                if (state.loadingEarlier) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                                else TextButton(onClick = controller::loadEarlier) { Text("加载更早的对话") }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatRow(
    item: ChatItem,
    state: ChatState,
    downloading: List<String>,
    onDownload: (Artifact) -> Unit,
    onRetry: () -> Unit,
    onReloadSegment: (String) -> Unit,
    onResend: (String) -> Unit,
    onDiscard: (String) -> Unit,
) {
    when (item) {
        is ChatItem.SegmentHeader -> Text(
            listOf(item.title, TimeFormat.withTime(item.createdAt)).filter { it.isNotBlank() }.joinToString(" · "),
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 4.dp),
        )
        is ChatItem.Message -> if (item.message.isUser) {
            UserBubble(item.message.content, item.message.attachments, note = if (item.message.notSentToModel) "未发送给模型" else null)
        } else {
            AssistantBubble(item.message.content) {
                item.artifacts.forEach { artifact -> ArtifactCard(artifact, artifact.id in downloading) { onDownload(artifact) } }
            }
        }
        is ChatItem.RunNote -> Text(
            item.text,
            style = MaterialTheme.typography.labelMedium,
            color = if (item.failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.End,
            modifier = Modifier.fillMaxWidth(),
        )
        is ChatItem.Streaming -> AssistantBubble(item.text) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                Text(
                    item.activity ?: if (item.text.isEmpty()) "正在思考…" else "正在回答…",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        is ChatItem.Outcome -> Surface(
            color = if (item.failed) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.surfaceVariant,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(item.text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                if (item.canRetry) {
                    TextButton(onClick = onRetry, enabled = state.busyRunId == null) { Text("重试") }
                }
            }
        }
        is ChatItem.SegmentError -> Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "这段对话暂时无法读取：${item.text}",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = { onReloadSegment(item.sessionId) }) { Text("重试") }
        }
        is ChatItem.Pending -> Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
            UserBubble(item.message.text, item.message.fileNames, note = null, faded = true)
            val error = item.message.error
            if (error == null) {
                Text("发送中…", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                Text(error, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.End)
                Row {
                    TextButton(onClick = { onDiscard(item.message.id) }) { Text("删除") }
                    TextButton(onClick = { onResend(item.message.id) }) { Text("重发") }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun UserBubble(text: String, files: List<String>, note: String?, faded: Boolean = false) {
    val clipboard = LocalClipboardManager.current
    val context = LocalContext.current
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        Surface(
            color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = if (faded) 0.6f else 1f),
            shape = RoundedCornerShape(16.dp, 4.dp, 16.dp, 16.dp),
            modifier = Modifier
                .widthIn(max = 320.dp)
                .combinedClickable(onClick = {}, onLongClick = {
                    clipboard.setText(AnnotatedString(text))
                    Toast.makeText(context, "已复制", Toast.LENGTH_SHORT).show()
                }),
        ) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                Text(text, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onPrimaryContainer)
                files.forEach { Text("附件：$it", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onPrimaryContainer) }
            }
        }
        if (note != null) Text(note, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AssistantBubble(text: String, footer: @Composable () -> Unit) {
    val clipboard = LocalClipboardManager.current
    val context = LocalContext.current
    Column(
        Modifier
            .fillMaxWidth()
            .combinedClickable(enabled = text.isNotEmpty(), onClick = {}, onLongClick = {
                clipboard.setText(AnnotatedString(text))
                Toast.makeText(context, "已复制回答", Toast.LENGTH_SHORT).show()
            })
            .padding(end = 24.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (text.isNotEmpty()) MarkdownText(text)
        footer()
    }
}

@Composable
private fun ArtifactCard(artifact: Artifact, downloading: Boolean, onClick: () -> Unit) {
    OutlinedCard(
        onClick = onClick,
        enabled = !downloading,
        modifier = Modifier.fillMaxWidth().semantics { contentDescription = "下载并打开成果 ${artifact.name}" },
    ) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.size(36.dp).background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(8.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Text(artifact.type.uppercase().take(4).ifEmpty { "文件" }, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onPrimaryContainer)
            }
            Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                Text(artifact.name, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(
                    listOf("V${artifact.version}", artifact.size).filter { it.isNotBlank() }.joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (downloading) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            else Text("打开", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
        }
    }
}

@Composable
private fun Composer(
    text: String,
    onTextChange: (String) -> Unit,
    attachments: List<UploadSource>,
    onRemoveAttachment: (UploadSource) -> Unit,
    running: Boolean,
    stopping: Boolean,
    enabled: Boolean,
    onPickFiles: () -> Unit,
    onTakePhoto: () -> Unit,
    onSend: () -> Unit,
    onStop: () -> Unit,
) {
    var menu by remember { mutableStateOf(false) }
    Column(Modifier.padding(horizontal = 8.dp, vertical = 6.dp)) {
        if (attachments.isNotEmpty()) {
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                attachments.forEach { file ->
                    AssistChip(
                        onClick = { onRemoveAttachment(file) },
                        label = { Text(file.name, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 160.dp)) },
                        trailingIcon = { Icon(Icons.Filled.Close, contentDescription = "移除 ${file.name}", modifier = Modifier.size(16.dp)) },
                    )
                }
            }
        }
        Row(verticalAlignment = Alignment.Bottom) {
            Box {
                IconButton(onClick = { menu = true }, enabled = enabled && attachments.size < ChatController.MAX_FILES) {
                    Icon(Icons.Filled.Add, contentDescription = "添加附件")
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text("拍照") }, onClick = { menu = false; onTakePhoto() })
                    DropdownMenuItem(text = { Text("选择文件") }, onClick = { menu = false; onPickFiles() })
                }
            }
            OutlinedTextField(
                value = text,
                onValueChange = onTextChange,
                enabled = enabled,
                placeholder = { Text("发消息") },
                maxLines = 5,
                shape = RoundedCornerShape(20.dp),
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.size(4.dp))
            if (running) {
                FilledIconButton(onClick = onStop, enabled = !stopping, modifier = Modifier.semantics { contentDescription = "停止回答" }) {
                    // 实心方块：停止
                    Box(Modifier.size(12.dp).background(Color.White, RoundedCornerShape(2.dp)))
                }
            } else {
                FilledIconButton(onClick = onSend, enabled = enabled && text.isNotBlank()) {
                    Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "发送")
                }
            }
        }
    }
}

/** 出错时的通用说明（供列表页等复用）。 */
@Composable
internal fun ErrorRetry(message: String, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    Column(modifier.padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(message, textAlign = TextAlign.Center)
        OutlinedButton(onClick = onRetry, modifier = Modifier.padding(top = 8.dp)) { Text("重试") }
    }
}

/** 头像：名称首字。 */
@Composable
internal fun Avatar(name: String, group: Boolean, modifier: Modifier = Modifier) {
    Box(
        modifier
            .size(44.dp)
            .background(
                if (group) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.primaryContainer,
                RoundedCornerShape(if (group) 12.dp else 22.dp),
            ),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            name.trim().take(1).ifEmpty { "?" },
            style = MaterialTheme.typography.titleMedium,
            color = if (group) MaterialTheme.colorScheme.onSecondaryContainer else MaterialTheme.colorScheme.onPrimaryContainer,
        )
    }
}

/** 点击区域整行的一行文字按钮。 */
@Composable
internal fun ClickableRow(onClick: () -> Unit, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Box(modifier.fillMaxWidth().clickable(onClick = onClick)) { content() }
}
