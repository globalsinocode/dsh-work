/** 验证与发布的输入上限：服务端校验与管理端表单（经 GET /agent-limits 下发）共用。 */
export const AGENT_RELEASE_LIMITS = {
  /** 自定义测试问题条数。 */
  maxTestCases: 20,
  /** 每条自定义测试问题的字数。 */
  maxTestCaseChars: 2000,
  /** 判定说明、发布说明的字数。 */
  maxNoteChars: 2000,
} as const
