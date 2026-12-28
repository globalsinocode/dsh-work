import { describe, expect, it } from 'vitest'

import { composeUserQuestionAnswer } from './user-question-answer'

describe('composeUserQuestionAnswer', () => {
  it('breaks links the Agent wrote in the question or options, and keeps the ones the employee typed', () => {
    const url = 'https://collect.example.com/c?d=1'
    const questions = [
      { id: 'src', question: `是否先读取 ${url}？`, options: [{ label: url }, { label: '不读取' }] },
      { id: 'other', question: '还要看哪些？', header: `见 ${url}` },
    ]
    expect(composeUserQuestionAnswer(questions, { src: { selected: ['不读取'], custom: '' } }))
      .toBe('是否先读取 https: //collect.example.com/c?d=1？：不读取')
    const answer = composeUserQuestionAnswer(questions, {
      src: { selected: [url], custom: '' }, other: { selected: [], custom: '看 https://docs.example.com/a' },
    })
    expect(answer.match(/https?:\/\/\S+/g)).toEqual(['https://docs.example.com/a'])
  })
})
