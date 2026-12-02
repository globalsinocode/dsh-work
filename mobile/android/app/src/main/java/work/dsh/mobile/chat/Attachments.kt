package work.dsh.mobile.chat

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.provider.OpenableColumns
import androidx.core.content.FileProvider
import android.media.ExifInterface
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import work.dsh.mobile.net.UploadSource
import java.io.File
import java.util.UUID

/**
 * 单聊附件：系统文件选择器选中的文件与相机拍的照片（移动端方案“拍照上传和文件打开走系统原生流程”）。
 * 不申请存储或相机权限：文件经系统选择器授权读取，拍照交给系统相机写入本应用的缓存目录。
 */
object Attachments {
    /** 照片压缩：长边不超过 2560 像素，JPEG 质量 85。原图通常 3～8 MB，压缩后约 0.5～1.5 MB，弱网下上传更快。 */
    private const val MAX_PHOTO_EDGE = 2560
    private const val PHOTO_QUALITY = 85

    sealed interface Picked {
        data class Ok(val file: UploadSource) : Picked
        data class Rejected(val reason: String) : Picked
    }

    /** 读取选中文件的名称、类型与大小；超过 20 MB 的不接受（服务端上限）。 */
    suspend fun fromUri(context: Context, uri: Uri): Picked = withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        var name: String? = null
        var size = -1L
        runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIndex >= 0) name = cursor.getString(nameIndex)
                    if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
                }
            }
        }
        val fileName = name?.takeIf { it.isNotBlank() } ?: "文件"
        if (size > ChatController.MAX_FILE_BYTES) return@withContext Picked.Rejected("“$fileName”超过 20 MB，无法上传")
        val type = resolver.getType(uri) ?: "application/octet-stream"
        Picked.Ok(UploadSource(fileName, type, size) { resolver.openInputStream(uri) ?: error("无法读取文件") })
    }

    /** 为系统相机准备输出地址（本应用缓存目录，经 FileProvider 授权）。 */
    fun newPhotoTarget(context: Context): Pair<File, Uri> {
        val dir = File(context.cacheDir, "photos").apply { mkdirs() }
        val file = File(dir, "photo-${UUID.randomUUID()}.jpg")
        return file to FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    }

    /** 相机拍完后压缩照片（按 EXIF 方向转正），返回可上传的文件。 */
    suspend fun preparePhoto(original: File): Picked = withContext(Dispatchers.IO) {
        runCatching {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(original.path, bounds)
            var sample = 1
            while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= MAX_PHOTO_EDGE) sample *= 2
            val decoded = BitmapFactory.decodeFile(original.path, BitmapFactory.Options().apply { inSampleSize = sample })
                ?: error("无法读取照片")
            val scaled = scaleDown(rotate(decoded, ExifInterface(original.path)))
            val output = File(original.parentFile, original.nameWithoutExtension + "-upload.jpg")
            output.outputStream().use { scaled.compress(Bitmap.CompressFormat.JPEG, PHOTO_QUALITY, it) }
            original.delete()
            val name = "照片-${java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.ROOT).format(java.util.Date())}.jpg"
            Picked.Ok(UploadSource(name, "image/jpeg", output.length()) { output.inputStream() }) as Picked
        }.getOrElse { Picked.Rejected("照片处理失败，请重拍") }
    }

    /** 清理拍照缓存（离开单聊时）。 */
    fun clearPhotos(context: Context) {
        File(context.cacheDir, "photos").listFiles()?.forEach { it.delete() }
    }

    private fun rotate(bitmap: Bitmap, exif: ExifInterface): Bitmap {
        val degrees = when (exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
            ExifInterface.ORIENTATION_ROTATE_90 -> 90f
            ExifInterface.ORIENTATION_ROTATE_180 -> 180f
            ExifInterface.ORIENTATION_ROTATE_270 -> 270f
            else -> return bitmap
        }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, Matrix().apply { postRotate(degrees) }, true)
    }

    private fun scaleDown(bitmap: Bitmap): Bitmap {
        val edge = maxOf(bitmap.width, bitmap.height)
        if (edge <= MAX_PHOTO_EDGE) return bitmap
        val ratio = MAX_PHOTO_EDGE.toFloat() / edge
        return Bitmap.createScaledBitmap(bitmap, (bitmap.width * ratio).toInt(), (bitmap.height * ratio).toInt(), true)
    }
}
