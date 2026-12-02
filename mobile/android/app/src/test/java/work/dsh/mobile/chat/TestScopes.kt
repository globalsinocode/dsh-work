package work.dsh.mobile.chat

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest

/**
 * 被测控制器的协程作用域：跑在测试调度器上（advanceUntilIdle 会执行它的任务，backgroundScope 的任务不算），
 * 测试结束时取消，长期运行的轮询与事件流不会挂住测试。
 */
@OptIn(ExperimentalCoroutinesApi::class)
fun runControllerTest(body: suspend TestScope.(scope: CoroutineScope) -> Unit) = runTest {
    val scope = CoroutineScope(StandardTestDispatcher(testScheduler) + SupervisorJob())
    try {
        body(scope)
    } finally {
        scope.cancel()
    }
}
