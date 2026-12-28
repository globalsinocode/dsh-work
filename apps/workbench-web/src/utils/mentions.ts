/**
 * D38：输入框里 @ 的对象分两类——Agent 成员（发起执行）与同事（只登记站内提醒）。同事的候选 id
 * 加 `user:` 前缀，与 Agent 成员关联 id 分开，提交时再按前缀拆回用户 id。
 */
export interface MentionOption {
  id: string
  name: string
  kind?: 'agent' | 'member'
}

const memberPrefix = 'user:'

/** 同事用户 id 对应的 @ 候选 id。 */
export function colleagueMentionId(userId: string | null) {
  return userId === null ? undefined : `${memberPrefix}${userId}`
}

/** 群内同事的 @ 候选：现任成员中除本人以外的人。 */
export function colleagueMentionOptions(
  members: Array<{ userId: string; displayName: string }>,
  selfUserId: string,
): MentionOption[] {
  return members
    .filter(member => member.userId !== selfUserId)
    .map(member => ({ id: `${memberPrefix}${member.userId}`, name: member.displayName, kind: 'member' as const }))
}

/** 把提交的提及拆成 Agent 成员 id（按出现顺序）与同事的用户 id。 */
export function splitMentions(mentions: string[] | undefined) {
  const agentMemberIds: string[] = []
  const userIds: string[] = []
  for (const id of mentions ?? []) {
    if (id.startsWith(memberPrefix)) userIds.push(id.slice(memberPrefix.length))
    else agentMemberIds.push(id)
  }
  return { agentMemberIds, userIds }
}

/** 消息是否 @ 了当前用户。 */
export function mentionsUser(message: { mentionedUserIds?: string[] | null }, userId: string) {
  return Boolean(userId && message.mentionedUserIds?.includes(userId))
}

/** 名称到此为止：结尾、空白、标点或表情；`.`、`-`、`_`、`·` 后面还连着文字时是另一个词（`@Bot.v2`）。 */
const MENTION_END = String.raw`(?=$|\s|(?![._·-][\p{L}\p{N}])[\p{P}\p{S}])`
/** `@` 左侧若是单词字符/`.`/`@`/`-`，说明它嵌在邮箱、句柄等 token 内部，不算提及起点。 */
export const MENTION_LEFT_TOKEN = /[\w.@-]/

/** `@` 之后是不是这个名称，与菜单一样不分大小写；以字母数字结尾的名称后面还有字母数字时是另一个词（`@Bottle` 不是 `@Bot`）。 */
function nameFollows(text: string, pos: number, name: string) {
  const end = pos + 1 + name.length
  return text.slice(pos + 1, end).toLowerCase() === name.toLowerCase()
    && !(/\w$/.test(name) && /\w/.test(text.charAt(end)))
}

/**
 * 可以作为提及起点的 `@` 及其后最长的候选名：左侧不在单词里，或紧跟在另一个提及之后（`@Bot@采购助手`）。
 * 这里不要求名称后有分隔，提交时的解析再收紧（findMentionPositions）。
 */
export function mentionStarts<T extends { name: string }>(text: string, options: readonly T[]) {
  const longestFirst = [...options].sort((a, b) => b.name.length - a.name.length)
  const starts = new Map<number, T | undefined>()
  let previousEnd = -1
  for (let pos = text.indexOf('@'); pos >= 0; pos = text.indexOf('@', pos + 1)) {
    if (pos > 0 && pos !== previousEnd && MENTION_LEFT_TOKEN.test(text.charAt(pos - 1))) continue
    const option = longestFirst.find(item => nameFollows(text, pos, item.name))
    starts.set(pos, option)
    if (option) previousEnd = pos + 1 + option.name.length
  }
  return starts
}

/** 同一处能对上多个名称时只算最长的：`@采购助手（华东）` 不是 `@采购助手`。 */
export function findMentionPositions(text: string, name: string, options: ReadonlyArray<{ name: string }>) {
  const pattern = new RegExp(`@${escapeRegExp(name)}${MENTION_END}`, 'giu')
  const starts = mentionStarts(text, options)
  return [...text.matchAll(pattern)].map(match => match.index)
    .filter(pos => starts.get(pos)?.name.toLowerCase() === name.toLowerCase())
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 没有 @ 菜单的输入里写到的提及（提问卡片的补充说明）：`ids` 是 @ 到的候选；`unspaced` 是认得出、但后面漏了空格
 * 因而不算提及的同事，发出前要提示，否则对方收不到。
 */
export function readMentions(text: string, options: readonly MentionOption[]) {
  const ids = new Set<string>()
  let unspaced: string | undefined
  for (const [pos, option] of mentionStarts(text, options)) {
    if (!option) continue
    if (findMentionPositions(text, option.name, options).includes(pos)) ids.add(option.id)
    else if (option.kind === 'member') unspaced ??= option.name
  }
  return { ids: [...ids], unspaced }
}
