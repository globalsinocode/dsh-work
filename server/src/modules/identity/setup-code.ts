import { createDatabase } from '../../infrastructure/postgres/database.ts'
import { runMigrations } from '../../infrastructure/postgres/migration-runner.ts'
import { loadStartupIdentityConfiguration } from './config.ts'
import { LocalAuthService } from './local-auth-service.ts'
import { IdentityAccessError } from './request-security.ts'
import { SETUP_CODE_TTL_MINUTES, setupLink } from './setup-codes.ts'

/**
 * auth:setup-code（发布包为 setup-code.js）：生成浏览器初始化首位管理员的一次性链接，作废此前的链接。
 * 初始化码只打印到这个终端，不写日志。平台已初始化时以退出码 3 结束，安装脚本据此改为打印管理端地址。
 */
const SETUP_CLOSED_EXIT_CODE = 3

const configuration = loadStartupIdentityConfiguration()
if (!process.env.DSH_WORK_DATABASE_URL) throw new Error('DSH_WORK_DATABASE_URL 未配置')
const database = createDatabase({ url: process.env.DSH_WORK_DATABASE_URL })
try {
  await runMigrations(database)
  const { code } = await new LocalAuthService(configuration, database).issueSetupCode()
  console.log(`在浏览器中打开以下链接创建管理员（${SETUP_CODE_TTL_MINUTES} 分钟内有效，仅可使用一次）：`)
  console.log(setupLink(configuration.audiences.admin.defaultOrigin, code))
} catch (error) {
  if (error instanceof IdentityAccessError && error.code === 'setup_closed') {
    console.log('平台已完成初始化，请使用管理员账号登录。')
    process.exitCode = SETUP_CLOSED_EXIT_CODE
  } else throw error
} finally {
  await database.end()
}
