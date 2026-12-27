import { tenantId } from '../../../domain/tenant.ts'
import { extname } from 'node:path'

import type { DatabaseClient } from '../../../infrastructure/postgres/database.ts'
import { ObjectNotFoundError, type ObjectStorage } from '../../../domain/object-storage.ts'
import type { PostgresAuthorizationService } from '../../authorization/postgres-authorization-service.ts'
import { authorizationDenied, isAuthorizationDenial, requestInvalid } from '../../../domain/authorization-errors.ts'
import { invalidRequest } from '../../../domain/request-errors.ts'
import type { FileMount, OriginalFileMount, RuntimeManifest } from '../../runtime/runtime-types.ts'
import { TEXT_EXTRACTOR_VERSIONS } from './artifact-text-preview.ts'

// Run 输入文件：校验本人可访问、准备挂载（解析文本与原始文件引用）、执行前复核与读取原始字节。
// 从 PostgresContentService 拆出（审核 30），对外入口仍由 PostgresContentService 转发。

/** 每次 Run 的输入文件上限：文件数与解析文本合计字节。 */
const maxRuntimeFiles = 5
const maxRuntimeTextBytes = 1024 * 1024

/** Originals mounted for bash: the accepted artifact formats plus the text and table uploads. */
const ORIGINAL_MOUNT_EXTENSIONS = new Set(['.xlsx', '.docx', '.pptx', '.pdf', '.png', '.jpg', '.jpeg', '.csv', '.txt', '.md', '.html', '.htm'])

interface RuntimeFileRow {
  workspaceId: string
  fileId: string
  /** Null for a binary artifact without extracted text (execution isolation 2b-4). */
  extractionId: string | null
  originalName: string
  mimeType: string
  textStorageKey: string | null
  textSha256: string | null
  sha256: string | null
  sizeBytes: number
  /** Set when the file is a run artifact version: the mount tells the Agent which artifact it revises. */
  artifactId: string | null
  artifactVersion: number | null
}

/**
 * One input file of a Run: its extracted text (when it has one) and a reference to its original
 * bytes. Which of the two are mounted is decided by the dispatcher from the final tool list:
 * originals only with bash (execution isolation 2b-4). No bytes travel through here.
 */
export interface PreparedRuntimeFile {
  fileId: string
  sourceName: string
  extractionId: string | null
  mount: FileMount | null
  original: OriginalFileMount | null
}

export class RuntimeInputFiles {
  private readonly database: DatabaseClient
  private readonly storage: ObjectStorage
  private readonly authorization: PostgresAuthorizationService

  constructor(database: DatabaseClient, storage: ObjectStorage, authorization: PostgresAuthorizationService) {
    this.database = database
    this.storage = storage
    this.authorization = authorization
  }

  /** 运行输入文件「可解析」谓词：启用预检与实际挂载必须使用同一份条件。 */
  /**
   * A file can be a Run input when it is clean, not removed, and either has extracted text, or is a
   * binary platform artifact (Office, PDF, image) that is mounted as its original file when bash is
   * assembled (execution isolation 2b-4). Uploads whose extraction failed stay unusable. Callers
   * left-join `fe` on a succeeded extraction of one of `TEXT_EXTRACTOR_VERSIONS`.
   */
  private runtimeFileReadyPredicate() {
    return this.database`
      and f.scan_status = 'clean'
      and f.removed_at is null
      and (
        fe.id is not null
        or exists (
          select 1 from artifact_versions bav
            join artifacts ba on ba.tenant_id = bav.tenant_id and ba.id = bav.artifact_id
           where bav.tenant_id = f.tenant_id and bav.file_object_id = f.id
             and ba.artifact_type in ('xlsx', 'docx', 'pptx', 'pdf', 'png', 'jpg')
        )
      )
    `
  }

  private async resolveRuntimeFile(input: { sessionId: string; fileId: string; userId: string }): Promise<RuntimeFileRow> {
    const [row] = await this.database<RuntimeFileRow[]>`
      select f.workspace_id as "workspaceId", f.id as "fileId", fe.id as "extractionId", f.original_name as "originalName",
             f.mime_type as "mimeType", fe.text_storage_key as "textStorageKey",
             fe.text_sha256 as "textSha256", f.sha256, f.size_bytes::integer as "sizeBytes",
             art.id as "artifactId", art.version_no as "artifactVersion"
        from file_objects f
        left join file_extractions fe on fe.tenant_id = f.tenant_id and fe.file_id = f.id
          and fe.status = 'succeeded' and fe.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
        join sessions target on target.tenant_id = f.tenant_id and target.id = ${input.sessionId}
        left join lateral (
          select a.id, av.version_no from artifact_versions av
          join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
           where av.tenant_id = f.tenant_id and av.file_object_id = f.id
           limit 1
        ) art on true
       where f.tenant_id = ${tenantId} and f.id = ${input.fileId}
         ${this.runtimeFileReadyPredicate()}
         and target.status = 'active'
         -- TW-10：团队会话是共享讨论——现任成员可在他人发起的会话中发起 Run；
         -- 个人会话仍限创建者。
         and (
           target.created_by = ${input.userId}
           or exists (
             select 1 from workspaces tw
               join workspace_members twm
                 on twm.tenant_id = tw.tenant_id and twm.workspace_id = tw.id
                and twm.user_id = ${input.userId}
              where tw.tenant_id = target.tenant_id and tw.id = target.workspace_id
                and tw.workspace_type = 'team' and tw.status = 'active'
           )
         )
         -- 文件必须与目标会话同空间（批次 1/A1）：作者身份不授予跨空间读取权。
         and f.workspace_id = target.workspace_id
         and (
           f.session_id = target.id
           -- 同空间本人的其他会话附件可复用；跨空间的本人会话附件同样拒绝。
           or f.session_id in (
             select id from sessions own
              where own.tenant_id = ${tenantId} and own.created_by = ${input.userId}
           )
           -- TW-10：同一团队空间内其它共享会话的附件——讨论对全员可见，附件同属
           -- 共享内容；跨空间的他人会话附件仍不可挂载。
           or exists (
             select 1 from sessions fs
               join workspaces fw on fw.tenant_id = fs.tenant_id and fw.id = fs.workspace_id
              where fs.tenant_id = f.tenant_id and fs.id = f.session_id
                and fs.workspace_id = target.workspace_id
                and fw.workspace_type = 'team' and fw.status = 'active'
           )
           -- 空间共享文件（session_id 为空）。刻意限定 session_id is null：挂在**其他
           -- 空间**会话下的附件不属于本空间共享讨论，成员身份不得成为读取依据
           -- （方案 §5/AC-10 口径在同空间共享模型下保留对跨空间附件的隔离）。
           or (
             f.session_id is null
             and f.workspace_id = target.workspace_id
             and exists (
               select 1 from workspaces w
                where w.tenant_id = f.tenant_id and w.id = f.workspace_id and w.status = 'active'
                  and (
                    (w.workspace_type = 'personal' and w.created_by = ${input.userId})
                    or (
                      w.workspace_type = 'team'
                      and exists (
                        select 1 from workspace_members wm
                         where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id
                           and wm.user_id = ${input.userId}
                      )
                    )
                  )
             )
           )
         )
    `
    if (!row) throw authorizationDenied(`文件不存在、不可访问或解析未成功：${input.fileId}`)
    // Recheck current identity AND source-space access before reading bytes.
    // This does not trust cached role/data-scope values from the creating request.
    try {
      await this.authorization.authorizeWorkbench({ userId: input.userId, workspaceId: row.workspaceId })
    } catch (error) {
      if (isAuthorizationDenial(error)) throw authorizationDenied('文件不存在、不可访问或解析未成功')
      throw error
    }
    return row
  }

  /** Reauthorize immutable inputs without loading or replacing their snapshotted bytes. */
  async recheckRuntimeFiles(manifest: RuntimeManifest): Promise<void> {
    if (manifest.session_id === null && manifest.input.file_mounts.length) {
      throw authorizationDenied('无 Session Task 尚未固定输入文件归属')
    }
    for (const mount of manifest.input.file_mounts) {
      const row = await this.resolveRuntimeFile({
        sessionId: manifest.session_id!, fileId: mount.file_id, userId: manifest.user_context.user_id,
      })
      if (row.textSha256 !== mount.content_sha256) throw authorizationDenied('输入文件解析版本已变化，不能执行旧快照')
    }
  }

  async prepareRuntimeFiles(input: {
    sessionId: string
    fileIds: string[]
    userId: string
    /**
     * 附件跨轮延续：上一轮的会话附件（listCarriedSessionFileIds）。只在剩余名额与解析文本额度内
     * 挂载；不可访问、已移除、没有解析文本或超出额度的跳过，不使本轮失败。显式文件仍按原规则
     * 失败即拒绝。
     */
    carriedFileIds?: string[]
    /**
     * GC-S3：`fileIds` 取自提问那次执行，回答的人不能换掉附件；已移除、不再可用或存储里已没有解析文本的跳过，
     * 由调用方告诉 Agent 缺了哪份。其他读取错误照常抛出。
     */
    skipUnavailable?: boolean
  }): Promise<PreparedRuntimeFile[]> {
    const fileIds = [...new Set(input.fileIds.map(id => id.trim()).filter(Boolean))]
    if (fileIds.length > maxRuntimeFiles) throw invalidRequest('每次 Run 最多分析 5 个文件')
    const prepared: PreparedRuntimeFile[] = []
    let totalBytes = 0
    for (const [index, fileId] of fileIds.entries()) {
      const row = await this.resolveRuntimeFile({ sessionId: input.sessionId, fileId, userId: input.userId })
        .catch((error: unknown) => {
          if (input.skipUnavailable && isAuthorizationDenial(error)) return null
          throw error
        })
      if (!row) continue
      const file = await this.toPreparedRuntimeFile(row, index).catch((error: unknown) => {
        if (input.skipUnavailable && error instanceof ObjectNotFoundError) return null
        throw error
      })
      if (!file) continue
      totalBytes += file.textBytes
      if (totalBytes > maxRuntimeTextBytes) throw invalidRequest('本次 Run 的文件解析文本合计超过 1 MB，请减少或拆分文件')
      prepared.push(file.prepared)
    }
    for (const fileId of input.carriedFileIds ?? []) {
      if (prepared.length >= maxRuntimeFiles) break
      if (fileIds.includes(fileId)) continue
      const row = await this.resolveRuntimeFile({ sessionId: input.sessionId, fileId, userId: input.userId })
        .catch((error: unknown) => {
          if (isAuthorizationDenial(error)) return null
          throw error
        })
      if (!row?.textStorageKey) continue
      const file = await this.toPreparedRuntimeFile(row, prepared.length)
      if (totalBytes + file.textBytes > maxRuntimeTextBytes) continue
      totalBytes += file.textBytes
      prepared.push(file.prepared)
    }
    return prepared
  }

  private async toPreparedRuntimeFile(row: RuntimeFileRow, index: number): Promise<{ prepared: PreparedRuntimeFile; textBytes: number }> {
    const safeName = safeMountName(row.originalName, index)
    const revision = row.artifactId && row.artifactVersion
      ? { artifact_revision: { artifact_id: row.artifactId, version: row.artifactVersion } }
      : {}
    let mount: FileMount | null = null
    let textBytes = 0
    if (row.textStorageKey && row.textSha256) {
      const content = (await this.storage.get(row.textStorageKey)).toString('utf8')
      textBytes = Buffer.byteLength(content)
      mount = {
        file_id: row.fileId,
        mount_path: `/workspace/input/${safeName}.txt`,
        access: 'read_only',
        source_name: row.originalName,
        media_type: row.mimeType,
        content_sha256: row.textSha256,
        content,
        ...revision,
      }
    }
    const extension = extname(row.originalName).toLowerCase()
    const original: OriginalFileMount | null = row.sha256 && ORIGINAL_MOUNT_EXTENSIONS.has(extension) && row.sizeBytes > 0
      ? {
          file_id: row.fileId,
          mount_path: `/workspace/input/original/${safeName}${extension}`,
          access: 'read_only',
          source_name: row.originalName,
          media_type: row.mimeType,
          sha256: row.sha256,
          size_bytes: row.sizeBytes,
          ...revision,
        }
      : null
    return {
      prepared: { fileId: row.fileId, sourceName: row.originalName, extractionId: row.extractionId, mount, original },
      textBytes,
    }
  }

  /**
   * 附件跨轮延续：本轮没有选择文件时，沿用本人在该会话最近一轮有输入文件的执行所用的会话附件，
   * 追问仍能就同一文件作答；那一轮本身是延续来的也照样沿用，因此会一直延续到用户发送新文件为止。
   * 只取上传到本会话的附件；成果版本经“继续修改”显式引用，不隐式延续；他人在共享会话中发送的
   * 附件不带入。本轮选择了文件时调用方不调用本方法，避免“这个文件”指代不清。
   *
   * `ownUploadsOnly`（群聊讨论，GC-S2）：回复 Agent 时可以带上其他成员上传的附件，这里只沿用本人上传的，
   * 并跳过只含他人附件的执行，否则下次 @Agent 会不知不觉带上别人的文件。回复可以跨讨论，因此本人上传到
   * 同一群其他讨论的附件也沿用。
   *
   * `beforeRunId`：排队后才执行的提问只看它之前的执行，排队期间发出的附件不带入。
   */
  async listCarriedSessionFileIds(input: { sessionId: string; userId: string; ownUploadsOnly?: boolean; beforeRunId?: string }): Promise<string[]> {
    const ownUploadsOnly = input.ownUploadsOnly === true
    const rows = await this.database<{ fileId: string }[]>`
      with latest as (
        select r.id from runs r
         where r.tenant_id = ${tenantId} and r.session_id = ${input.sessionId}
           and r.requested_by = ${input.userId}
           and r.removed_at is null
           ${input.beforeRunId ? this.database`and (r.created_at, r.id) < (select b.created_at, b.id from runs b where b.tenant_id = ${tenantId} and b.id = ${input.beforeRunId})` : this.database``}
           and exists (
             select 1 from run_input_files any_input
               join file_objects input_file on input_file.tenant_id = any_input.tenant_id and input_file.id = any_input.file_id
              where any_input.tenant_id = r.tenant_id and any_input.run_id = r.id
                and (
                  not ${ownUploadsOnly}::boolean
                  or input_file.session_id is null
                  or input_file.uploaded_by = ${input.userId}
                  or exists (
                    select 1 from artifact_versions input_version
                     where input_version.tenant_id = input_file.tenant_id and input_version.file_object_id = input_file.id
                  )
                )
           )
         order by r.created_at desc, r.id desc
         limit 1
      )
      select rif.file_id as "fileId"
        from latest
        join run_input_files rif on rif.tenant_id = ${tenantId} and rif.run_id = latest.id
        join file_objects f on f.tenant_id = rif.tenant_id and f.id = rif.file_id
       where f.removed_at is null
         and case when ${ownUploadsOnly}::boolean
               then f.session_id is not null and f.uploaded_by = ${input.userId}
               else f.session_id = ${input.sessionId} end
         and not exists (
           select 1 from artifact_versions av
            where av.tenant_id = f.tenant_id and av.file_object_id = f.id
         )
       group by rif.file_id
       order by min(rif.created_at), rif.file_id
    `
    return rows.map(row => row.fileId)
  }

  /**
   * 一次执行用过的输入文件（含已移除的）：取它所有 Attempt 的并集，审批恢复的 Attempt 不重新登记输入文件。
   */
  async listRunInputFiles(runId: string): Promise<Array<{ id: string; name: string }>> {
    return this.database<Array<{ id: string; name: string }>>`
      select f.id, f.original_name as name
        from run_input_files rif
        join file_objects f on f.tenant_id = rif.tenant_id and f.id = rif.file_id
       where rif.tenant_id = ${tenantId} and rif.run_id = ${runId}
       group by f.id, f.original_name
       order by min(rif.created_at), f.id
    `
  }

  /**
   * 执行隔离 2b-4：Runtime Adapter 在 Attempt 开始时读取原始文件。只读已绑定到该 Run 的输入
   * （run_input_files；恢复执行的新 Attempt 沿用同一 Run 的绑定），且文件仍干净、未移除；
   * 摘要与大小由调用方按 Manifest 校验。
   */
  async readRuntimeOriginal(manifest: RuntimeManifest, fileId: string): Promise<Buffer> {
    const [row] = await this.database<{ storageKey: string }[]>`
      select f.storage_key as "storageKey"
        from run_input_files rif
        join file_objects f on f.tenant_id = rif.tenant_id and f.id = rif.file_id
       where rif.tenant_id = ${tenantId} and rif.run_id = ${manifest.run_id} and rif.file_id = ${fileId}
         and f.scan_status = 'clean' and f.removed_at is null
       limit 1
    `
    if (!row) throw authorizationDenied('输入文件不属于本次运行或已不可用')
    return this.storage.get(row.storageKey)
  }

  /**
   * AG-03 启用预检：fileIds 必须可挂载到该空间由该用户发起的运行。
   * 谓词与 prepareRuntimeFiles 同口径——扫描通过、未删除、解析成功，且
   * 满足三类访问之一：本人会话附件（自动任务会话由 owner 创建，「目标
   * 会话」与「本人其它会话」两分支在此合一）、任务空间内团队共享会话
   * 附件、空间共享文件（含空间 active + 个人属主/团队成员校验）。
   * 运行时 prepareRuntimeFiles 仍会逐次复核，此处只是让「启用即不可行」
   * 的配置在启用时报错而不是首次触发才失败。
   */
  async assertRuntimeFileAccess(input: {
    fileIds: string[]
    userId: string
    workspaceId: string
    tenantId: string
  }): Promise<void> {
    const fileIds = [...new Set(input.fileIds.map(id => id.trim()).filter(Boolean))]
    if (fileIds.length === 0) return
    if (fileIds.length > 5) throw requestInvalid('自动任务最多引用 5 个文件')
    for (const fileId of fileIds) {
      const [row] = await this.database<{ id: string }[]>`
        select f.id
          from file_objects f
          left join file_extractions fe on fe.tenant_id = f.tenant_id and fe.file_id = f.id
            and fe.status = 'succeeded' and fe.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
          join workspaces target on target.tenant_id = f.tenant_id and target.id = ${input.workspaceId}
         where f.tenant_id = ${input.tenantId} and f.id = ${fileId}
           ${this.runtimeFileReadyPredicate()}
           and target.status = 'active'
           and (
             (target.workspace_type = 'personal' and target.created_by = ${input.userId})
             or (
               target.workspace_type = 'team'
               and exists (
                 select 1 from workspace_members target_member
                  where target_member.tenant_id = target.tenant_id
                    and target_member.workspace_id = target.id
                    and target_member.user_id = ${input.userId}
               )
             )
           )
           and (
             -- 与实际挂载（resolveRuntimeFile）同口径：本人会话附件也必须与目标
             -- 空间同空间，跨空间的本人附件在启用预检阶段就应被拒（评审 M6）。
             (f.workspace_id = ${input.workspaceId}
               and f.session_id in (
                 select id from sessions own
                  where own.tenant_id = ${input.tenantId} and own.created_by = ${input.userId}
               ))
             or exists (
               select 1 from sessions fs
                 join workspaces fw on fw.tenant_id = fs.tenant_id and fw.id = fs.workspace_id
                where fs.tenant_id = f.tenant_id and fs.id = f.session_id
                  and fs.workspace_id = ${input.workspaceId}
                  and fw.workspace_type = 'team' and fw.status = 'active'
             )
             or (
               f.session_id is null
               and f.workspace_id = ${input.workspaceId}
               and exists (
                 select 1 from workspaces w
                  where w.tenant_id = f.tenant_id and w.id = f.workspace_id and w.status = 'active'
                    and (
                      (w.workspace_type = 'personal' and w.created_by = ${input.userId})
                      or (
                        w.workspace_type = 'team'
                        and exists (
                          select 1 from workspace_members wm
                           where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id
                             and wm.user_id = ${input.userId}
                        )
                      )
                    )
               )
             )
           )
         limit 1
      `
      if (!row) throw requestInvalid(`任务输入文件不存在、不可访问或解析未成功：${fileId}`)
    }
  }
}

function safeMountName(name: string, index: number) {
  const stem = name.replace(/\.[^.]+$/, '').replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 50) || 'document'
  return `${String(index + 1).padStart(2, '0')}-${stem}`
}
