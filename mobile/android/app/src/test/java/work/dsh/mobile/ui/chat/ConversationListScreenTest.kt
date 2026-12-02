package work.dsh.mobile.ui.chat

import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import work.dsh.mobile.chat.ConversationCache
import work.dsh.mobile.chat.ConversationListController
import work.dsh.mobile.net.ConversationBackend
import work.dsh.mobile.net.ConversationTarget
import work.dsh.mobile.net.LastMessage
import work.dsh.mobile.net.Page
import work.dsh.mobile.net.WorkbenchAgent
import work.dsh.mobile.ui.DshTheme

@RunWith(AndroidJUnit4::class)
@Config(sdk = [34])
class ConversationListScreenTest {
    @get:Rule
    val compose = createComposeRule()

    private val backend = object : ConversationBackend {
        override suspend fun conversationTargets(query: String?, cursor: String?) = Page(
            listOf(
                ConversationTarget("agent", "a1", "库存助手", unreadCount = 2, lastMessage = LastMessage("assistant", "库存助手", "一号仓有 12 件", "2026-11-29T05:00:00Z")),
                ConversationTarget("group", "w1", "月度盘点", mentioned = true, lastMessage = LastMessage("user", "王五", "请看一下", "2026-11-29T04:00:00Z")),
            ),
        )

        override suspend fun markConversationRead(type: String, id: String, upTo: String?) = Unit
        override suspend fun agents() = listOf(WorkbenchAgent("a2", "报表助手", "生成报表"))
        override suspend fun notificationUnreadCount() = 0
    }

    private val cache = object : ConversationCache {
        override suspend fun read(): List<ConversationTarget>? = null
        override suspend fun write(items: List<ConversationTarget>) = Unit
    }

    @Test
    fun `shows agent chats and groups with previews and opens them`() {
        val opened = mutableListOf<String>()
        var controller: ConversationListController? = null
        // 控制器跑在界面的协程作用域里，由 Compose 测试时钟驱动。
        compose.setContent {
            val scope = rememberCoroutineScope()
            val list = remember { ConversationListController(backend, cache, scope).also { controller = it } }
            LaunchedEffect(list) { list.start() }
            DshTheme { ConversationListScreen(list, onOpen = { opened += it.key }, onStartAgentChat = { opened += "new:${it.id}" }) }
        }
        compose.waitUntil(5_000) { controller?.state?.value?.items?.isNotEmpty() == true }

        compose.onNodeWithText("一号仓有 12 件").assertExists()
        compose.onNodeWithText("2").assertExists()
        compose.onNodeWithText("[有人@我] 王五：请看一下").assertExists()
        compose.onNodeWithText("库存助手").performClick()
        assertEquals(listOf("agent:a1"), opened)
    }

    @Test
    fun `starts a chat with an agent picked from the list`() {
        val opened = mutableListOf<String>()
        compose.setContent {
            val scope = rememberCoroutineScope()
            val list = remember { ConversationListController(backend, cache, scope) }
            DshTheme { ConversationListScreen(list, onOpen = { opened += it.key }, onStartAgentChat = { opened += "new:${it.id}" }) }
        }
        compose.onNodeWithContentDescriptionCompat("与 AI 同事新建对话")
        compose.waitUntil(5_000) { runCatching { compose.onNodeWithText("报表助手").assertExists() }.isSuccess }
        compose.onNodeWithText("报表助手").performClick()
        assertEquals(listOf("new:a2"), opened)
    }

    private fun androidx.compose.ui.test.junit4.ComposeContentTestRule.onNodeWithContentDescriptionCompat(label: String) {
        onNode(androidx.compose.ui.test.hasContentDescription(label)).performClick()
    }
}
