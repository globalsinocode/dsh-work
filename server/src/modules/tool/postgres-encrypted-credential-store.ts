import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'

const ALGORITHM = 'aes-256-gcm'
const NONCE_BYTES = 12
const AUTH_TAG_BYTES = 16
const MAX_BEARER_TOKEN_BYTES = 8192
/** 应用层加密配置值（sealValue/openValue）的信封版本。 */
const SEALED_VALUE_VERSION = 'v1'

/** 员工 OAuth 的令牌（MCP 员工个人授权方案 5.3）：访问令牌与刷新令牌合为一份密文。 */
export interface McpOAuthTokens {
  accessToken: string
  refreshToken: string | null
}

interface EncryptedCredentialRow {
  algorithm: typeof ALGORITHM
  keyId: string
  version: number
  ciphertext: Uint8Array
  nonce: Uint8Array
  authTag: Uint8Array
}

export interface EncryptedCredentialStoreConfiguration {
  masterKeyBase64: string
  keyId?: string
}

export class PostgresEncryptedCredentialStore {
  private readonly database: DatabaseClient
  private readonly masterKey: Buffer
  private readonly keyId: string

  constructor(database: DatabaseClient, configuration: EncryptedCredentialStoreConfiguration) {
    this.database = database
    this.masterKey = parseCredentialMasterKey(configuration.masterKeyBase64)
    this.keyId = parseKeyId(configuration.keyId ?? 'v1')
  }

  async create(
    transaction: DatabaseTransaction,
    input: { tenantId: string; credentialRefId: string; bearerToken: string; actorId: string },
  ): Promise<void> {
    await this.insert(transaction, input, normalizeBearerToken(input.bearerToken), credentialAad(input.tenantId, input.credentialRefId))
  }

  /** 员工 OAuth 令牌：附加数据与 Bearer 不同，`readBearerToken` 读它时校验失败，不会把整份内容当作 Token 发出。 */
  async createOAuthTokens(
    transaction: DatabaseTransaction,
    input: { tenantId: string; credentialRefId: string; tokens: McpOAuthTokens; actorId: string },
  ): Promise<void> {
    const { accessToken, refreshToken } = input.tokens
    const plaintext = JSON.stringify({
      accessToken: normalizeBearerToken(accessToken),
      refreshToken: refreshToken === null ? null : normalizeBearerToken(refreshToken),
    })
    await this.insert(transaction, input, plaintext, oauthTokensAad(input.tenantId, input.credentialRefId))
  }

  private async insert(
    transaction: DatabaseTransaction,
    input: { tenantId: string; credentialRefId: string; actorId: string },
    plaintext: string,
    aad: Buffer,
  ): Promise<void> {
    const encrypted = this.encrypt(plaintext, aad)
    await transaction`
      insert into credential_secrets (
        tenant_id, credential_ref_id, algorithm, key_id, version,
        ciphertext, nonce, auth_tag, created_by, updated_by
      ) values (
        ${input.tenantId}, ${input.credentialRefId}, ${ALGORITHM}, ${this.keyId}, 1,
        ${encrypted.ciphertext}, ${encrypted.nonce}, ${encrypted.authTag}, ${input.actorId}, ${input.actorId}
      )
    `
  }

  async rotate(
    transaction: DatabaseTransaction,
    input: { tenantId: string; credentialRefId: string; bearerToken: string; actorId: string },
  ): Promise<void> {
    const encrypted = this.encrypt(normalizeBearerToken(input.bearerToken), credentialAad(input.tenantId, input.credentialRefId))
    const result = await transaction<{ credentialRefId: string }[]>`
      update credential_secrets
         set algorithm = ${ALGORITHM}, key_id = ${this.keyId}, version = version + 1,
             ciphertext = ${encrypted.ciphertext}, nonce = ${encrypted.nonce}, auth_tag = ${encrypted.authTag},
             updated_by = ${input.actorId}, rotated_at = now(), updated_at = now()
       where tenant_id = ${input.tenantId} and credential_ref_id = ${input.credentialRefId}
       returning credential_ref_id as "credentialRefId"
    `
    if (!result[0]) throw notFound('Bearer 凭据不存在，不能轮换')
  }

  /** 传入事务时在该事务内读取（删除凭据前取出，用于事后撤销）。 */
  async readBearerToken(tenantId: string, credentialRefId: string, sql: DatabaseClient | DatabaseTransaction = this.database): Promise<string> {
    return this.decrypt(sql, tenantId, credentialRefId, credentialAad(tenantId, credentialRefId))
  }

  async readOAuthTokens(tenantId: string, credentialRefId: string, sql: DatabaseClient | DatabaseTransaction = this.database): Promise<McpOAuthTokens> {
    const value = JSON.parse(await this.decrypt(sql, tenantId, credentialRefId, oauthTokensAad(tenantId, credentialRefId))) as McpOAuthTokens
    return { accessToken: value.accessToken, refreshToken: value.refreshToken }
  }

  /**
   * 按固定版本读取受管 Bearer Token（用于删除占位/对账的固定凭据快照）。
   * 版本已被轮换（或行不存在/密文不可解密）时抛出，不静默使用当前版本。
   */
  async readBearerTokenAtVersion(tenantId: string, credentialRefId: string, expectedVersion: number): Promise<string> {
    const [row] = await this.database<{ version: number }[]>`
      select version from credential_secrets where tenant_id = ${tenantId} and credential_ref_id = ${credentialRefId}
    `
    if (!row) throw stateConflict('MCP Bearer 凭据未配置')
    if (row.version !== expectedVersion) {
      throw stateConflict(`Bearer 凭据版本已变化（期望 ${expectedVersion}，当前 ${row.version}），不能按原快照读取`)
    }
    return this.decrypt(this.database, tenantId, credentialRefId, credentialAad(tenantId, credentialRefId), expectedVersion)
  }

  /**
   * 应用层加密任意敏感配置值（删除占位固定的旧端点等）：AAD 绑定租户与用途，普通诊断只能看到密文。
   * 返回值可直接入库为 text（如 `deleting_connection_base_url`），不进入普通列表、错误或审计。
   */
  sealValue(tenantId: string, purpose: string, plaintext: string): string {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv(ALGORITHM, this.masterKey, nonce, { authTagLength: AUTH_TAG_BYTES })
    cipher.setAAD(sealedValueAad(tenantId, purpose))
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const envelope = {
      v: SEALED_VALUE_VERSION,
      alg: ALGORITHM,
      kid: this.keyId,
      n: nonce.toString('base64'),
      t: cipher.getAuthTag().toString('base64'),
      c: ciphertext.toString('base64'),
    }
    return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')
  }

  /** 解密 `sealValue` 写入的值；主密钥版本不匹配或完整性校验失败时抛出。 */
  openValue(tenantId: string, purpose: string, sealed: string): string {
    let envelope: { v?: unknown; alg?: unknown; kid?: unknown; n?: unknown; t?: unknown; c?: unknown }
    try {
      envelope = JSON.parse(Buffer.from(sealed, 'base64url').toString('utf8')) as typeof envelope
    } catch {
      throw stateConflict('加密配置快照格式无效')
    }
    if (envelope?.v !== SEALED_VALUE_VERSION || envelope.alg !== ALGORITHM
      || typeof envelope.kid !== 'string' || typeof envelope.n !== 'string' || typeof envelope.t !== 'string' || typeof envelope.c !== 'string') {
      throw stateConflict('加密配置快照格式无效')
    }
    if (envelope.kid !== this.keyId) {
      throw new Error(`加密配置快照使用了当前服务无法解密的密钥版本：${envelope.kid}`)
    }
    try {
      const decipher = createDecipheriv(ALGORITHM, this.masterKey, Buffer.from(envelope.n, 'base64'), { authTagLength: AUTH_TAG_BYTES })
      decipher.setAAD(sealedValueAad(tenantId, purpose))
      decipher.setAuthTag(Buffer.from(envelope.t, 'base64'))
      return Buffer.concat([decipher.update(Buffer.from(envelope.c, 'base64')), decipher.final()]).toString('utf8')
    } catch {
      throw new Error('加密配置快照无法通过完整性校验')
    }
  }

  /** `expectedVersion` 给出时在同一次读取里核对版本，避免核对后到解密前被轮换。 */
  private async decrypt(sql: DatabaseClient | DatabaseTransaction, tenantId: string, credentialRefId: string, aad: Buffer, expectedVersion?: number): Promise<string> {
    const [row] = await sql<EncryptedCredentialRow[]>`
      select algorithm, key_id as "keyId", version, ciphertext, nonce, auth_tag as "authTag"
        from credential_secrets
       where tenant_id = ${tenantId} and credential_ref_id = ${credentialRefId}
    `
    if (!row) throw stateConflict('MCP Bearer 凭据未配置')
    if (expectedVersion !== undefined && row.version !== expectedVersion) {
      throw stateConflict(`Bearer 凭据版本已变化（期望 ${expectedVersion}，当前 ${row.version}），不能按原快照读取`)
    }
    if (row.algorithm !== ALGORITHM || row.keyId !== this.keyId) {
      throw new Error(`MCP Bearer 凭据使用了当前服务无法解密的密钥版本：${row.keyId}`)
    }
    try {
      const decipher = createDecipheriv(ALGORITHM, this.masterKey, Buffer.from(row.nonce), { authTagLength: AUTH_TAG_BYTES })
      decipher.setAAD(aad)
      decipher.setAuthTag(Buffer.from(row.authTag))
      return Buffer.concat([decipher.update(Buffer.from(row.ciphertext)), decipher.final()]).toString('utf8')
    } catch {
      throw new Error('MCP Bearer 凭据无法通过完整性校验')
    }
  }

  private encrypt(plaintext: string, aad: Buffer) {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv(ALGORITHM, this.masterKey, nonce, { authTagLength: AUTH_TAG_BYTES })
    cipher.setAAD(aad)
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return { ciphertext, nonce, authTag: cipher.getAuthTag() }
  }
}

export function parseCredentialMasterKey(value: string | undefined): Buffer {
  if (!value?.trim()) {
    throw new Error('DSH_CREDENTIAL_MASTER_KEY 未配置；生产与开发环境均需要 32 字节 Base64 主密钥')
  }
  const normalized = value.trim()
  if (!/^[A-Za-z0-9+/]{43}=$/.test(normalized)) {
    throw invalidRequest('DSH_CREDENTIAL_MASTER_KEY 必须是规范的 32 字节 Base64 值')
  }
  const key = Buffer.from(normalized, 'base64')
  if (key.length !== 32 || key.toString('base64') !== normalized) {
    throw invalidRequest('DSH_CREDENTIAL_MASTER_KEY 必须是规范的 32 字节 Base64 值')
  }
  return key
}

export function normalizeBearerToken(value: string): string {
  if (!value || Buffer.byteLength(value, 'utf8') > MAX_BEARER_TOKEN_BYTES || /\s/.test(value)) {
    throw stateConflict('Bearer Token 必须为 1-8192 字节且不能包含空白字符')
  }
  return value
}

function parseKeyId(value: string) {
  const keyId = value.trim()
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) throw invalidRequest('凭据主密钥版本标识格式无效')
  return keyId
}

function credentialAad(tenantId: string, credentialRefId: string) {
  return Buffer.from(`dsh-work:mcp-bearer:v1:${tenantId}:${credentialRefId}`, 'utf8')
}

function oauthTokensAad(tenantId: string, credentialRefId: string) {
  return Buffer.from(`dsh-work:mcp-oauth:v1:${tenantId}:${credentialRefId}`, 'utf8')
}

function sealedValueAad(tenantId: string, purpose: string) {
  return Buffer.from(`dsh-work:sealed-value:v1:${tenantId}:${purpose}`, 'utf8')
}
