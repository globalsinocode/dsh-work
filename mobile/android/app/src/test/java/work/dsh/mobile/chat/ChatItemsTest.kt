package work.dsh.mobile.chat

import org.junit.Assert.assertEquals
import org.junit.Test
import work.dsh.mobile.net.Artifact
import work.dsh.mobile.net.ChatMessage
import work.dsh.mobile.net.ConversationSegment
import work.dsh.mobile.net.RunDetail
import work.dsh.mobile.net.RunRef
import work.dsh.mobile.net.ThreadRun

class ChatItemsTest {
    @Test
    fun `orders segments old to new, attaches artifacts to the last reply and marks stopped rounds`() {
        val older = Segment(
            ConversationSegment("s1", "旧话题", "2026-11-27T09:00:00Z", latestRun = RunRef("r1", "succeeded")),
            RunDetail("r1", status = "succeeded", messages = listOf(ChatMessage("u1", "user", "旧问题", runId = "r1"), ChatMessage("a1", "assistant", "旧回答", runId = "r1"))),
        )
        val newer = Segment(
            ConversationSegment("s2", "新话题", "2026-11-28T09:00:00Z", latestRun = RunRef("r4", "succeeded")),
            RunDetail(
                "r4",
                status = "succeeded",
                messages = listOf(
                    ChatMessage("u2", "user", "第一问", runId = "r2"),
                    ChatMessage("u3", "user", "第二问", runId = "r3"),
                    ChatMessage("a3", "assistant", "先看数据", runId = "r3"),
                    ChatMessage("a3b", "assistant", "表格已生成", runId = "r3"),
                    ChatMessage("u4", "user", "第三问", runId = "r4"),
                    ChatMessage("a4", "assistant", "好的", runId = "r4"),
                ),
                threadArtifacts = listOf(Artifact("art", "库存.xlsx", runId = "r3")),
                threadRuns = listOf(ThreadRun("r2", "cancelled", "林岚"), ThreadRun("r3", "succeeded"), ThreadRun("r4", "succeeded")),
            ),
        )
        val items = buildChatItems(ChatState(loading = false, segments = listOf(newer, older)))

        assertEquals(
            listOf(
                "header:s1", "message:s1:u1", "message:s1:a1",
                "header:s2", "message:s2:u2", "note:r2", "message:s2:u3", "message:s2:a3", "message:s2:a3b", "message:s2:u4", "message:s2:a4",
            ),
            items.map { it.key },
        )
        val notes = items.filterIsInstance<ChatItem.RunNote>()
        assertEquals("已由 林岚 停止", notes.single().text)
        val withArtifacts = items.filterIsInstance<ChatItem.Message>().filter { it.artifacts.isNotEmpty() }
        assertEquals(listOf("a3b"), withArtifacts.map { it.message.id })
    }

    @Test
    fun `shows pending sends last and the waiting state of a queued run`() {
        val segment = Segment(
            ConversationSegment("s1", "话题", latestRun = RunRef("r1", "queued")),
            RunDetail("r1", status = "queued", messages = listOf(ChatMessage("u1", "user", "问题", runId = "r1"))),
        )
        val items = buildChatItems(ChatState(loading = false, segments = listOf(segment), pending = listOf(PendingMessage("p1", "下一条", emptyList()))))
        val streaming = items.filterIsInstance<ChatItem.Streaming>().single()
        assertEquals("排队中", streaming.activity)
        assertEquals("pending:p1", items.last().key)
    }
}
