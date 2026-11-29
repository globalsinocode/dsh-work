package work.dsh.mobile.web

import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import android.util.Base64
import android.widget.Toast
import java.io.ByteArrayInputStream
import java.io.InputStream

/**
 * 把文件写入系统“下载”目录（Android 10+ 的 MediaStore，无需存储权限），再尝试用系统应用打开。
 * 员工端网页经桥交来的文件（Base64）与原生单聊下载的成果（流）都走这里。
 */
object FileSaver {
    /** 网页交来的文件（Base64）。在主线程调用。 */
    fun save(context: Context, fileName: String, mimeType: String, base64: String) {
        val uri = runCatching { write(context, safeName(fileName), mimeType, ByteArrayInputStream(Base64.decode(base64, Base64.DEFAULT))) }.getOrNull()
        finish(context, uri, fileName, mimeType)
    }

    /**
     * 写入“下载”目录并返回地址；失败返回 null（半截文件会被删除）。可在后台线程调用。
     */
    fun write(context: Context, fileName: String, mimeType: String, input: InputStream): Uri? {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, safeName(fileName))
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return null
        val written = runCatching { resolver.openOutputStream(uri)?.use { input.copyTo(it) } != null }.getOrDefault(false)
        if (!written) {
            resolver.delete(uri, null, null)
            return null
        }
        resolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
        return uri
    }

    /** 提示保存结果并打开文件。在主线程调用。 */
    fun finish(context: Context, uri: Uri?, fileName: String, mimeType: String) {
        if (uri == null) {
            Toast.makeText(context, "保存失败，请重试", Toast.LENGTH_SHORT).show()
            return
        }
        Toast.makeText(context, "已保存到“下载”：${safeName(fileName)}", Toast.LENGTH_SHORT).show()
        open(context, uri, mimeType)
    }

    fun open(context: Context, uri: Uri, mimeType: String) {
        val open = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mimeType)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(Intent.createChooser(open, "打开文件").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
            // 没有能打开该类型的应用：文件已在“下载”里。
        }
    }

    /** 去掉路径分隔与控制字符；空名称用“下载文件”。 */
    fun safeName(fileName: String): String {
        val cleaned = fileName.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").trim().take(120)
        return cleaned.ifEmpty { "下载文件" }
    }
}
