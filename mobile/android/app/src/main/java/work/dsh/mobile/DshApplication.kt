package work.dsh.mobile

import android.app.Application
import work.dsh.mobile.diag.DiagnosticLog
import java.io.File

class DshApplication : Application() {
    /** 脱敏诊断日志（“我”页面可导出）。 */
    lateinit var diagnostics: DiagnosticLog
        private set

    override fun onCreate() {
        super.onCreate()
        diagnostics = DiagnosticLog(File(filesDir, "diagnostics/app.log"))
        diagnostics.log("app", "启动 ${BuildConfig.VERSION_NAME}（${BuildConfig.VERSION_CODE}）Android ${android.os.Build.VERSION.SDK_INT}")
        // 未捕获的崩溃：只记异常类型与调用位置（不含消息内容），再交给系统默认处理。
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            val frames = error.stackTrace.take(8).joinToString(" < ") { "${it.className.substringAfterLast('.')}.${it.methodName}:${it.lineNumber}" }
            diagnostics.log("crash", "${error.javaClass.name} @ $frames")
            previous?.uncaughtException(thread, error)
        }
    }
}
