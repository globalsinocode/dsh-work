import { describe, expect, it } from 'vitest'

import { colleagueMentionOptions, mentionsUser, readMentions, splitMentions, type MentionOption } from './mentions'

describe('mentions (D38)', () => {
  it('builds colleague options without the current user and splits submitted mentions', () => {
    const options = colleagueMentionOptions([
      { userId: 'U1', displayName: '林岚' },
      { userId: 'U2', displayName: '周航' },
    ], 'U1')
    expect(options).toEqual([{ id: 'user:U2', name: '周航', kind: 'member' }])
    expect(splitMentions(['wam-2', 'user:U2', 'wam-1'])).toEqual({ agentMemberIds: ['wam-2', 'wam-1'], userIds: ['U2'] })
    expect(splitMentions(undefined)).toEqual({ agentMemberIds: [], userIds: [] })
  })

  it('reads mentions typed without the menu, and reports a colleague name with no space after it', () => {
    const options: MentionOption[] = [
      { id: 'wam-1', name: '林岚助手', kind: 'agent' },
      { id: 'user:U1', name: '林岚', kind: 'member' },
      { id: 'user:U2', name: '周航', kind: 'member' },
    ]
    expect(readMentions('请 @周航 核对，@林岚。', options)).toEqual({ ids: ['user:U2', 'user:U1'], unspaced: undefined })
    expect(readMentions('@周航帮忙核对', options)).toEqual({ ids: [], unspaced: '周航' })
    // 同一处取最长的名称；Agent 名后漏空格不提示，补充说明不会交给它。
    expect(readMentions('@林岚助手 在算，@林岚助手在算', options)).toEqual({ ids: ['wam-1'], unspaced: undefined })
    expect(readMentions('a@周航 与 @赵敏', options)).toEqual({ ids: [], unspaced: undefined })
  })

  it('detects a message that mentions the given user', () => {
    expect(mentionsUser({ mentionedUserIds: ['U1'] }, 'U1')).toBe(true)
    expect(mentionsUser({ mentionedUserIds: ['U2'] }, 'U1')).toBe(false)
    expect(mentionsUser({}, 'U1')).toBe(false)
  })
})
