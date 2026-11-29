package work.dsh.mobile.chat

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import work.dsh.mobile.net.ConversationBackend
import work.dsh.mobile.net.ConversationTarget
import work.dsh.mobile.net.LastMessage
import work.dsh.mobile.net.Page
import work.dsh.mobile.net.WorkbenchAgent
import java.io.IOException

private fun testDispatcher(scope: kotlinx.coroutines.CoroutineScope) = scope.coroutineContext[kotlinx.coroutines.CoroutineDispatcher]!!

@OptIn(ExperimentalCoroutinesApi::class)
class ConversationListControllerTest {
    @get:Rule
    val folder = TemporaryFolder()

    private class FakeBackend : ConversationBackend {
        var pages = mutableMapOf<String?, Page<ConversationTarget>>()
        var failing = false
        val queries = mutableListOf<String?>()
        val reads = mutableListOf<String>()
        var unread = 0

        override suspend fun conversationTargets(query: String?, cursor: String?): Page<ConversationTarget> {
            queries += query
            if (failing) throw IOException("offline")
            return pages[cursor] ?: Page()
        }

        override suspend fun markConversationRead(type: String, id: String, upTo: String?) {
            reads += "$type:$id:$upTo"
        }

        override suspend fun agents(): List<WorkbenchAgent> = emptyList()

        override suspend fun notificationUnreadCount(): Int = unread
    }

    private fun target(id: String, unread: Int = 0) = ConversationTarget(
        "agent", id, "同事 $id", unreadCount = unread,
        lastMessage = LastMessage("assistant", "同事", "你好", "2026-11-29T05:00:00Z"),
    )

    @Test
    fun `shows the cache first, then the server page, and keeps the cache for next time`() = runControllerTest { scope ->
        val cacheFile = folder.root.resolve("conversations.json")
        FileConversationCache(cacheFile).write(listOf(target("cached")))
        val backend = FakeBackend().apply {
            pages[null] = Page(listOf(target("a"), target("b")), "c1")
            pages["c1"] = Page(listOf(target("b"), target("c")))
            unread = 3
        }
        val list = ConversationListController(backend, FileConversationCache(cacheFile, testDispatcher(scope)), scope)
        list.start()
        advanceUntilIdle()

        assertEquals(listOf("a", "b"), list.state.value.items.map { it.id })
        assertFalse(list.state.value.fromCache)
        assertTrue(list.state.value.hasMore)
        assertEquals(3, list.state.value.notificationUnread)

        list.loadMore()
        advanceUntilIdle()
        assertEquals(listOf("a", "b", "c"), list.state.value.items.map { it.id })

        assertEquals(listOf("a", "b"), FileConversationCache(cacheFile).read()!!.map { it.id })
    }

    @Test
    fun `keeps the cached list visible when offline`() = runControllerTest { scope ->
        val cacheFile = folder.root.resolve("conversations.json")
        FileConversationCache(cacheFile).write(listOf(target("cached")))
        val backend = FakeBackend().apply { failing = true }
        val list = ConversationListController(backend, FileConversationCache(cacheFile, testDispatcher(scope)), scope)
        list.start()
        advanceUntilIdle()

        assertEquals(listOf("cached"), list.state.value.items.map { it.id })
        assertTrue(list.state.value.fromCache)
        assertEquals("网络连接失败", list.state.value.error)
    }

    @Test
    fun `debounces search and marks targets read up to their last message`() = runControllerTest { scope ->
        val backend = FakeBackend().apply { pages[null] = Page(listOf(target("a", unread = 2))) }
        val list = ConversationListController(backend, FileConversationCache(folder.root.resolve("c.json"), testDispatcher(scope)), scope)
        list.start()
        advanceUntilIdle()

        list.search("库")
        list.search("库存")
        advanceTimeBy(299)
        runCurrent()
        assertEquals(listOf<String?>(null), backend.queries)
        advanceTimeBy(2)
        advanceUntilIdle()
        assertEquals(listOf(null, "库存"), backend.queries)

        list.markRead(list.state.value.items.single())
        advanceUntilIdle()
        assertEquals(0, list.state.value.items.single().unreadCount)
        assertEquals(listOf("agent:a:2026-11-29T05:00:00Z"), backend.reads)
    }
}
