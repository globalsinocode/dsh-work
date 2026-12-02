package work.dsh.mobile.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import work.dsh.mobile.BuildConfig
import work.dsh.mobile.update.AndroidRelease
import work.dsh.mobile.update.UpdateState
import java.io.File
import java.util.Locale

/** 更新提示：新版本说明、下载进度、安装。强制更新时不能关闭。 */
@Composable
fun UpdateDialog(state: UpdateState, onDownload: () -> Unit, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val required = when (state) {
        is UpdateState.Available -> state.required
        is UpdateState.Downloading -> state.required
        is UpdateState.Ready -> state.required
        is UpdateState.Failed -> state.required
        else -> false
    }
    val dismiss = { if (!required) onDismiss() }
    when (state) {
        UpdateState.Idle -> Unit
        UpdateState.Checking -> AlertDialog(
            onDismissRequest = dismiss,
            title = { Text("检查更新") },
            text = { LinearProgressIndicator(Modifier.fillMaxWidth()) },
            confirmButton = { TextButton(onClick = onDismiss) { Text("取消") } },
        )
        UpdateState.UpToDate -> AlertDialog(
            onDismissRequest = dismiss,
            title = { Text("已是最新版本") },
            text = { Text("当前版本 ${BuildConfig.VERSION_NAME}") },
            confirmButton = { TextButton(onClick = onDismiss) { Text("好") } },
        )
        is UpdateState.Available -> AlertDialog(
            onDismissRequest = dismiss,
            properties = DialogProperties(dismissOnBackPress = !required, dismissOnClickOutside = !required),
            title = { Text("发现新版本 ${state.release.versionName}") },
            text = { ReleaseText(state.release, required) },
            confirmButton = { TextButton(onClick = onDownload) { Text("立即更新") } },
            dismissButton = if (required) null else ({ TextButton(onClick = onDismiss) { Text("以后再说") } }),
        )
        is UpdateState.Downloading -> AlertDialog(
            onDismissRequest = {},
            properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false),
            title = { Text("正在下载 ${state.release.versionName}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    val fraction = if (state.total > 0) state.downloaded.toFloat() / state.total else 0f
                    LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                    Text("${formatSize(state.downloaded)} / ${formatSize(state.total)}", style = MaterialTheme.typography.bodySmall)
                }
            },
            confirmButton = {},
            dismissButton = if (required) null else ({ TextButton(onClick = onDismiss) { Text("取消") } }),
        )
        is UpdateState.Ready -> AlertDialog(
            onDismissRequest = dismiss,
            properties = DialogProperties(dismissOnBackPress = !required, dismissOnClickOutside = !required),
            title = { Text("安装 ${state.release.versionName}") },
            text = {
                Text(
                    if (canInstallPackages(context)) "下载完成，点“安装”后按系统提示完成更新。"
                    else "下载完成。第一次更新需要允许 dsh-work 安装应用：点“安装”后打开开关，返回这里再点一次“安装”。",
                )
            },
            confirmButton = { TextButton(onClick = { installApk(context, state.apk) }) { Text("安装") } },
            dismissButton = if (required) null else ({ TextButton(onClick = onDismiss) { Text("以后再说") } }),
        )
        is UpdateState.Failed -> AlertDialog(
            onDismissRequest = dismiss,
            properties = DialogProperties(dismissOnBackPress = !required, dismissOnClickOutside = !required),
            title = { Text(if (state.release != null) "更新没有完成" else "检查更新失败") },
            text = { Text(state.message) },
            confirmButton = {
                if (state.release != null) TextButton(onClick = onDownload) { Text("重试") }
                else TextButton(onClick = onDismiss) { Text("好") }
            },
            dismissButton = if (required || state.release == null) null else ({ TextButton(onClick = onDismiss) { Text("以后再说") } }),
        )
    }
}

@Composable
private fun ReleaseText(release: AndroidRelease, required: Boolean) {
    Column(Modifier.heightIn(max = 320.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (required) Text("当前版本已停止使用，请更新后继续。", color = MaterialTheme.colorScheme.error)
        Text("当前版本 ${BuildConfig.VERSION_NAME}，安装包 ${formatSize(release.size)}", style = MaterialTheme.typography.bodySmall)
        if (release.releaseNotes.isNotBlank()) Text(release.releaseNotes)
    }
}

private fun formatSize(bytes: Long): String = String.format(Locale.ROOT, "%.1f MB", bytes / 1024.0 / 1024.0)

private fun canInstallPackages(context: Context) = context.packageManager.canRequestPackageInstalls()

/** 交给系统安装器；还没允许“安装未知应用”时先打开对应设置页。 */
private fun installApk(context: Context, apk: File) {
    try {
        if (!canInstallPackages(context)) {
            context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")))
            return
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", apk)
        context.startActivity(
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
        )
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(context, "无法打开系统安装器", Toast.LENGTH_SHORT).show()
    }
}
