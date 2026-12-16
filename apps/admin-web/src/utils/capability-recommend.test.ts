import { expect, it } from 'vitest'

import { recommendByText, textTerms } from './capability-recommend'

it('中文按相邻两字切分，英文按整词，忽略常见虚词', () => {
  expect([...textTerms('质量异常 SPC 助手')]).toEqual(['spc', '质量', '量异', '异常'])
})

it('按重合度推荐，达不到下限的不推荐', () => {
  const skills = [
    { name: '天气查询', text: '查询城市天气' },
    { name: 'SPC 统计过程控制', text: '质量统计 过程控制 异常判异' },
    { name: '8D 报告撰写', text: '质量异常 8D 报告' },
  ]
  const picked = recommendByText('质量异常分析助手：分析质量异常并给出 8D 报告', skills, item => `${item.name} ${item.text}`)
  expect(picked.map(item => item.name)).toEqual(['8D 报告撰写', 'SPC 统计过程控制'])
  expect(recommendByText('', skills, item => item.name)).toEqual([])
})
