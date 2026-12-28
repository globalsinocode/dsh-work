import { tenantId } from '../../../domain/tenant.ts'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { extname, resolve } from 'node:path'

import type { Artifact, Workspace, WorkspaceFile } from '../../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import type { PostgresAuthorizationService } from '../../authorization/postgres-authorization-service.ts'
import { authorizationDenied, canReadWorkspaceObject, isAuthorizationDenial, requestInvalid, workspaceAccessDenied } from '../../../domain/authorization-errors.ts'
import type { RuntimeManifest } from '../../runtime/runtime-types.ts'
import { isAdminRunPurpose } from '../../runtime/runtime-types.ts'
import { insertTeamWorkspaceRows } from './team-workspace-rows.ts'
import { BaselineFileSafetyScanner, type FileSafetyScannerPort } from './file-safety-scanner.ts'
import { extractDocumentOffThread } from './document-extraction-runner.ts'
import {
  BINARY_TEXT_TYPES, CONTAINER_EXTRACTOR_VERSION, extractionFailureSuggestion,
  type ArtifactTextExtraction, type ArtifactTextExtractorPort, type BinaryTextType,
} from './container-artifact-text-extractor.ts'
import {
  SERVICE_EXTRACTOR_VERSION,
  TEXT_EXTRACTOR_VERSIONS,
  withTextPreview,
  type ArtifactTextPreviewState,
} from './artifact-text-preview.ts'
import {
  ARTIFACT_LIMITS, artifactFormat, checkArtifactContent, checkArtifactName, displayArtifactName, isTextArtifactType,
  type ArtifactSkipReason,
} from './artifact-file-policy.ts'
import { PostgresWorkspaceService, readableWorkspacePredicate, type WorkspaceType } from './postgres-workspace-service.ts'
import { RuntimeInputFiles, type PreparedRuntimeFile } from './runtime-input-files.ts'
import { workspaceStateConflict } from './workspace-state-conflict-error.ts'
import { recordWorkspaceActivity } from './workspace-activity-writer.ts'
import { invalidRequest, RequestError, stateConflict } from '../../../domain/request-errors.ts'
import type { ObjectStorage } from '../../../domain/object-storage.ts'
import { assertRealWorkspaceDirectory } from '../../../infrastructure/storage/workspace-directory.ts'
import { formatMonthDayTimeZh } from '../../../domain/date-format.ts'

const allowedExtensions = new Set(['.pdf', '.docx', '.xlsx', '.csv', '.txt', '.md'])

interface FileRow {
  id: string
  storageKey: string
  originalName: string
  mimeType: string
  sizeBytes: string | number
  createdAt: Date
  uploadedBy: string
  workspaceId: string
}

export interface WorkspaceFileSummary {
  id: string
  name: string
  type: string
  size: string
  uploadedBy: string
  uploadedAt: string
  scanStatus: string
  /** 展示版本的解析状态（评审低1）：scanStatus 仅指安全扫描。 */
  parseStatus: string
  removable: boolean
  canDownload: boolean
  /** 可引用给 Agent = 扫描通过且展示版本解析成功。 */
  canReference: boolean
  /** 逻辑文件 ID（TW-07）：同一逻辑文件的所有版本共享它。 */
  logicalFileId: string
  /** 本行对应的版本号（列表返回最新有效版本）。 */
  versionNo: number
  /** 逻辑文件下的版本总数（含失败版本，用于追溯）。 */
  versionCount: number
}

export interface WorkspaceFilePage {
  items: WorkspaceFileSummary[]
  nextCursor: string | null
}

/** One immutable object pinned to a logical file version (TW-07 / AC-13). */
export interface WorkspaceFileVersionSummary {
  versionNo: number
  /** Immutable `file_objects.id` used for download and run references. */
  fileId: string
  logicalFileId: string
  name: string
  type: string
  size: string
  note: string | null
  uploadedBy: string
  uploadedAt: string
  scanStatus: string
  parseStatus: string
  /**
   * True for the version the file list currently displays for this logical file:
   * the highest successfully-parsed version, or the highest version when none
   * parsed. Note this can be true while `latestVersionNo` is 0 (a backfilled file
   * whose historical parse never succeeded), so do not compare the two fields.
   */
  current: boolean
  canDownload: boolean
}

export interface WorkspaceFileVersionPage {
  logicalFileId: string
  name: string
  status: string
  latestVersionNo: number
  versionCount: number
  items: WorkspaceFileVersionSummary[]
}

export interface UploadedWorkspaceFileVersion {
  id: string
  logicalFileId: string
  versionNo: number
  name: string
  type: string
  size: string
  uploadedBy: string
  uploadedAt: string
  extractionStatus: 'succeeded'
}

export type PersonalFileSource = 'material' | 'attachment' | 'artifact'
/** 2b-5: an Office/PDF artifact version's extracted text for preview, or why there is none. */
export type ArtifactTextPreview =
  | { status: 'available'; type: BinaryTextType; text: string; pageCount: number | null; sheetCount: number | null; rowCount: number | null }
  | { status: 'failed'; type: BinaryTextType; message: string }
  | { status: 'pending'; type: BinaryTextType }

export interface PersonalFileSummary {
  id: string
  name: string
  type: string
  size: string
  createdAt: string
  source: PersonalFileSource
  sessionId: string | null
  sourceSessionState: 'active' | 'removed' | null
  artifactId: string | null
  version: number | null
  scanStatus: string
  parseStatus: string
  canDownload: boolean
  canReference: boolean
  removable: boolean
}
export interface PersonalFileQuery {
  actorUserId: string
  source?: PersonalFileSource | 'all'
  query?: string
  cursor?: string
  limit?: number
}




/** Most skipped files reported back per run; the total is reported as well. */
const MAX_REPORTED_SKIPS = 20

/** Artifact collection of one Attempt: registered files and the ones skipped with a fixed reason. */
export interface RuntimeArtifactCollection {
  published: Array<{ name: string; size: number }>
  skipped: Array<{ name: string; reason: ArtifactSkipReason }>
  skippedTotal: number
}

interface PreparedRuntimeArtifact {
  artifactId: string
  artifactVersionId: string
  fileId: string
  name: string
  type: Artifact['type']
  mimeType: string
  bytes: Buffer
  sha256: string
  storageKey: string
  /**
   * The file's extraction so a later turn can mount it: the original text of a text artifact, or
   * container-extracted text of a binary one (2b-3); null when not usable as text.
   */
  text: ArtifactInputText | null
  /** Binary artifact whose extraction ran and failed; recorded so it is not retried. */
  textFailure?: { detectedType: BinaryTextType; code: string; message: string }
}

interface ArtifactInputText {
  extractorVersion: string
  content: string
  sha256: string
  storageKey: string
  detectedType: 'csv' | 'text' | BinaryTextType
  rowCount: number | null
  pageCount?: number | null
  sheetCount?: number | null
}

type UploadExtraction =
  | { ok: true; text: ArtifactInputText }
  | { ok: false; extractorVersion: string; detectedType: string; code: string; message: string; suggestion?: string }

interface WorkspaceFileVersionUpload {
  workspaceId: string
  logicalFileId: string
  name: string
  mimeType: string
  bytes: Buffer
  note: string | null
  actorUserId: string
}

/** An upload that was checked, parsed and stored, ready to be recorded. */
interface PreparedUpload {
  workspaceId: string
  sessionId: string | null
  name: string
  mimeType: string
  bytes: Buffer
  actorUserId: string
  fileId: string
  extension: string
  sha256: string
  storageKey: string
  extraction: UploadExtraction
}

/** Most binary artifacts one extraction container parses at once (startup backfill). */
const BACKFILL_BATCH_FILES = 10
/** Publishing counts against the run's own time limit: files without text by then get it from the startup backfill. */
const PUBLISH_EXTRACTION_BUDGET_MS = 60_000

export type { PreparedRuntimeFile }

export class PostgresContentService {
  private readonly database: DatabaseClient
  private readonly storage: ObjectStorage
  private readonly authorization: PostgresAuthorizationService
  private readonly scanner: FileSafetyScannerPort
  private readonly workspaces: PostgresWorkspaceService
  private readonly artifactTextExtractor: ArtifactTextExtractorPort | null
  private readonly uploadTextExtractor: ArtifactTextExtractorPort | null
  /** The last version upload of each shared file in progress, by workspace and file. */
  private readonly versionUploads = new Map<string, Promise<void>>()
  private readonly runtimeInputs: RuntimeInputFiles

  constructor(
    database: DatabaseClient,
    storage: ObjectStorage,
    authorization: PostgresAuthorizationService,
    scanner: FileSafetyScannerPort = new BaselineFileSafetyScanner(),
    workspaces = new PostgresWorkspaceService(database),
    /**
     * Container extraction of Office and PDF files. `artifactTextExtractor` is for artifacts: without it
     * they get no text. `uploadTextExtractor` is for uploads and has its own slots: without it such
     * uploads are refused as temporarily unavailable.
     */
    options: { artifactTextExtractor?: ArtifactTextExtractorPort; uploadTextExtractor?: ArtifactTextExtractorPort } = {},
  ) {
    this.database = database
    this.storage = storage
    this.authorization = authorization
    this.scanner = scanner
    this.workspaces = workspaces
    this.artifactTextExtractor = options.artifactTextExtractor ?? null
    this.uploadTextExtractor = options.uploadTextExtractor ?? null
    this.runtimeInputs = new RuntimeInputFiles(database, storage, authorization)
  }

  /**
   * Workspace list for one actor (batch 3 / 3-T2).
   *
   * `status` filters the workspace lifecycle: `all` (the default, matching the
   * confirmed design decision 设计 §2.1/§6「默认全部；个人空间恒显」), `active`,
   * or `archived` (3-T3 归档筛选 — only workspaces the caller may still access,
   * i.e. teams where the caller is still a current member; personal spaces are
   * always active, so they appear under all/active but never under archived).
   *
   * `owner` is the CURRENT owner (`workspace_members.member_role = 'owner'`)
   * rather than the creator, which is a known 1A gap fixed here so a transfer
   * is reflected and 3-T3 can render ownership correctly. `created_by` is kept
   * only as a defensive fallback for anomalous rows.
   */
  async listWorkspaces(
    actorUserId: string,
    options: { status?: 'active' | 'archived' | 'all' } = {},
  ): Promise<Workspace[]> {
    const status = options.status ?? 'all'
    const skippedEnsure = this.workspaces.hasKnownPersonalWorkspace(actorUserId)
    if (!skippedEnsure) {
      await this.workspaces.ensurePersonalWorkspace(actorUserId)
    }
    const queryWorkspaces = () => this.database<{
      id: string
      name: string
      description: string
      type: WorkspaceType
      status: 'active' | 'archived'
      archivedAt: Date | null
      owner: string
      memberCount: number
      sessionCount: number
      artifactCount: number
      updatedAt: Date
    }[]>`
      select w.id, w.name, w.description, w.workspace_type as type,
             w.status, w.archived_at as "archivedAt",
             coalesce(owner.display_name, creator.display_name) as owner,
             -- 统计改标量子查询（评审 M8）：成员×会话×成果三向 join 会产生乘法
             -- 中间结果，count(distinct) 只去重不消膨胀。
             (select count(*)::integer from workspace_members mc
               where mc.tenant_id = w.tenant_id and mc.workspace_id = w.id) as "memberCount",
             (select count(*)::integer from sessions sc
               where sc.tenant_id = w.tenant_id and sc.workspace_id = w.id) as "sessionCount",
             (select count(*)::integer from artifacts ac
               where ac.tenant_id = w.tenant_id and ac.workspace_id = w.id) as "artifactCount",
             greatest(w.created_at, coalesce((
               select max(s.last_active_at) from sessions s
                where s.tenant_id = w.tenant_id and s.workspace_id = w.id
             ), w.created_at)) as "updatedAt"
        from workspaces w
        join users creator on creator.tenant_id = w.tenant_id and creator.id = w.created_by
        left join lateral (
          select ou.display_name
            from workspace_members om
            join users ou on ou.tenant_id = om.tenant_id and ou.id = om.user_id
           where om.tenant_id = w.tenant_id and om.workspace_id = w.id
             and om.member_role = 'owner'
           order by om.joined_at asc, om.user_id asc
           limit 1
        ) owner on true
       where w.tenant_id = ${tenantId}
         and ${status === 'all'
           ? this.database.unsafe(`w.status in ('active', 'archived')`)
           : status === 'archived'
             ? this.database.unsafe(`w.status = 'archived'`)
             : this.database.unsafe(`w.status = 'active'`)}
         and (${readableWorkspacePredicate(this.database, actorUserId)})
       order by "updatedAt" desc
    `
    let rows = await queryWorkspaces()
    // 跳过预检后若未查到任何空间（可能用户被停用或空间缺失，且非仅查已归档），回退执行一次完整预检确保报错口径一致。
    if (rows.length === 0 && skippedEnsure && status !== 'archived') {
      await this.workspaces.ensurePersonalWorkspace(actorUserId)
      rows = await queryWorkspaces()
    }
    if (rows.length === 0) return []
    // 名册与文件摘要三路并行取（替代原先先查名册再查文件的两层串行往返）。
    const workspaceIds = rows.map(row => row.id)
    const teamIds = rows.filter(row => row.type === 'team').map(row => row.id)
    const personalIds = rows.filter(row => row.type === 'personal').map(row => row.id)
    const [memberRows, teamFiles, personalFiles] = await Promise.all([
      this.database<{ workspaceId: string; name: string }[]>`
        select wm.workspace_id as "workspaceId", u.display_name as name
          from workspace_members wm
          join users u on u.tenant_id = wm.tenant_id and u.id = wm.user_id
         where wm.tenant_id = ${tenantId} and wm.workspace_id = any(${workspaceIds})
         order by wm.joined_at asc
      `,
      teamIds.length ? this.listTeamWorkspaceFileSummaries(teamIds) : Promise.resolve(new Map<string, WorkspaceFile[]>()),
      personalIds.length ? this.listPersonalWorkspaceFileSummaries(personalIds) : Promise.resolve(new Map<string, WorkspaceFile[]>()),
    ])
    const memberNames = new Map<string, string[]>()
    for (const member of memberRows) {
      const list = memberNames.get(member.workspaceId) ?? []
      list.push(member.name)
      memberNames.set(member.workspaceId, list)
    }
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      type: row.type,
      status: row.status,
      archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
      memberCount: row.memberCount,
      sessionCount: row.sessionCount,
      artifactCount: row.artifactCount,
      updatedAt: formatDateTime(row.updatedAt),
      owner: row.owner,
      members: memberNames.get(row.id) ?? [],
      files: (row.type === 'team' ? teamFiles.get(row.id) : personalFiles.get(row.id)) ?? [],
    }))
  }

  /**
   * 团队空间卡片里的文件摘要按逻辑文件聚合（TW-07 / AC-29）：一个逻辑文件只出现
   * 一次，取最新有效版本，避免上传新版本后同一文件被重复计数。批量版本（评审
   * M8）：一条查询覆盖调用者可见的全部团队空间，按 workspace_id 分组返回。
   */
  private async listTeamWorkspaceFileSummaries(workspaceIds: string[]) {
    const rows = await this.database<{
      workspaceId: string
      id: string
      logicalFileId: string
      logicalName: string
      sizeBytes: string | number
      createdAt: Date
      uploadedBy: string
      versionNo: number
      versionCount: number
      scanStatus: string
      parseStatus: string
    }[]>`
      select wf.workspace_id as "workspaceId",
             f.id, wf.id as "logicalFileId", wf.name as "logicalName",
             f.size_bytes as "sizeBytes", f.created_at as "createdAt",
             u.display_name as "uploadedBy", wfv.version_no as "versionNo",
             f.scan_status as "scanStatus", wfv.parse_status as "parseStatus",
             (select count(*)::integer from workspace_file_versions c
               where c.tenant_id = wf.tenant_id and c.logical_file_id = wf.id) as "versionCount"
        from workspace_files wf
        -- 同 listWorkspaceFiles：优先最高解析成功版本，无成功版本时退化为最高版本，
        -- 避免失败文件从空间列表摘要里消失。
        join lateral (
          select v.version_no, v.file_object_id, v.parse_status
            from workspace_file_versions v
           where v.tenant_id = wf.tenant_id and v.logical_file_id = wf.id
           order by (v.parse_status = 'succeeded') desc, v.version_no desc
           limit 1
        ) wfv on true
        join file_objects f on f.tenant_id = wf.tenant_id and f.id = wfv.file_object_id
        join users u on u.tenant_id = f.tenant_id and u.id = f.uploaded_by
       where wf.tenant_id = ${tenantId} and wf.workspace_id = any(${workspaceIds})
         and wf.status = 'active'
         and f.scan_status <> 'blocked' and f.removed_at is null
       order by f.created_at desc
    `
    const summaries = new Map<string, WorkspaceFile[]>()
    for (const file of rows) {
      const list = summaries.get(file.workspaceId) ?? []
      // 评审低1：详情页 workspace.files 与专用文件列表同一投影——解析失败
      // 的文件必须在摘要里显式标出，canReference 由服务端判定（扫描通过且
      // 展示版本解析成功），前端不得缺省放行。
      list.push({
        id: file.id,
        name: file.logicalName,
        type: extname(file.logicalName).slice(1).toUpperCase() || 'FILE',
        size: formatSize(Number(file.sizeBytes)),
        uploadedBy: file.uploadedBy,
        uploadedAt: formatDateTime(file.createdAt),
        logicalFileId: file.logicalFileId,
        versionNo: file.versionNo,
        versionCount: file.versionCount,
        scanStatus: file.scanStatus,
        parseStatus: file.parseStatus,
        canDownload: file.scanStatus === 'clean',
        canReference: file.scanStatus === 'clean' && file.parseStatus === 'succeeded',
      })
      summaries.set(file.workspaceId, list)
    }
    return summaries
  }

  /** 个人空间保持既有路径（AC-23）：不读逻辑文件，行为与 TW-07 之前一致。批量版同上。 */
  private async listPersonalWorkspaceFileSummaries(workspaceIds: string[]) {
    const files = await this.database<(Omit<FileRow, 'workspaceId'> & { workspaceId: string })[]>`
      select f.workspace_id as "workspaceId",
             f.id, f.storage_key as "storageKey", f.original_name as "originalName",
             f.mime_type as "mimeType", f.size_bytes as "sizeBytes", f.created_at as "createdAt",
             u.display_name as "uploadedBy"
        from file_objects f
        join users u on u.tenant_id = f.tenant_id and u.id = f.uploaded_by
       where f.tenant_id = ${tenantId} and f.workspace_id = any(${workspaceIds}) and f.scan_status = 'clean'
         and f.session_id is null and f.removed_at is null
       order by f.created_at desc
    `
    const summaries = new Map<string, WorkspaceFile[]>()
    for (const file of files) {
      const list = summaries.get(file.workspaceId) ?? []
      list.push({
        id: file.id,
        name: file.originalName,
        type: extname(file.originalName).slice(1).toUpperCase() || 'FILE',
        size: formatSize(Number(file.sizeBytes)),
        uploadedBy: file.uploadedBy,
        uploadedAt: formatDateTime(file.createdAt),
      })
      summaries.set(file.workspaceId, list)
    }
    return summaries
  }

  /**
   * 3-T3 依赖：更新团队空间名称/说明。空间成员均可；名称 2–60 字符；说明用 `null`
   * 显式清空（方案 3.3：清空必须显式传 null，不用 undefined 表示清空）。
   * 个人空间不提供该入口（沿用团队专用接口惯例）。
   */
  async updateWorkspace(
    workspaceId: string,
    input: { name?: string; description?: string | null },
    actorUserId: string,
  ) {
    const access = await this.workspaces.resolveReadableWorkspace(workspaceId, actorUserId)
    if (access.type === 'personal') throw requestInvalid('仅支持修改团队工作空间')

    const name = input.name?.trim()
    if (name !== undefined && (name.length < 2 || name.length > 60)) {
      throw requestInvalid('工作空间名称必须为 2 到 60 个字符')
    }
    const rawDescription = input.description
    const description = rawDescription === undefined
      ? undefined
      : (rawDescription === null ? '' : rawDescription.trim())
    // 契约声明 200/403/422：空请求体属请求校验失败，必须显式 422，
    // 否则裸 Error 会被文案分类成 500（符合性评审 F2）。
    if (name === undefined && rawDescription === undefined) {
      throw requestInvalid('没有需要更新的字段')
    }

    await this.runWorkspaceWriteMutation(workspaceId, actorUserId, async (transaction) => {
      if (description !== undefined) {
        await transaction`
          update workspaces set description = ${description}
           where tenant_id = ${tenantId} and id = ${workspaceId}
        `
      }
      if (name !== undefined) {
        await transaction`
          update workspaces set name = ${name}
           where tenant_id = ${tenantId} and id = ${workspaceId}
        `
      }
    })
    const [updated] = (await this.listWorkspaces(actorUserId, { status: 'all' }))
      .filter(workspace => workspace.id === workspaceId)
    // 5-T4：与「不可访问」同文案的拒绝统一类型化（HTTP 仍是 403 permission_denied）。
    if (!updated) throw authorizationDenied('工作空间不存在或不可访问')
    return updated
  }

  async createWorkspace(input: { name: string; description: string }, actorUserId: string) {
    const id = `ws-${randomUUID()}`
    await this.database.begin(async (transaction) => {
      await insertTeamWorkspaceRows(transaction, id, input, actorUserId)
    })
    // 新空间恒为 active，这里显式限定以免受列表默认值变化影响。
    return (await this.listWorkspaces(actorUserId, { status: 'active' })).find((workspace) => workspace.id === id)
  }

  async listArtifacts(actorUserId: string): Promise<Artifact[]> {
    const rows = await this.database<{
      id: string
      name: string
      artifactType: Artifact['type']
      version: number
      sizeBytes: string | number
      createdAt: Date
      runId: string
      workspaceId: string
      sourceSessionStatus: string
      workspaceType: string | null
      taskId: string | null
      taskTitle: string | null
      agentName: string | null
      agentVersion: string | null
      initiatedBy: string | null
      textPreview: ArtifactTextPreviewState | null
      textPreviewError: string | null
      fileId: string
      canReference: boolean
    }[]>`
      with member_workspaces as materialized (
        select workspace_id
          from workspace_members
         where tenant_id = ${tenantId} and user_id = ${actorUserId}
      ),
      visible_artifacts as materialized (
        select a.id, a.name, a.artifact_type as "artifactType", av.version_no as version,
               f.id as "fileId", f.size_bytes as "sizeBytes", av.created_at as "createdAt",
               av.source_run_id as "runId", a.workspace_id as "workspaceId",
               a.session_id as "sessionId", f.scan_status as "scanStatus", f.removed_at as "fileRemovedAt",
               w.workspace_type as "workspaceType", s.status as "sourceSessionStatus"
          from artifacts a
          join artifact_versions av on av.tenant_id = a.tenant_id and av.artifact_id = a.id
          join file_objects f on f.tenant_id = av.tenant_id and f.id = av.file_object_id
          join sessions s on s.tenant_id = a.tenant_id and s.id = a.session_id
          left join workspaces w on w.tenant_id = a.tenant_id and w.id = a.workspace_id
         where a.tenant_id = ${tenantId}
           -- TW-10：团队会话成果对空间成员可见（下方 canReadWorkspaceObject 复核
           -- 移出/归档口径）；个人会话仍限创建者。
           and (
             s.created_by = ${actorUserId}
             or s.workspace_id in (select workspace_id from member_workspaces)
           )
           and (w.workspace_type <> 'personal' or f.removed_at is null)
         order by av.created_at desc
      )
      select va.id, va.name, va."artifactType", va.version,
             case when va."artifactType" = any(${BINARY_TEXT_TYPES as string[]}) then
               case
                 when fe_preview.status = 'succeeded' then 'available'
                 when fe_preview.status is not null then 'failed'
                 else 'pending'
               end
             end as "textPreview",
             case when va."artifactType" = any(${BINARY_TEXT_TYPES as string[]}) and fe_preview.status = 'failed'
               then fe_preview.error_message
             end as "textPreviewError",
             va."sizeBytes", va."createdAt", va."runId", va."workspaceId",
             va."workspaceType", va."sourceSessionStatus",
             pt.id as "taskId", pt.title as "taskTitle",
             agv.agent_spec #>> '{metadata,name}' as "agentName", agv.version as "agentVersion",
             ru.display_name as "initiatedBy",
             va."fileId",
             -- 群组“文件”页签的“引用到对话”（2026-12）：与对话中成果的 canReference 同一口径
             -- （扫描通过、未移除，且有解析文本或为执行容器可挂载原件的二进制成果）。
             (va."scanStatus" = 'clean' and va."fileRemovedAt" is null and (
               va."artifactType" in ('xlsx', 'docx', 'pptx', 'pdf', 'png', 'jpg')
               or exists (
                 select 1 from file_extractions fe_ref
                  where fe_ref.tenant_id = ${tenantId} and fe_ref.file_id = va."fileId"
                    and fe_ref.status = 'succeeded' and fe_ref.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
               )
             )) as "canReference"
        from visible_artifacts va
        left join lateral (
          select fe.status, fe.error_message
            from file_extractions fe
           where va."artifactType" = any(${BINARY_TEXT_TYPES as string[]})
             and fe.tenant_id = ${tenantId} and fe.file_id = va."fileId"
             and fe.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
           order by fe.created_at desc, fe.id desc
           limit 1
        ) fe_preview on true
        -- 项目空间：成果所属任务（任务线程即会话）、产生它的 Run 的承接 Agent 版本与发起人。
        left join project_tasks pt on pt.tenant_id = ${tenantId} and pt.session_id = va."sessionId" and pt.removed_at is null
        left join runs r on r.tenant_id = ${tenantId} and r.id = va."runId"
        left join users ru on ru.tenant_id = r.tenant_id and ru.id = r.requested_by
        left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
        left join agent_versions agv on agv.tenant_id = ra.tenant_id and agv.id = ra.manifest_agent_version_id
       order by va."createdAt" desc
    `
    // 团队成果与团队运行同一读取口径：成果列表同样要复核当前团队读权限，
    // 被移出/退出的成员不能继续看到自己此前在团队空间发布的成果（AC-09）。
    // 3-T1 读取轨：`canReadWorkspaceObject` 对归档空间的现任成员放行（只读保留），
    // 对非成员与不存在空间仍然 fail-closed。个人空间成果直接返回，保持原路径
    // （AC-23）——不在这里再查空间类型，避免每行一次往返（评审实测 200 行 = 200
    // 次多余查询）；团队成果按空间去重后只复核一次，既消掉 N+1 也消掉并发冷启动
    // 的缓存击穿。
    const teamWorkspaceIds = [...new Set(
      rows.filter(row => row.workspaceType === 'team').map(row => row.workspaceId),
    )]
    const readable = new Map<string, boolean>()
    await Promise.all(teamWorkspaceIds.map(async (workspaceId) => {
      readable.set(workspaceId, await canReadWorkspaceObject(this.authorization, workspaceId, actorUserId))
    }))
    const visible = rows.map(row => {
      if (row.workspaceType === 'personal') return row
      // 只有明确的团队空间且在 readable 中被判为可读才保留；类型为 null（空间行缺失）
      // 同样 fail-closed，不因「非团队」而放行（P-B 口径）。
      if (row.workspaceType !== 'team') return null
      return readable.get(row.workspaceId) === true ? row : null
    })
    return visible.filter((row): row is (typeof rows)[number] => row !== null).map((row) => withTextPreview({
      id: row.id,
      name: row.name,
      type: row.artifactType,
      version: row.version,
      size: formatSize(Number(row.sizeBytes)),
      createdAt: formatDateTime(row.createdAt),
      runId: row.runId,
      workspaceId: row.workspaceId,
      fileId: row.fileId,
      canReference: row.canReference === true,
      summary: row.sourceSessionStatus === 'archived' ? '原对话已从历史中移除；成果独立保留，下载仍需当前授权。' : '由 DSH Runtime 本轮回答发布，保留来源 Run 与不可覆盖版本。',
      origin: row.workspaceType === 'team' ? {
        projectTask: row.taskId && row.taskTitle ? { id: row.taskId, title: row.taskTitle } : null,
        agent: row.agentName && row.agentVersion ? { name: row.agentName, version: row.agentVersion } : null,
        initiatedBy: row.initiatedBy,
      } : null,
    }, row))
  }

  /** Uses existing file_objects/extractions/Artifact relations; no second catalog.
   * Each immutable object appears once. Artifact membership takes precedence
   * over session attachment membership. Personal listings never aggregate teams. */
  async listPersonalFiles(input: PersonalFileQuery) {
    return this.queryPersonalFiles(input)
  }

  async getPersonalFile(fileId: string, actorUserId: string): Promise<PersonalFileSummary> {
    const page = await this.queryPersonalFiles({ actorUserId, limit: 1 }, fileId)
    if (!page.items[0]) throw authorizationDenied('文件不存在或不可访问')
    return page.items[0]
  }

  async storePersonalFile(name: string, mimeType: string, bytes: Buffer, actorUserId: string) {
    await this.authorization.authorizeWorkbench({ userId: actorUserId })
    const workspace = await this.workspaces.ensurePersonalWorkspace(actorUserId)
    return this.storeWorkspaceFile(workspace.id, name, mimeType, bytes, actorUserId)
  }

  private async queryPersonalFiles(input: PersonalFileQuery, fileId?: string) {
    await this.authorization.authorizeWorkbench({ userId: input.actorUserId })
    const source = input.source ?? 'all'
    if (!['all', 'material', 'attachment', 'artifact'].includes(source)) throw requestInvalid('无效的文件来源筛选')
    const limit = input.limit ?? 20
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw requestInvalid('limit 必须为 1 到 100 之间的整数')
    if ((input.query?.length ?? 0) > 200) throw requestInvalid('搜索关键词不能超过 200 个字符')
    let cursor: { at: string; id: string } | undefined
    if (input.cursor) {
      try {
        cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'))
        if (!cursor || typeof cursor.at !== 'string' || !Number.isFinite(Date.parse(cursor.at))
          || typeof cursor.id !== 'string' || !cursor.id || cursor.id.length > 160 || input.cursor.length > 1024) throw new Error('shape')
      } catch { throw requestInvalid('无效的分页游标') }
    }
    const pattern = input.query?.trim() ? `%${input.query.trim().replaceAll(/[\\%_]/g, value => `\\${value}`)}%` : null
    const rows = await this.database<Array<{
      id: string; name: string; mimeType: string; sizeBytes: number; createdAt: Date; cursorAt: string;
      source: PersonalFileSource; sessionId: string | null; sourceSessionState: 'active' | 'removed' | null;
      artifactId: string | null; version: number | null; scanStatus: string; parseStatus: string
    }>>`
      select f.id, f.original_name as name, f.mime_type as "mimeType", f.size_bytes as "sizeBytes",
             f.created_at as "createdAt", to_char(f.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorAt",
             case when result.id is not null then 'artifact' when f.session_id is not null then 'attachment' else 'material' end as source,
             f.session_id as "sessionId", case when s.status = 'active' then 'active' when s.id is not null then 'removed' else null end as "sourceSessionState",
             result.id as "artifactId", result.version_no as version, f.scan_status as "scanStatus",
             coalesce(extraction.status, 'not_parsed') as "parseStatus"
        from file_objects f
        join workspaces w on w.tenant_id = f.tenant_id and w.id = f.workspace_id
        left join sessions s on s.tenant_id = f.tenant_id and s.id = f.session_id and s.workspace_id = f.workspace_id
        left join lateral (
          select a.id, av.version_no from artifact_versions av
          join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
           where av.tenant_id = f.tenant_id and av.file_object_id = f.id
             and a.workspace_id = w.id and a.session_id = f.session_id
           order by av.version_no desc, av.id desc limit 1
        ) result on true
        left join lateral (select fe.status from file_extractions fe where fe.tenant_id = f.tenant_id and fe.file_id = f.id
          and fe.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS}) order by fe.created_at desc, fe.id desc limit 1) extraction on true
       where f.tenant_id = ${tenantId} and w.workspace_type = 'personal'
         and (${readableWorkspacePredicate(this.database, input.actorUserId)})
         and f.removed_at is null
         and ((f.session_id is null and f.uploaded_by = ${input.actorUserId})
           or (s.created_by = ${input.actorUserId} and s.audience = 'workbench'))
         and ${fileId ? this.database`f.id = ${fileId}` : this.database`true`}
         and ${source === 'all' ? this.database`true` : source === 'artifact' ? this.database`result.id is not null`
           : source === 'attachment' ? this.database`result.id is null and f.session_id is not null` : this.database`result.id is null and f.session_id is null`}
         and ${pattern === null ? this.database`true` : this.database`f.original_name ilike ${pattern} escape '\\'`}
         and ${cursor ? this.database`(f.created_at, f.id) < (${cursor.at}::text::timestamptz, ${cursor.id})` : this.database`true`}
       order by f.created_at desc, f.id desc limit ${limit + 1}
    `
    const items: PersonalFileSummary[] = rows.slice(0, limit).map(row => ({
      id: row.id, name: row.name, type: extname(row.name).slice(1).toUpperCase() || 'FILE', size: formatSize(Number(row.sizeBytes)),
      createdAt: row.createdAt.toISOString(), source: row.source, sessionId: row.sessionId, sourceSessionState: row.sourceSessionState,
      artifactId: row.artifactId, version: row.version, scanStatus: row.scanStatus, parseStatus: row.parseStatus,
      canDownload: row.scanStatus === 'clean', canReference: row.scanStatus === 'clean' && row.parseStatus === 'succeeded', removable: true,
    }))
    const last = rows[Math.min(rows.length, limit) - 1]
    return { items, nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify({ at: last.cursorAt, id: last.id })).toString('base64url') : null }
  }

  /** Remove from future use only. Original bytes, extracts, Artifact versions and
   * run_input_files are not deleted. Repeated authorized removal is idempotent. */
  async removePersonalFile(fileId: string, actorUserId: string) {
    await this.authorization.authorizeWorkbench({ userId: actorUserId })
    return this.database.begin(async tx => {
      const [row] = await tx<{ id: string }[]>`
        select f.id from file_objects f
        join workspaces w on w.tenant_id = f.tenant_id and w.id = f.workspace_id
        left join sessions s on s.tenant_id = f.tenant_id and s.id = f.session_id and s.workspace_id = w.id
         where f.tenant_id = ${tenantId} and f.id = ${fileId} and w.workspace_type = 'personal'
           and w.created_by = ${actorUserId} and w.status = 'active'
           and exists (select 1 from users u join tenants t on t.id = u.tenant_id
             where u.tenant_id = f.tenant_id and u.id = ${actorUserId} and u.status = 'active' and t.status = 'active')
           and ((f.session_id is null and f.uploaded_by = ${actorUserId}) or (s.created_by = ${actorUserId} and s.audience = 'workbench'))
         for update of f
      `
      if (!row) throw authorizationDenied('文件不存在或不可访问')
      const updated = await tx`update file_objects set removed_at = now(), removed_by = ${actorUserId}
        where tenant_id = ${tenantId} and id = ${fileId} and removed_at is null returning id`
      if (updated.length) await tx`insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
        values (${`audit-${randomUUID()}`}, ${tenantId}, 'user', ${actorUserId}, 'file.personal.remove', 'file', ${fileId}, 'success', ${`trace-${randomUUID()}`}, '{"physicalDeletion":false}')`
      return { id: fileId, removed: true as const, physicalDeletion: false as const }
    })
  }

  /**
   * Upload a brand-new team shared file (execution track). TW-07 adds the logical
   * file on top of the immutable object: the object stays version 1 and later
   * uploads add versions instead of overwriting it (AC-13).
   *
   * Personal spaces keep the pre-TW-07 path untouched (AC-23): no logical file,
   * no version rows, no change to how the personal file list is produced.
   */
  async storeWorkspaceFile(workspaceId: string, name: string, mimeType: string, bytes: Buffer, actorUserId: string): Promise<{
    id: string
    name: string
    size: string
    type: string
    uploadedBy: string
    uploadedAt: string
    extractionStatus: 'succeeded'
    /** Null for personal spaces: they stay outside the logical-file model (AC-23). */
    logicalFileId: string | null
    versionNo: number | null
  }> {
    const access = await this.workspaces.resolveAccessibleWorkspace(workspaceId, actorUserId)
    if (access.type === 'personal') {
      // AC-23：个人空间保持既有路径——无逻辑文件、无版本行。
      const stored = await this.storeInputFile({ workspaceId, sessionId: null, name, mimeType, bytes, actorUserId })
      return { ...stored, logicalFileId: null, versionNo: null }
    }
    // 非成员不得新建共享文件（AC-08「直接调用写 API 也被拒绝」）。
    await this.assertCanWriteWorkspaceFiles(workspaceId, actorUserId)

    // 先解析、后落库：解析可能排队一两分钟，或因解析容器不可用而根本没有进行，后者不留下任何记录。
    // 对象、解析结果、逻辑文件、版本与动态在空间锁内同一事务写入，权限在锁内复核（评审 M2）。
    const prepared = await this.prepareUpload({ workspaceId, sessionId: null, name, mimeType, bytes, actorUserId })
    const logicalFileId = `wfile-${randomUUID()}`
    const parsed = prepared.extraction.ok
    await this.database.begin(async (transaction) => {
      // 与上传新版本/移除同口径：事务内先取空间行锁并复核「空间活跃 + 仍是成员 + 非只读」。
      await this.lockActiveWorkspaceForFileWrite(transaction, workspaceId, actorUserId)
      await this.insertUpload(transaction, prepared)
      // 解析失败的版本保留记录与对象（列表按 TW-05 展示失败状态），latest_version_no 不前移。
      await transaction`
        insert into workspace_files (
          id, tenant_id, workspace_id, name, status, latest_version_no, created_by
        ) values (
          ${logicalFileId}, ${tenantId}, ${workspaceId}, ${name}, 'active', ${parsed ? 1 : 0}, ${actorUserId}
        )
      `
      await transaction`
        insert into workspace_file_versions (
          id, tenant_id, logical_file_id, version_no, file_object_id, note, parse_status, created_by
        ) values (
          ${`wfv-${randomUUID()}`}, ${tenantId}, ${logicalFileId}, 1, ${prepared.fileId}, null,
          ${parsed ? 'succeeded' : 'failed'}, ${actorUserId}
        )
      `
      // 同事务写入动态：新增共享文件（v1）是一条团队动态。safe_metadata 只放
      // 逻辑文件 id 与版本号——文件名不进入动态（会话附件名属私有，团队动态统一
      // 不携带任何名称）。
      await recordWorkspaceActivity(transaction, {
        workspaceId,
        kind: 'file_uploaded',
        actorUserId,
        objectType: 'file',
        objectId: logicalFileId,
        dedupeKey: `file_uploaded:${prepared.fileId}`,
        metadata: { logicalFileId, versionNo: 1 },
      })
    })
    assertUploadParsed(prepared.extraction)
    return { ...await this.uploadedFile(prepared), logicalFileId, versionNo: 1 }
  }

  /**
   * Shared workspace files for the current space: name search, keyset paging and
   * server-derived allowed actions (1B-T3 / 设计 §2.3). TW-07 returns one row per
   * LOGICAL file — the latest valid version — so uploading v2 neither duplicates
   * the file in the list nor silently hides v1's history (AC-29/AC-13). Removed
   * files leave the referenceable set here; historical runs keep their own
   * references.
   */
  async listWorkspaceFiles(input: {
    workspaceId: string
    actorUserId: string
    query?: string
    cursor?: string
    limit?: number
  }): Promise<WorkspaceFilePage> {
    // 3-T1 读取轨：列表属于「只读保留」，归档空间的现任成员仍可读取；上传/移除
    // 仍走 resolveAccessibleWorkspace（执行轨，归档一律拒绝）。
    const access = await this.workspaces.resolveReadableWorkspace(input.workspaceId, input.actorUserId)
    // 读取轨允许归档；但「可移除」是执行轨能力，归档空间一律 false。
    const [workspaceState] = await this.database<{ status: string }[]>`
      select status from workspaces where tenant_id = ${tenantId} and id = ${input.workspaceId}
    `
    const writable = workspaceState?.status === 'active'
    if (access.type === 'personal') throw requestInvalid('仅支持团队工作空间查询共享文件')
    // 列表只对成员开放；成员权限相同（设计方案 14.6），活动空间的成员可移除任何共享文件。
    await this.workspaceMemberRole(input.workspaceId, input.actorUserId)
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
    const cursor = input.cursor ? decodeFileCursor(input.cursor) : null
    const pattern = input.query?.trim()
      ? `%${input.query.trim().replaceAll(/[\\%_]/g, match => `\\${match}`)}%`
      : null

    const rows = await this.database<{
      id: string
      logicalFileId: string
      logicalName: string
      logicalCreatedBy: string
      versionNo: number
      versionCount: number
      mimeType: string
      sizeBytes: string | number
      scanStatus: string
      /** 展示版本的解析状态：scanStatus 只说「安全扫描」，不能说明「可交给 Agent」（评审低1）。 */
      parseStatus: string
      uploadedById: string
      uploadedBy: string
      createdAt: Date
      /** 微秒级游标文本（同个人历史口径）：toISOString 只到毫秒会丢行（评审 M3）。 */
      cursorTimestamp: string
    }[]>`
      select f.id, wf.id as "logicalFileId", wf.name as "logicalName",
             wf.created_by as "logicalCreatedBy", wfv.version_no as "versionNo",
             (select count(*)::integer from workspace_file_versions c
               where c.tenant_id = wf.tenant_id and c.logical_file_id = wf.id) as "versionCount",
             f.mime_type as "mimeType", f.size_bytes as "sizeBytes", f.scan_status as "scanStatus",
             wfv.parse_status as "parseStatus",
             f.uploaded_by as "uploadedById", u.display_name as "uploadedBy",
             f.created_at as "createdAt",
             to_char(f.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorTimestamp"
        from workspace_files wf
        -- 列表展示「最高有效版本」（有效 = 解析成功），这样失败的 v2 不会顶掉可用的
        -- v1（TW-07）；但当没有任何解析成功版本时（例如回填的历史文件从未解析成功、
        -- latest_version_no 停在 0），退化为展示最高版本，避免该文件从列表里彻底
        -- 消失——TW-05 要求失败文件带「失败」状态可见。
        join lateral (
          select v.version_no, v.file_object_id, v.parse_status
            from workspace_file_versions v
           where v.tenant_id = wf.tenant_id and v.logical_file_id = wf.id
           order by (v.parse_status = 'succeeded') desc, v.version_no desc
           limit 1
        ) wfv on true
        join file_objects f on f.tenant_id = wf.tenant_id and f.id = wfv.file_object_id
        join users u on u.tenant_id = f.tenant_id and u.id = f.uploaded_by
       where wf.tenant_id = ${tenantId} and wf.workspace_id = ${input.workspaceId}
         and wf.status = 'active'
         and f.removed_at is null and f.scan_status <> 'blocked'
         and ${pattern === null ? this.database`true` : this.database`wf.name ilike ${pattern} escape '\\'`}
         and ${cursor === null
           ? this.database`true`
           : this.database`(f.created_at, f.id) < (${cursor.createdAt}::text::timestamptz, ${cursor.id})`}
       order by f.created_at desc, f.id desc
       limit ${limit + 1}
    `

    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const items = page.map(row => ({
      id: row.id,
      logicalFileId: row.logicalFileId,
      versionNo: row.versionNo,
      versionCount: row.versionCount,
      name: row.logicalName,
      type: extname(row.logicalName).slice(1).toUpperCase() || 'FILE',
      size: formatSize(Number(row.sizeBytes)),
      uploadedBy: row.uploadedBy,
      uploadedAt: formatDateTime(row.createdAt),
      scanStatus: row.scanStatus,
      // 成员权限相同（设计方案 14.6）：活动空间的任何成员都可移除共享文件。
      // 归档空间属执行轨（3-T1）：移除会被拒，因此不得回报 removable。
      removable: writable,
      canDownload: row.scanStatus === 'clean',
      // 评审低1：「扫描通过」≠「可引用给 Agent」——引用要求展示版本解析成功；
      // 失败版本（无成功版本时退化展示的最高版本）parseStatus='failed'，前端据此
      // 区分「可下载但不可引用」而不是只看到一个干净的 scanStatus。
      parseStatus: row.parseStatus,
      canReference: row.scanStatus === 'clean' && row.parseStatus === 'succeeded',
    }))
    // 游标必须用原始时间戳：uploadedAt 是展示格式，喂回 timestamptz 会解析失败；
    // toISOString 又只到毫秒——改用查询侧 to_char 产出的微秒文本（评审 M3）。
    const lastRow = page[page.length - 1]
    return {
      items,
      nextCursor: hasMore && lastRow
        ? encodeFileCursor(lastRow.cursorTimestamp, lastRow.id)
        : null,
    }
  }

  /**
   * Version history of one logical file, newest first (TW-07). Read track: current
   * members keep access after the workspace is archived; non-members and personal
   * spaces are rejected exactly like `listWorkspaceFiles`.
   */
  async listWorkspaceFileVersions(input: {
    workspaceId: string
    logicalFileId: string
    actorUserId: string
  }): Promise<WorkspaceFileVersionPage> {
    const access = await this.workspaces.resolveReadableWorkspace(input.workspaceId, input.actorUserId)
    if (access.type === 'personal') throw requestInvalid('仅支持团队工作空间查询文件版本')

    const [logical] = await this.database<{
      id: string
      name: string
      status: string
      latestVersionNo: number
    }[]>`
      select id, name, status, latest_version_no as "latestVersionNo"
        from workspace_files
       where tenant_id = ${tenantId} and id = ${input.logicalFileId}
         and workspace_id = ${input.workspaceId} and status = 'active'
    `
    if (!logical) throw authorizationDenied('文件不存在或不可访问')

    const rows = await this.database<{
      versionNo: number
      fileObjectId: string
      note: string | null
      parseStatus: string
      originalName: string
      mimeType: string
      sizeBytes: string | number
      scanStatus: string
      removedAt: Date | null
      uploadedBy: string
      createdAt: Date
    }[]>`
      select wfv.version_no as "versionNo", wfv.file_object_id as "fileObjectId",
             wfv.note, wfv.parse_status as "parseStatus",
             f.original_name as "originalName", f.mime_type as "mimeType",
             f.size_bytes as "sizeBytes", f.scan_status as "scanStatus",
             f.removed_at as "removedAt",
             u.display_name as "uploadedBy", wfv.created_at as "createdAt"
        from workspace_file_versions wfv
        join file_objects f on f.tenant_id = wfv.tenant_id and f.id = wfv.file_object_id
        join users u on u.tenant_id = f.tenant_id and u.id = f.uploaded_by
       where wfv.tenant_id = ${tenantId} and wfv.logical_file_id = ${input.logicalFileId}
       order by wfv.version_no desc
    `

    return {
      logicalFileId: logical.id,
      name: logical.name,
      status: logical.status,
      latestVersionNo: logical.latestVersionNo,
      versionCount: rows.length,
      items: (() => {
        // `current` 必须与列表展示的版本一致：列表选「最高解析成功版本」，无成功
        // 版本时退化为最高版本（符合性评审 F4：此前用 latest_version_no 比较，
        // 在 latest=0 的文件上没有任何一行被标为 current）。
        const ordered = [...rows].sort((left, right) => {
          const leftOk = left.parseStatus === 'succeeded' ? 0 : 1
          const rightOk = right.parseStatus === 'succeeded' ? 0 : 1
          return leftOk - rightOk || right.versionNo - left.versionNo
        })
        const shownVersionNo = ordered[0]?.versionNo ?? null
        return rows.map(row => ({
          versionNo: row.versionNo,
          fileId: row.fileObjectId,
          logicalFileId: logical.id,
          name: row.originalName,
          type: extname(row.originalName).slice(1).toUpperCase() || 'FILE',
          size: formatSize(Number(row.sizeBytes)),
          note: row.note,
          uploadedBy: row.uploadedBy,
          uploadedAt: formatDateTime(row.createdAt),
          scanStatus: row.scanStatus,
          parseStatus: row.parseStatus,
          current: shownVersionNo !== null && row.versionNo === shownVersionNo,
          // 可下载还要看移除状态：已移除的对象即便扫描通过也下载不到（F5）。
          canDownload: row.scanStatus === 'clean' && row.removedAt === null,
        }))
      })(),
    }
  }

  /**
   * Append a new version to an existing logical file (TW-07, execution track).
   *
   * Version-number allocation serializes on the logical-file row
   * (`select ... for update`), so two concurrent uploads cannot claim the same
   * version number or overwrite each other. The object starts as an immutable
   * `file_objects` row plus a `pending` version row; `latest_version_no` only
   * advances after the extraction succeeded, so a failed version never breaks
   * the previous one (AC-13).
   */
  async uploadWorkspaceFileVersion(input: WorkspaceFileVersionUpload): Promise<UploadedWorkspaceFileVersion> {
    // 同一文件的版本按上传先后落库：先传的大文件解析得慢，不能反而成为更新的版本。解析仍可同时进行。
    const key = `${input.workspaceId}/${input.logicalFileId}`
    const earlier = this.versionUploads.get(key)
    let finish: () => void = () => undefined
    const finished = new Promise<void>(resolve => { finish = resolve })
    this.versionUploads.set(key, finished)
    try {
      return await this.appendWorkspaceFileVersion(input, earlier)
    } finally {
      // 失败的一次也要等更早的结束，后面的上传才不会越过它们。
      void Promise.resolve(earlier).then(finish)
      void finished.then(() => { if (this.versionUploads.get(key) === finished) this.versionUploads.delete(key) })
    }
  }

  private async appendWorkspaceFileVersion(input: WorkspaceFileVersionUpload, earlier: Promise<void> | undefined): Promise<UploadedWorkspaceFileVersion> {
    const access = await this.workspaces.resolveAccessibleWorkspace(input.workspaceId, input.actorUserId)
    if (access.type === 'personal') throw requestInvalid('仅支持团队工作空间上传文件版本')
    // 上传是执行轨动作，必须确认仍是成员，不能只靠「空间可访问」（符合性评审 F1）。
    await this.assertCanWriteWorkspaceFiles(input.workspaceId, input.actorUserId)

    // 先在事务外完成校验、安全扫描、解析与落盘：版本行只引用不可变对象，对象写入失败或
    // 解析容器不可用时不会分配版本号。
    const prepared = await this.prepareUpload({
      workspaceId: input.workspaceId,
      sessionId: null,
      name: input.name,
      mimeType: input.mimeType,
      bytes: input.bytes,
      actorUserId: input.actorUserId,
    })
    await earlier

    let versionNo = 0
    try {
      await this.database.begin(async (transaction) => {
        // 先取空间行锁，再在锁内复核「空间活跃 + 成员角色」：事务外的复核（上面）
        // 与写入之间存在窗口，并发的移除成员/归档会让已被撤权的人写入成功
        // （质量评审 F6，与 3-T2 修掉的成员变更 TOCTOU 同类）。
        await this.lockActiveWorkspaceForFileWrite(transaction, input.workspaceId, input.actorUserId)
        const [logical] = await transaction<{ status: string }[]>`
          select status from workspace_files
           where tenant_id = ${tenantId} and id = ${input.logicalFileId}
             and workspace_id = ${input.workspaceId}
           for update
        `
        if (!logical) throw authorizationDenied('文件不存在或不可访问')
        if (logical.status !== 'active') throw workspaceStateConflict('该文件已移除，不能上传新版本')
        const [next] = await transaction<{ next: number }[]>`
          select (coalesce(max(version_no), 0) + 1)::integer as next
            from workspace_file_versions
           where tenant_id = ${tenantId} and logical_file_id = ${input.logicalFileId}
        `
        versionNo = next?.next ?? 1
        await this.insertUpload(transaction, prepared)
        await transaction`
          insert into workspace_file_versions (
            id, tenant_id, logical_file_id, version_no, file_object_id, note, parse_status, created_by
          ) values (
            ${`wfv-${randomUUID()}`}, ${tenantId}, ${input.logicalFileId}, ${versionNo},
            ${prepared.fileId}, ${input.note}, ${prepared.extraction.ok ? 'succeeded' : 'failed'}, ${input.actorUserId}
          )
        `
        // 失败版本保留记录与对象（可追溯），但绝不让 latest_version_no 前移。
        if (prepared.extraction.ok) await transaction`
          update workspace_files
             set latest_version_no = greatest(latest_version_no, ${versionNo}), updated_at = now()
           where tenant_id = ${tenantId} and id = ${input.logicalFileId}
        `
        // 新版本对象与版本行同事务落库，动态也同事务写入：版本号由行锁内的
        // max(version_no)+1 分配，因此 (logicalFileId, versionNo) 是本次业务事件的
        // 确定性去重键。safe_metadata 只放 id 与版本号，不含文件名/更新说明。
        await recordWorkspaceActivity(transaction, {
          workspaceId: input.workspaceId,
          kind: 'file_version_added',
          actorUserId: input.actorUserId,
          objectType: 'file',
          objectId: input.logicalFileId,
          dedupeKey: `file_version_added:${input.logicalFileId}:${versionNo}`,
          metadata: { logicalFileId: input.logicalFileId, versionNo },
        })
      })
    } catch (error) {
      // 行锁存在时理论上不会撞唯一约束；这里兜底把竞态翻译成明确 409，绝不后写覆盖。
      if (isUniqueViolation(error)) throw workspaceStateConflict('版本号分配冲突，请刷新后重试')
      throw error
    }

    assertUploadParsed(prepared.extraction)
    return { ...await this.uploadedFile(prepared), logicalFileId: input.logicalFileId, versionNo }
  }

  /**
   * Resolve one version to its immutable object id for download. The caller still
   * runs `readFile` on the result, so the existing read gate
   * (`readFile` → `canReadWorkspaceObject`) remains the single authorization
   * decision — archived workspaces stay readable for current members, removed
   * members are denied.
   */
  async resolveWorkspaceFileVersionFileId(input: {
    workspaceId: string
    logicalFileId: string
    versionNo: number
    actorUserId: string
  }): Promise<string> {
    const access = await this.workspaces.resolveReadableWorkspace(input.workspaceId, input.actorUserId)
    if (access.type === 'personal') throw requestInvalid('仅支持团队工作空间下载文件版本')

    const [row] = await this.database<{ fileObjectId: string; removedAt: Date | null }[]>`
      select wfv.file_object_id as "fileObjectId", f.removed_at as "removedAt"
        from workspace_file_versions wfv
        join file_objects f on f.tenant_id = wfv.tenant_id and f.id = wfv.file_object_id
        join workspace_files wf on wf.tenant_id = wfv.tenant_id and wf.id = wfv.logical_file_id
       where wfv.tenant_id = ${tenantId} and wfv.logical_file_id = ${input.logicalFileId}
         and wfv.version_no = ${input.versionNo} and wf.workspace_id = ${input.workspaceId}
         and wf.status = 'active'
    `
    if (!row || row.removedAt) throw authorizationDenied('文件不存在或不可访问')
    return row.fileObjectId
  }

  /**
   * Logical removal of a shared workspace file (1B-T3 + TW-07): the logical file
   * leaves the effective list and every version object is marked removed so it
   * cannot be referenced again; version rows, objects, parse results and every
   * historical run reference stay intact (AC-13). Accepts either the logical file
   * id or any version's object id (the pre-TW-07 endpoint contract).
   */
  async removeWorkspaceFile(workspaceId: string, fileId: string, actorUserId: string): Promise<{ id: string; removed: true }> {
    const access = await this.workspaces.resolveAccessibleWorkspace(workspaceId, actorUserId)
    if (access.type === 'personal') throw requestInvalid('仅支持团队工作空间移除共享文件')
    // 早失败用的角色探测；真正的判定在事务内（见下面 canManageAllLocked）。
    await this.workspaceMemberRole(workspaceId, actorUserId)

    return this.database.begin(async (transaction) => {
      // 事务内复核（质量评审 F6）：锁空间行后再确认「空间活跃 + 调用者仍是成员」，
      // 避免并发撤权/归档穿透。成员权限相同（设计方案 14.6），任何成员都可移除。
      await this.lockActiveWorkspaceForFileWrite(transaction, workspaceId, actorUserId)
      // 先按逻辑文件 ID 解析；兼容既有端点：也用某个版本的对象 ID 定位逻辑文件。
      const [direct] = await transaction<{ id: string; createdBy: string; removedAt: Date | null }[]>`
        select id, created_by as "createdBy", removed_at as "removedAt"
          from workspace_files
         where tenant_id = ${tenantId} and workspace_id = ${workspaceId} and id = ${fileId}
         for update
      `
      let logical = direct
      if (!logical) {
        const [version] = await transaction<{ logicalFileId: string }[]>`
          select logical_file_id as "logicalFileId"
            from workspace_file_versions
           where tenant_id = ${tenantId} and file_object_id = ${fileId}
        `
        if (version) {
          const [locked] = await transaction<{ id: string; createdBy: string; removedAt: Date | null }[]>`
            select id, created_by as "createdBy", removed_at as "removedAt"
              from workspace_files
             where tenant_id = ${tenantId} and workspace_id = ${workspaceId} and id = ${version.logicalFileId}
             for update
          `
          logical = locked
        }
      }

      if (logical) {
        if (logical.removedAt) return { id: fileId, removed: true }
        await transaction`
          update workspace_files
             set status = 'removed', removed_at = now(), removed_by = ${actorUserId}, updated_at = now()
           where tenant_id = ${tenantId} and id = ${logical.id} and status = 'active'
        `
        await transaction`
          update file_objects set removed_at = now(), removed_by = ${actorUserId}
           where tenant_id = ${tenantId} and removed_at is null
             and id in (
               select file_object_id from workspace_file_versions
                where tenant_id = ${tenantId} and logical_file_id = ${logical.id}
             )
        `
        // 逻辑文件移除是一条团队动态；一个逻辑文件只会从 active 变成 removed
        // 一次（上面的 removedAt 早退保证），所以逻辑文件 id 就是确定性去重键。
        await recordWorkspaceActivity(transaction, {
          workspaceId,
          kind: 'file_removed',
          actorUserId,
          objectType: 'file',
          objectId: logical.id,
          dedupeKey: `file_removed:${logical.id}`,
          metadata: { logicalFileId: logical.id },
        })
        return { id: fileId, removed: true }
      }

      // 兼容 TW-07 之前直接落在 file_objects 上的共享文件（无逻辑文件行）。
      const [file] = await transaction<{ uploadedBy: string; removedAt: Date | null }[]>`
        select uploaded_by as "uploadedBy", removed_at as "removedAt"
          from file_objects
         where tenant_id = ${tenantId} and id = ${fileId} and workspace_id = ${workspaceId}
           and session_id is null
         for update
      `
      if (!file) throw authorizationDenied('文件不存在或不可访问')
      if (file.removedAt) return { id: fileId, removed: true }
      await transaction`
        update file_objects set removed_at = now(), removed_by = ${actorUserId}
         where tenant_id = ${tenantId} and id = ${fileId} and removed_at is null
      `
      // 兼容路径（TW-07 之前直接落在 file_objects 上的共享文件）：对象 id 即去重键。
      await recordWorkspaceActivity(transaction, {
        workspaceId,
        kind: 'file_removed',
        actorUserId,
        objectType: 'file',
        objectId: fileId,
        dedupeKey: `file_removed:${fileId}`,
        metadata: {},
      })
      return { id: fileId, removed: true }
    })
  }

  /** Current team role of the actor, or null when not a member. */
  private async workspaceMemberRole(workspaceId: string, actorUserId: string) {
    const [member] = await this.database<{ role: 'owner' | 'member' }[]>`
      select member_role as role from workspace_members
       where tenant_id = ${tenantId} and workspace_id = ${workspaceId} and user_id = ${actorUserId}
    `
    if (!member) throw workspaceAccessDenied()
    return member.role
  }

  async storeSessionFile(sessionId: string, name: string, mimeType: string, bytes: Buffer, actorUserId: string) {
    const [session] = await this.database<{ id: string; workspaceId: string; createdBy: string; workspaceType: string | null }[]>`
      select s.id, s.workspace_id as "workspaceId", s.created_by as "createdBy",
             w.workspace_type as "workspaceType"
        from sessions s
        left join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
       where s.tenant_id = ${tenantId} and s.id = ${sessionId} and s.status = 'active'
    `
    if (!session) throw authorizationDenied('Session 不存在或不可访问')
    // 上传属执行轨（3-T1）：归档不改 session.status，必须单独校验所属空间仍活跃，
    // 否则归档空间仍可上传会话附件（符合性评审 P1-2，实测返回 201）。
    await this.requireActiveWorkspace(session.workspaceId, actorUserId)
    if (session.workspaceType === 'team') {
      // TW-10 共享会话：任何成员可在共享讨论串中附加文件（与发言同一写轨）。
      // 预检只是尽早失败——真正的复核在 storeTeamSessionInputFile 的空间锁内（H4）。
      await this.assertCanWriteWorkspaceFiles(session.workspaceId, actorUserId)
      return this.storeTeamSessionInputFile({
        sessionId, workspaceId: session.workspaceId, name, mimeType, bytes, actorUserId,
      })
    }
    if (session.createdBy !== actorUserId) {
      throw authorizationDenied('Session 不存在或不可访问')
    }
    return this.storeInputFile({ workspaceId: session.workspaceId, sessionId, name, mimeType, bytes, actorUserId })
  }

  /**
   * 团队共享会话附件（H4）：对象行在空间锁内落库，锁序 workspaces → sessions
   * 与发言/归档/开跑一致；锁内复核「空间活跃 + 会话活跃 + 调用者仍是非只读
   * 成员」，受理检查与对象落库之间的降级/移出/归档在此被拒。
   */
  private async storeTeamSessionInputFile(input: {
    sessionId: string
    workspaceId: string
    name: string
    mimeType: string
    bytes: Buffer
    actorUserId: string
  }) {
    const { sessionId, workspaceId, name, mimeType, bytes, actorUserId } = input
    const prepared = await this.prepareUpload({ workspaceId, sessionId, name, mimeType, bytes, actorUserId })
    await this.database.begin(async (transaction) => {
      const [locked] = await transaction<{ sessionStatus: string }[]>`
        select s.status as "sessionStatus"
          from sessions s
          join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
         where s.tenant_id = ${tenantId} and s.id = ${sessionId}
           and w.id = ${workspaceId}
           and w.workspace_type = 'team' and w.status = 'active'
         for update of w, s
      `
      if (!locked || locked.sessionStatus !== 'active') {
        throw authorizationDenied('Session 不存在或不可访问')
      }
      const [member] = await transaction<{ role: string }[]>`
        select member_role as role from workspace_members
         where tenant_id = ${tenantId} and workspace_id = ${workspaceId}
           and user_id = ${actorUserId}
      `
      if (!member) throw workspaceAccessDenied()
      await this.insertUpload(transaction, prepared)
    })
    assertUploadParsed(prepared.extraction)
    return this.uploadedFile(prepared)
  }

  /**
   * 回收“已上传但 Run 创建失败”的会话附件。只允许上传人清理；一旦文件已被任何
   * Run 输入引用，就按已参与历史保留，不再移除（AC-13）。
   */
  async discardSessionFile(sessionId: string, fileId: string, actorUserId: string) {
    return this.database.begin(async (transaction) => {
      // 锁序与统一约定一致：workspaces → file_objects（二审残留 2）。先解析
      // 会话所属空间并取空间锁，再锁文件行——不能反过来，否则与「先锁空间
      // 再锁文件」的上传/发布路径互相等待构成死锁。
      const [session] = await transaction<{ workspaceId: string | null }[]>`
        select workspace_id as "workspaceId" from sessions
         where tenant_id = ${tenantId} and id = ${sessionId}
      `
      // 团队会话附件回收也是执行轨写入：与上传/移除同一事务内复核——空间仍
      // 活跃且调用者仍是成员（上传人本人清理不额外拦只读角色，同移除规则）。
      if (session?.workspaceId) {
        await this.lockActiveWorkspaceForFileWrite(transaction, session.workspaceId, actorUserId)
      }
      const [file] = await transaction<{ uploadedBy: string; removedAt: Date | null }[]>`
        select uploaded_by as "uploadedBy", removed_at as "removedAt"
          from file_objects
         where tenant_id = ${tenantId} and id = ${fileId} and session_id = ${sessionId}
         for update
      `
      if (!file || file.uploadedBy !== actorUserId) {
        throw authorizationDenied('文件不存在或不可访问')
      }
      if (file.removedAt) return { id: fileId, removed: true }
      const [reference] = await transaction<{ referenced: boolean }[]>`
        select exists(
          select 1 from run_input_files
           where tenant_id = ${tenantId} and file_id = ${fileId}
        ) as "referenced"
      `
      if (reference?.referenced) return { id: fileId, removed: false }
      await transaction`
        update file_objects set removed_at = now(), removed_by = ${actorUserId}
         where tenant_id = ${tenantId} and id = ${fileId} and removed_at is null
      `
      return { id: fileId, removed: true }
    })
  }

  /**
   * 文件写入的事务内复核（质量评审 F6）：先取空间行锁——与归档、开跑、成员变更
   * 同一把锁、同一顺序（workspaces → …）——再在锁内确认空间仍活跃且调用者仍有
   * 上传资格。事务外的检查只用于尽早失败，不能作为唯一依据。
   */
  private async lockActiveWorkspaceForFileWrite(
    transaction: DatabaseTransaction,
    workspaceId: string,
    actorUserId: string,
  ) {
    const [workspace] = await transaction<{ status: string }[]>`
      select status from workspaces
       where tenant_id = ${tenantId} and id = ${workspaceId}
       for update
    `
    if (!workspace) throw authorizationDenied('工作空间不存在或不可访问')
    if (workspace.status !== 'active') {
      throw authorizationDenied('工作空间已归档，仅支持有权限的只读查看与下载')
    }
    const [member] = await transaction<{ role: string }[]>`
      select member_role as role from workspace_members
       where tenant_id = ${tenantId} and workspace_id = ${workspaceId}
         and user_id = ${actorUserId}
    `
    if (!member) throw workspaceAccessDenied()
  }

  /** 团队空间文件上传的成员闸门：空间成员（设计方案 14.6 起没有只读身份）才能上传。 */
  private async assertCanWriteWorkspaceFiles(workspaceId: string, actorUserId: string) {
    await this.workspaceMemberRole(workspaceId, actorUserId)
  }

  /**
   * Execution-track guard for writes that reach a workspace only through a session
   * or file row: personal spaces are the caller's own, team spaces must be active.
   */
  private async requireActiveWorkspace(workspaceId: string, actorUserId: string) {
    const access = await this.workspaces.resolveAccessibleWorkspace(workspaceId, actorUserId)
    if (access.type === 'personal' && access.id !== `ws-personal-${actorUserId}`) {
      throw authorizationDenied('工作空间不存在或不可访问')
    }
    return access
  }

  /** 运行输入文件的准备、复核与挂载在 RuntimeInputFiles 中（审核 30 拆分）；这里保留原入口。 */
  recheckRuntimeFiles(manifest: RuntimeManifest): Promise<void> {
    return this.runtimeInputs.recheckRuntimeFiles(manifest)
  }

  prepareRuntimeFiles(input: Parameters<RuntimeInputFiles['prepareRuntimeFiles']>[0]): Promise<PreparedRuntimeFile[]> {
    return this.runtimeInputs.prepareRuntimeFiles(input)
  }

  listCarriedSessionFileIds(input: { sessionId: string; userId: string; ownUploadsOnly?: boolean; beforeRunId?: string }): Promise<string[]> {
    return this.runtimeInputs.listCarriedSessionFileIds(input)
  }

  listRunInputFiles(runId: string): Promise<Array<{ id: string; name: string }>> {
    return this.runtimeInputs.listRunInputFiles(runId)
  }

  readRuntimeOriginal(manifest: RuntimeManifest, fileId: string): Promise<Buffer> {
    return this.runtimeInputs.readRuntimeOriginal(manifest, fileId)
  }

  assertRuntimeFileAccess(input: Parameters<RuntimeInputFiles['assertRuntimeFileAccess']>[0]): Promise<void> {
    return this.runtimeInputs.assertRuntimeFileAccess(input)
  }

  /**
   * Collect task-local files only after DSH has completed its turn. Output is
   * validated before one database transaction publishes immutable Artifact
   * versions, so a partial or unsafe output set never appears in the UI.
   */
  async publishRuntimeArtifacts(input: {
    manifest: import('../../runtime/runtime-types.ts').RuntimeManifest
    workspaceDirectory: string
  }): Promise<RuntimeArtifactCollection> {
    const { manifest } = input
    // 管理侧 purpose 不产生员工成果；自动化任务（purpose='automation'）是
    // 员工运行，仍走正常成果收集（AG-03）。
    if (isAdminRunPurpose(manifest.purpose)) return { published: [], skipped: [], skippedTotal: 0 }
    const workspaceRoot = resolve(input.workspaceDirectory)
    const outputRoot = resolve(workspaceRoot, 'output')
    if (!outputRoot.startsWith(`${workspaceRoot}/`)) throw invalidRequest('Runtime 成果目录无效')
    // 执行隔离 1c：output/ 本身可能被容器内代码换成指向宿主目录的链接，读取前先确认。
    await assertRealWorkspaceDirectory(workspaceRoot, outputRoot)
    await this.requireActiveWorkspace(manifest.workspace_id, manifest.user_context.user_id)
    const entries = await readdir(outputRoot, { withFileTypes: true })

    // EX-02：本 Attempt 挂载过同会话的成果、并输出同名文件时，登记为该成果的下一版本；
    // 未引用或同名指向多个成果（无法确定）时仍作为新成果，不把碰巧同名的文件串成版本。
    const revisable = new Map<string, string | null>()
    // 引用版本的内容摘要：原样复制回 output/ 的同名文件不产生新版本（执行隔离 2b-4）。
    const referencedSha = new Map<string, string>()
    if (manifest.session_id) {
      const referenced = await this.database<{ name: string; artifactId: string; sha256: string | null }[]>`
        select distinct a.name, a.id as "artifactId", f.sha256
          from run_input_files rif
          join artifact_versions av on av.tenant_id = rif.tenant_id and av.file_object_id = rif.file_id
          join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
          join file_objects f on f.tenant_id = av.tenant_id and f.id = av.file_object_id
         where rif.tenant_id = ${tenantId} and rif.attempt_id = ${manifest.attempt_id}
           and a.session_id = ${manifest.session_id}
      `
      for (const row of referenced) {
        revisable.set(row.name, revisable.has(row.name) ? null : row.artifactId)
        if (row.sha256) referencedSha.set(`${row.artifactId}\0${row.sha256}`, row.name)
      }
    }

    // 执行隔离 2b-2：不合规的文件跳过并说明原因，不让整轮回答丢失；判断只依赖文件名与内容，
    // 同一输出重复发布得到相同结果。output/ 本身被替换、空间或授权复核失败仍整轮失败（见上文）。
    const prepared: PreparedRuntimeArtifact[] = []
    const skipped: RuntimeArtifactCollection['skipped'] = []
    let skippedTotal = 0
    const skip = (name: string, reason: ArtifactSkipReason) => {
      skippedTotal += 1
      if (skipped.length < MAX_REPORTED_SKIPS) skipped.push({ name: displayArtifactName(name), reason })
    }
    let totalBytes = 0
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const nameProblem = checkArtifactName(entry.name)
      if (nameProblem === 'invalid_name' || nameProblem === 'hidden_file') { skip(entry.name, nameProblem); continue }
      const sourcePath = resolve(outputRoot, entry.name)
      // lstat 而不是 stat：不跟随链接，也不打开管道等特殊文件；硬链接（nlink > 1）同样不收。
      const details = await lstat(sourcePath)
      if (!details.isFile() || details.nlink !== 1) { skip(entry.name, 'not_regular_file'); continue }
      if (nameProblem) { skip(entry.name, nameProblem); continue }
      if (details.size > ARTIFACT_LIMITS.maxFileBytes) { skip(entry.name, 'too_large'); continue }
      if (prepared.length >= ARTIFACT_LIMITS.maxFiles) { skip(entry.name, 'too_many_files'); continue }
      if (totalBytes + details.size > ARTIFACT_LIMITS.maxTotalBytes) { skip(entry.name, 'total_too_large'); continue }
      const bytes = await readFile(sourcePath)
      const format = artifactFormat(entry.name)!
      const contentProblem = checkArtifactContent(entry.name, bytes)
      if (contentProblem) { skip(entry.name, contentProblem); continue }
      const scan = await this.scanner.scan({ name: entry.name, mimeType: format.mimeType, bytes })
      if (!scan.clean) { skip(entry.name, 'security_scan_failed'); continue }
      const contentSha256 = createHash('sha256').update(bytes).digest('hex')
      const revises = revisable.get(entry.name)
      if (revises && referencedSha.get(`${revises}\0${contentSha256}`) === entry.name) continue
      totalBytes += bytes.length
      const identity = createHash('sha256').update(`${manifest.attempt_id}\0${entry.name}\0${contentSha256}`).digest('hex').slice(0, 32)
      const artifactIdentity = createHash('sha256').update(`${manifest.run_id}\0${entry.name}`).digest('hex').slice(0, 32)
      const fileId = `file-artifact-${identity}`
      prepared.push({
        artifactId: revisable.get(entry.name) ?? `artifact-${artifactIdentity}`,
        artifactVersionId: `artifact-version-${identity}`,
        fileId,
        name: entry.name,
        type: format.type,
        mimeType: format.mimeType,
        bytes,
        sha256: contentSha256,
        // 存储键按 ObjectStorage 契约固定为 `/` 分隔：Windows 的 path.join 会产出 `\`，被 assertObjectKey 拒绝。
        storageKey: `artifact-files/${manifest.task_id}/file-artifact-${identity}${extname(entry.name).toLowerCase()}`,
        text: artifactInputText(format.type, bytes, fileId),
      })
    }
    // 2b-3：二进制成果的解析文本在一次性容器中生成；容器本身失败时不写解析记录，启动补解析会重试。
    await this.attachBinaryArtifactTexts(prepared)

    for (const artifact of prepared) {
      await this.storage.putIfAbsent(artifact.storageKey, artifact.bytes)
      if (artifact.text) await this.storage.putIfAbsent(artifact.text.storageKey, Buffer.from(artifact.text.content, 'utf8'))
    }
    await this.database.begin(async transaction => {
      // H5：发布事务按统一锁序 Workspace → Run 取得锁，锁内复核空间活跃、
      // 发起人当前成员写资格与 Run/Attempt 一致性。成员移除/降级与空间归档
      // 都在同一空间锁下串行化，扫描到提交之间的窗口无法穿透。
      const [workspace] = await transaction<{ id: string; status: string }[]>`
        select w.id, w.status from workspaces w
         where w.tenant_id = ${tenantId} and w.id = ${manifest.workspace_id}
         for update
      `
      if (!workspace || workspace.status !== 'active') {
        throw authorizationDenied('工作空间不存在或已归档，不能发布成果文件')
      }
      const [membership] = await transaction<{ role: string }[]>`
        select member_role as role from workspace_members
         where tenant_id = ${tenantId} and workspace_id = ${manifest.workspace_id}
           and user_id = ${manifest.user_context.user_id}
      `
      if (!membership) {
        throw authorizationDenied('Run 发起人当前没有该空间的写权限，不能发布成果文件')
      }
      const [run] = await transaction<{ id: string; status: string }[]>`
        select r.id, r.status from runs r
        join tasks t on t.tenant_id = r.tenant_id and t.id = r.task_id
        left join sessions s on s.tenant_id = r.tenant_id and s.id = r.session_id
         where r.tenant_id = ${tenantId} and r.id = ${manifest.run_id}
           and r.current_attempt_id = ${manifest.attempt_id}
           and r.task_id = ${manifest.task_id}
           and r.session_id is not distinct from ${manifest.session_id}
           and r.requested_by = ${manifest.user_context.user_id}
           and t.workspace_id = ${manifest.workspace_id}
           -- TW-10：共享会话中 Run 发起人未必是会话创建者（成员可在他人讨论串中
           -- @ 触发）；Run↔Session↔Manifest 的三方绑定已构成一致性校验，
           -- 不再要求发起人等于创建者。
           and (r.session_id is null or s.status = 'active')
           -- H5：成果属于「成功执行」的一部分。取消/失败的 Run 即便产物目录里
           -- 有文件也不得发布；'succeeded' 保留给已确认成功后的幂等重发布。
           and r.status in ('running', 'succeeded')
         for update of r
      `
      if (!run) throw authorizationDenied('Run 已变化，不能发布成果文件')

      if (run.status === 'succeeded') {
        // 幂等重发布：只允许核对本 Run 已登记的成果——prepared 中每个确定性
        // artifactVersionId 都必须已存在；任何新文件名/新内容都拒绝追加。
        const existingVersions = new Set(
          (await transaction<{ id: string }[]>`
            select id from artifact_versions
             where tenant_id = ${tenantId} and source_run_id = ${manifest.run_id}
          `).map(row => row.id),
        )
        for (const artifact of prepared) {
          if (!existingVersions.has(artifact.artifactVersionId)) {
            throw workspaceStateConflict('Run 已完成，成果集只能核对既有版本，不能追加新成果')
          }
        }
        return
      }

      for (const artifact of prepared) {
        const [existing] = await transaction<{ id: string }[]>`
          select id from artifact_versions
           where tenant_id = ${tenantId} and id = ${artifact.artifactVersionId}
        `
        if (existing) continue
        await transaction`
          insert into file_objects (
            id, tenant_id, workspace_id, session_id, storage_key, original_name,
            mime_type, size_bytes, sha256, scan_status, uploaded_by
          ) values (
            ${artifact.fileId}, ${tenantId}, ${manifest.workspace_id}, ${manifest.session_id},
            ${artifact.storageKey}, ${artifact.name}, ${artifact.mimeType}, ${artifact.bytes.length},
            ${artifact.sha256}, 'clean', ${manifest.user_context.user_id}
          )
        `
        if (artifact.text) {
          await transaction`
            insert into file_extractions (
              id, tenant_id, file_id, extractor_version, detected_type, status,
              text_storage_key, text_sha256, character_count, page_count, sheet_count, row_count
            ) values (
              ${`extraction-${artifact.fileId}`}, ${tenantId}, ${artifact.fileId}, ${artifact.text.extractorVersion},
              ${artifact.text.detectedType}, 'succeeded', ${artifact.text.storageKey}, ${artifact.text.sha256},
              ${artifact.text.content.length}, ${artifact.text.pageCount ?? null}, ${artifact.text.sheetCount ?? null}, ${artifact.text.rowCount}
            )
          `
        } else if (artifact.textFailure) {
          await transaction`
            insert into file_extractions (
              id, tenant_id, file_id, extractor_version, detected_type, status, error_code, error_message
            ) values (
              ${`extraction-${artifact.fileId}`}, ${tenantId}, ${artifact.fileId}, ${CONTAINER_EXTRACTOR_VERSION},
              ${artifact.textFailure.detectedType}, 'failed', ${artifact.textFailure.code}, ${artifact.textFailure.message}
            )
          `
        }
        await transaction`
          insert into artifacts (
            id, tenant_id, workspace_id, session_id, task_id, name, artifact_type, created_by
          ) values (
            ${artifact.artifactId}, ${tenantId}, ${manifest.workspace_id}, ${manifest.session_id}, ${manifest.task_id},
            ${artifact.name}, ${artifact.type}, ${manifest.user_context.user_id}
          )
          on conflict (id) do nothing
        `
        const [version] = await transaction<{ versionNo: number }[]>`
          select coalesce(max(version_no), 0)::integer + 1 as "versionNo"
            from artifact_versions
           where tenant_id = ${tenantId} and artifact_id = ${artifact.artifactId}
        `
        await transaction`
          insert into artifact_versions (
            id, tenant_id, artifact_id, version_no, file_object_id, source_run_id, source_attempt_id
          ) values (
            ${artifact.artifactVersionId}, ${tenantId}, ${artifact.artifactId},
            ${version?.versionNo ?? 1}, ${artifact.fileId}, ${manifest.run_id}, ${manifest.attempt_id}
          )
        `
      }
    })
    return { published: prepared.map(artifact => ({ name: artifact.name, size: artifact.bytes.length })), skipped, skippedTotal }
  }

  /**
   * EX-02 backfill: artifacts published before artifacts kept their text have no extraction and
   * cannot be attached to a later turn. Re-reads their bytes and records the same extraction
   * publishing writes now. Idempotent; artifacts whose text is unusable are skipped.
   */
  async backfillArtifactExtractions(limit = 1000): Promise<{ inspected: number; extracted: number }> {
    const rows = await this.database<{ fileId: string; storageKey: string; artifactType: Artifact['type'] }[]>`
      select distinct on (f.id) f.id as "fileId", f.storage_key as "storageKey", a.artifact_type as "artifactType"
        from artifact_versions av
        join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
        join file_objects f on f.tenant_id = av.tenant_id and f.id = av.file_object_id
       where av.tenant_id = ${tenantId} and f.removed_at is null and f.scan_status = 'clean'
         and a.artifact_type in ('markdown', 'text', 'csv', 'html')
         and not exists (select 1 from file_extractions fe where fe.tenant_id = f.tenant_id and fe.file_id = f.id)
       order by f.id
       limit ${limit}
    `
    let extracted = 0
    for (const row of rows) {
      let bytes: Buffer
      try {
        bytes = await this.storage.get(row.storageKey)
      } catch {
        continue
      }
      const text = artifactInputText(row.artifactType, bytes, row.fileId)
      if (!text) {
        // 记为失败解析：成果仍不可引用，但下次启动不再重复读取。
        await this.database`
          insert into file_extractions (
            id, tenant_id, file_id, extractor_version, detected_type, status, error_code, error_message
          ) values (
            ${`extraction-${row.fileId}`}, ${tenantId}, ${row.fileId}, ${SERVICE_EXTRACTOR_VERSION},
            ${row.artifactType === 'csv' ? 'csv' : 'text'}, 'failed', 'ARTIFACT_TEXT_UNUSABLE',
            '成果不是有效的 UTF-8 文本、为空或超过 512000 字符，不能在后续对话中引用'
          )
          on conflict (id) do nothing
        `
        continue
      }
      await this.storage.putIfAbsent(text.storageKey, Buffer.from(text.content, 'utf8'))
      const inserted = await this.database`
        insert into file_extractions (
          id, tenant_id, file_id, extractor_version, detected_type, status,
          text_storage_key, text_sha256, character_count, row_count
        ) values (
          ${`extraction-${row.fileId}`}, ${tenantId}, ${row.fileId}, ${SERVICE_EXTRACTOR_VERSION}, ${text.detectedType}, 'succeeded',
          ${text.storageKey}, ${text.sha256}, ${text.content.length}, ${text.rowCount}
        )
        on conflict (id) do nothing
      `
      extracted += inserted.count
    }
    return { inspected: rows.length, extracted }
  }

  /**
   * 2b-3 backfill: binary artifacts without any extraction (published before 2b-3, or while the
   * extraction container could not run) get container-extracted text. Meant to run in the
   * background after startup; when a batch's container fails the rest waits for the next start.
   */
  async backfillBinaryArtifactExtractions(limit = 200): Promise<{ inspected: number; extracted: number; failed: number }> {
    const counts = { inspected: 0, extracted: 0, failed: 0 }
    if (!this.artifactTextExtractor) return counts
    const rows = await this.database<{ fileId: string; storageKey: string; artifactType: BinaryTextType }[]>`
      select distinct on (f.id) f.id as "fileId", f.storage_key as "storageKey", a.artifact_type as "artifactType"
        from artifact_versions av
        join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
        join file_objects f on f.tenant_id = av.tenant_id and f.id = av.file_object_id
       where av.tenant_id = ${tenantId} and f.removed_at is null and f.scan_status = 'clean'
         and a.artifact_type = any(${BINARY_TEXT_TYPES as BinaryTextType[]})
         and f.size_bytes <= ${ARTIFACT_LIMITS.maxFileBytes}
         and not exists (select 1 from file_extractions fe where fe.tenant_id = f.tenant_id and fe.file_id = f.id)
       order by f.id
       limit ${limit}
    `
    counts.inspected = rows.length
    for (let start = 0; start < rows.length; start += BACKFILL_BATCH_FILES) {
      const batch: Array<{ fileId: string; type: BinaryTextType; bytes: Buffer }> = []
      for (const row of rows.slice(start, start + BACKFILL_BATCH_FILES)) {
        const bytes = await this.storage.get(row.storageKey).catch(() => null)
        if (bytes) batch.push({ fileId: row.fileId, type: row.artifactType, bytes })
      }
      const results = await this.artifactTextExtractor.extract(batch.map(file => ({ name: file.fileId, type: file.type, bytes: file.bytes })))
      for (const [index, file] of batch.entries()) {
        const result = results[index]
        if (!result) continue
        if (result.ok) {
          const text = binaryArtifactText(file.fileId, result)
          await this.storage.putIfAbsent(text.storageKey, Buffer.from(text.content, 'utf8'))
          const inserted = await this.database`
            insert into file_extractions (
              id, tenant_id, file_id, extractor_version, detected_type, status,
              text_storage_key, text_sha256, character_count, page_count, sheet_count, row_count
            ) values (
              ${`extraction-${file.fileId}`}, ${tenantId}, ${file.fileId}, ${CONTAINER_EXTRACTOR_VERSION}, ${text.detectedType}, 'succeeded',
              ${text.storageKey}, ${text.sha256}, ${text.content.length}, ${text.pageCount ?? null}, ${text.sheetCount ?? null}, ${text.rowCount}
            )
            on conflict (id) do nothing
          `
          counts.extracted += inserted.count
        } else {
          const inserted = await this.database`
            insert into file_extractions (
              id, tenant_id, file_id, extractor_version, detected_type, status, error_code, error_message
            ) values (
              ${`extraction-${file.fileId}`}, ${tenantId}, ${file.fileId}, ${CONTAINER_EXTRACTOR_VERSION},
              ${result.detectedType}, 'failed', ${result.code}, ${result.message}
            )
            on conflict (id) do nothing
          `
          counts.failed += inserted.count
        }
      }
    }
    return counts
  }

  /**
   * 2b-3: binary artifacts get their text from the container extractor. A file-level failure is
   * recorded (the artifact can still be mounted as its original file); when the container itself
   * cannot run nothing is recorded, publishing goes on, and the startup backfill retries.
   */
  private async attachBinaryArtifactTexts(artifacts: PreparedRuntimeArtifact[]) {
    const pending = artifacts.flatMap(artifact => {
      const type = BINARY_TEXT_TYPES.find(candidate => candidate === artifact.type)
      return type && !artifact.text ? [{ artifact, type }] : []
    })
    if (!pending.length || !this.artifactTextExtractor) return
    let results: Array<ArtifactTextExtraction | null>
    try {
      results = await this.artifactTextExtractor.extract(
        pending.map(({ artifact, type }) => ({ name: artifact.name, type, bytes: artifact.bytes })), { budgetMs: PUBLISH_EXTRACTION_BUDGET_MS },
      )
    } catch (error) {
      console.warn(`artifact text extraction unavailable; binary artifacts are published without text: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const [index, { artifact }] of pending.entries()) {
      const result = results[index]
      if (!result) continue
      if (result.ok) artifact.text = binaryArtifactText(artifact.fileId, result)
      else artifact.textFailure = { detectedType: result.detectedType, code: result.code, message: result.message }
    }
  }

  async getRunInputFileIds(runId: string, attemptId?: string | null) {
    // attemptId 显式传入时固定到该 Attempt（评审中2）：重试读取来源输入必须
    // 固定在校验过的来源 Attempt 上，不能跟随随后可能推进的 current 指针。
    if (attemptId !== undefined) {
      if (!attemptId) return []
      const rows = await this.database<{ fileId: string }[]>`
        select rif.file_id as "fileId" from run_input_files rif
         where rif.tenant_id = ${tenantId} and rif.run_id = ${runId}
           and rif.attempt_id = ${attemptId}
         order by rif.created_at
      `
      return rows.map(row => row.fileId)
    }
    const rows = await this.database<{ fileId: string }[]>`
      select rif.file_id as "fileId" from run_input_files rif
      join runs r on r.tenant_id = rif.tenant_id and r.current_attempt_id = rif.attempt_id
       where rif.tenant_id = ${tenantId} and rif.run_id = ${runId}
       order by rif.created_at
    `
    return rows.map(row => row.fileId)
  }

  /**
   * Validates, scans and parses an upload, then stores its bytes and text. Nothing is written to the
   * database: the caller inserts the rows with `insertUpload` in the transaction that rechecks access,
   * because parsing may have taken minutes. Throws 503 and stores nothing when the file could not be
   * tried; a file that cannot be read is returned as a failed extraction, to be recorded.
   */
  private async prepareUpload(input: {
    workspaceId: string
    sessionId: string | null
    name: string
    mimeType: string
    bytes: Buffer
    actorUserId: string
  }): Promise<PreparedUpload> {
    const { workspaceId, sessionId, name, mimeType, bytes } = input
    const extension = extname(name).toLowerCase()
    if (!allowedExtensions.has(extension)) throw invalidRequest('仅支持 PDF、DOCX、XLSX、CSV、TXT 和 Markdown 文件')
    if (bytes.length < 1 || bytes.length > 20 * 1024 * 1024) throw invalidRequest('文件大小必须为 1 B～20 MB')
    const scan = await this.scanner.scan({ name, mimeType, bytes })
    // 安全扫描拒绝是请求内容不合法，不是服务器故障：裸 Error 不含分类关键字会被
    // 映射成 500（质量评审实测 `MZ…` 请求体返回 500），改抛类型化 422。
    if (!scan.clean) {
      throw requestInvalid(`文件安全检查未通过：${scan.reason ?? '未知原因'}`)
    }
    const fileId = `file-${randomUUID()}`
    const extraction = await this.extractUpload(fileId, name, bytes, extension)
    const storageKey = `${sessionId ? 'session-files' : 'workspace-files'}/${sessionId ?? workspaceId}/${fileId}${extension}`
    await this.storage.putIfAbsent(storageKey, bytes)
    if (extraction.ok) await this.storage.putIfAbsent(extraction.text.storageKey, Buffer.from(extraction.text.content, 'utf8'))
    return { ...input, fileId, extension, storageKey, extraction, sha256: createHash('sha256').update(bytes).digest('hex') }
  }

  private async extractUpload(fileId: string, name: string, bytes: Buffer, extension: string): Promise<UploadExtraction> {
    const type = BINARY_TEXT_TYPES.find(candidate => `.${candidate}` === extension)
    if (type) {
      const failed = (code: string, message: string): UploadExtraction => ({
        ok: false, extractorVersion: CONTAINER_EXTRACTOR_VERSION, detectedType: type, code, message, suggestion: extractionFailureSuggestion(code),
      })
      // PDF 头允许出现在前 1024 字节内；Office 文件是 ZIP，加密后则不是。明显不符的不必启动容器。
      const signed = type === 'pdf' ? bytes.subarray(0, 1024).includes('%PDF-') : bytes.subarray(0, 2).toString('latin1') === 'PK'
      if (!signed) return failed('FILE_UNREADABLE', '文件需要密码或已损坏')
      let result: ArtifactTextExtraction | null | undefined
      try {
        if (!this.uploadTextExtractor) throw new Error('解析容器未配置')
        ;[result] = await this.uploadTextExtractor.extract([{ name, type, bytes }])
      } catch (error) {
        console.warn(`upload text extraction unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!result) throw new RequestError(503, 'FILE_EXTRACTION_UNAVAILABLE', '暂时无法解析文件', '请稍后重试。')
      return result.ok ? { ok: true, text: binaryArtifactText(fileId, result) } : failed(result.code, result.message)
    }
    try {
      const result = await extractDocumentOffThread(name, bytes)
      return {
        ok: true,
        text: {
          extractorVersion: SERVICE_EXTRACTOR_VERSION,
          content: result.text,
          sha256: createHash('sha256').update(result.text).digest('hex'),
          storageKey: `extractions/${fileId}/${SERVICE_EXTRACTOR_VERSION}.txt`,
          detectedType: result.detectedType,
          rowCount: result.rowCount,
          sheetCount: result.detectedType === 'csv' ? 1 : null,
        },
      }
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error('未知解析错误')
      const code = 'code' in error && typeof error.code === 'string' ? error.code : 'FILE_EXTRACTION_FAILED'
      return {
        ok: false, extractorVersion: SERVICE_EXTRACTOR_VERSION, detectedType: detectedType(extension), code,
        message: `文件解析失败（${code}）：${error.message}`,
      }
    }
  }

  /** The immutable object and its parse outcome; a failure is kept as a failed extraction (AC-13). */
  private async insertUpload(transaction: DatabaseTransaction, upload: PreparedUpload) {
    await transaction`
      insert into file_objects (
        id, tenant_id, workspace_id, session_id, storage_key, original_name, mime_type,
        size_bytes, sha256, scan_status, uploaded_by
      ) values (
        ${upload.fileId}, ${tenantId}, ${upload.workspaceId}, ${upload.sessionId}, ${upload.storageKey},
        ${upload.name}, ${upload.mimeType || 'application/octet-stream'},
        ${upload.bytes.length}, ${upload.sha256}, 'clean', ${upload.actorUserId}
      )
    `
    const extractionId = `extraction-${randomUUID()}`
    if (upload.extraction.ok) {
      const { text } = upload.extraction
      await transaction`
        insert into file_extractions (
          id, tenant_id, file_id, extractor_version, detected_type, status,
          text_storage_key, text_sha256, character_count, page_count, sheet_count, row_count
        ) values (
          ${extractionId}, ${tenantId}, ${upload.fileId}, ${text.extractorVersion}, ${text.detectedType}, 'succeeded',
          ${text.storageKey}, ${text.sha256}, ${text.content.length}, ${text.pageCount ?? null},
          ${text.sheetCount ?? null}, ${text.rowCount}
        )
      `
      return
    }
    const { extraction } = upload
    await transaction`
      insert into file_extractions (
        id, tenant_id, file_id, extractor_version, detected_type, status, error_code, error_message
      ) values (
        ${extractionId}, ${tenantId}, ${upload.fileId}, ${extraction.extractorVersion}, ${extraction.detectedType}, 'failed',
        ${extraction.code}, ${extraction.message.slice(0, 500)}
      )
    `
  }

  private async uploadedFile(upload: PreparedUpload) {
    return {
      id: upload.fileId,
      name: upload.name,
      size: formatSize(upload.bytes.length),
      type: upload.extension.slice(1).toUpperCase(),
      uploadedBy: await this.userDisplayName(upload.actorUserId),
      uploadedAt: '刚刚',
      extractionStatus: 'succeeded' as const,
    }
  }

  /** 个人空间的文件与会话附件。解析可能耗时一两分钟，落库时重新确认空间与会话仍可写。 */
  private async storeInputFile(input: {
    workspaceId: string
    sessionId: string | null
    name: string
    mimeType: string
    bytes: Buffer
    actorUserId: string
  }) {
    const prepared = await this.prepareUpload(input)
    await this.database.begin(async (transaction) => {
      const [workspace] = await transaction<{ status: string }[]>`
        select status from workspaces where tenant_id = ${tenantId} and id = ${input.workspaceId} for update
      `
      if (workspace?.status !== 'active') throw authorizationDenied('工作空间不存在或不可访问')
      if (input.sessionId) {
        const [session] = await transaction<{ id: string }[]>`
          select id from sessions
           where tenant_id = ${tenantId} and id = ${input.sessionId}
             and status = 'active' and created_by = ${input.actorUserId}
           for update
        `
        if (!session) throw authorizationDenied('Session 不存在或不可访问')
      }
      await this.insertUpload(transaction, prepared)
    })
    assertUploadParsed(prepared.extraction)
    return this.uploadedFile(prepared)
  }

  async readFile(fileId: string, actorUserId: string) {
    const [row] = await this.database<FileRow[]>`
      select f.id, f.storage_key as "storageKey", f.original_name as "originalName",
             f.mime_type as "mimeType", f.size_bytes as "sizeBytes", f.created_at as "createdAt",
             f.workspace_id as "workspaceId",
             u.display_name as "uploadedBy"
        from file_objects f
        join users u on u.tenant_id = f.tenant_id and u.id = f.uploaded_by
       where f.tenant_id = ${tenantId} and f.id = ${fileId} and f.scan_status = 'clean'
         and f.removed_at is null
         and (
           -- TW-10 共享会话：会话附件对会话所属空间的现任成员可读（含个人空间的
           -- 本人——个人空间成员行即 owner）；下方 canReadWorkspaceObject 仍复核
           -- 移出/归档口径。其他空间的会话附件不进入候选。
           f.session_id in (
             select s.id from sessions s
              where s.tenant_id = ${tenantId}
                and exists (
                  select 1 from workspace_members sm
                   where sm.tenant_id = s.tenant_id and sm.workspace_id = s.workspace_id
                     and sm.user_id = ${actorUserId}
                )
           )
           -- 空间共享文件（session_id 为空）。刻意限定 session_id is null：挂在其他
           -- 空间会话下的附件不属于本空间共享讨论，成员身份不得成为读取依据
           -- （方案 §5「查看他人私有对话与未发布成果：不允许」在同空间共享模型下
           -- 保留跨空间隔离）。
           or (
             f.session_id is null
             and f.workspace_id in (
               select w.id from workspaces w
                -- 3-T1 读取轨：候选空间包含归档，最终是否放行由下方 canReadWorkspaceObject
                -- 按「现任成员」统一判定（归档空间对现任成员只读保留，对非成员与不存在
                -- 空间仍然 fail-closed）。这里若不含 archived，共享文件即使对现任成员
                -- 也会在候选阶段被误判为「不存在」。
                where w.tenant_id = ${tenantId} and w.status in ('active', 'archived')
                  and (
                    (w.workspace_type = 'personal' and w.created_by = ${actorUserId})
                    or (
                      w.workspace_type = 'team'
                      and exists (
                        select 1 from workspace_members wm
                         where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id
                           and wm.user_id = ${actorUserId}
                      )
                    )
                  )
             )
           )
         )
    `
    if (!row) throw authorizationDenied('文件不存在或不可访问')
    // 会话作者分支不校验团队身份：被移出/退出的成员仍能命中本人旧会话文件，
    // 必须再按对象所属空间复核当前团队读权限（1B-T4 / AC-09）。3-T1 起该门禁走
    // 读取轨：归档空间的现任成员可读，被移出成员与非成员一律拒绝。拒绝统一走
    // 类型化授权错误，并保持与「不存在」相同文案，避免用 fileId 枚举团队对象。
    try {
      await this.authorization.authorizeWorkbench({
        userId: actorUserId, workspaceId: row.workspaceId, allowArchived: true,
      })
    } catch (error) {
      if (isAuthorizationDenial(error)) throw authorizationDenied('文件不存在或不可访问')
      throw error
    }
    return { name: row.originalName, mimeType: row.mimeType, bytes: await this.storage.get(row.storageKey) }
  }

  async artifactFileId(artifactId: string, version: number | undefined, actorUserId: string) {
    const [row] = await this.database<{ fileId: string; workspaceId: string }[]>`
      select av.file_object_id as "fileId", a.workspace_id as "workspaceId"
        from artifact_versions av
        join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
        left join tasks t on t.tenant_id = a.tenant_id and t.id = a.task_id
       where av.tenant_id = ${tenantId} and av.artifact_id = ${artifactId}
         -- 会话成果沿用 Workspace 现任成员读取；无 Session Task 成果只向
         -- Task 发起者暴露。两条路径都在下方复核当前 Workspace 读权限。
         and exists (
           select 1 from workspace_members sm
            where sm.tenant_id = a.tenant_id and sm.workspace_id = a.workspace_id
              and sm.user_id = ${actorUserId}
         )
         and (a.session_id is not null or t.requested_by = ${actorUserId})
         and (${version ?? null}::integer is null or av.version_no = ${version ?? null})
       order by av.version_no desc limit 1
    `
    if (!row) throw authorizationDenied('Artifact 不存在或不可访问')
    // 成果读取与团队运行同一收权口径：作者身份不足以越过当前团队读权限（AC-09）。
    if (!(await canReadWorkspaceObject(this.authorization, row.workspaceId, actorUserId))) {
      throw authorizationDenied('Artifact 不存在或不可访问')
    }
    return row.fileId
  }

  /**
   * 2b-5：Office/PDF 成果某个版本的解析文本，供“查看正文”与成果预览。读取权限与下载相同
   * （artifactFileId）；文本按解析记录的摘要校验后返回。其他类型没有解析文本预览。
   */
  async readArtifactText(artifactId: string, version: number, actorUserId: string): Promise<ArtifactTextPreview> {
    const fileId = await this.artifactFileId(artifactId, version, actorUserId)
    const [row] = await this.database<{
      artifactType: Artifact['type']
      status: 'succeeded' | 'failed' | null
      detectedType: BinaryTextType | null
      textStorageKey: string | null
      textSha256: string | null
      errorMessage: string | null
      pageCount: number | null
      sheetCount: number | null
      rowCount: number | null
    }[]>`
      select a.artifact_type as "artifactType", fe.status, fe.detected_type as "detectedType",
             fe.text_storage_key as "textStorageKey", fe.text_sha256 as "textSha256", fe.error_message as "errorMessage",
             fe.page_count as "pageCount", fe.sheet_count as "sheetCount", fe.row_count as "rowCount"
        from artifact_versions av
        join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
        join file_objects f on f.tenant_id = av.tenant_id and f.id = av.file_object_id
        left join lateral (
          select * from file_extractions x
           where x.tenant_id = f.tenant_id and x.file_id = f.id and x.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
           order by x.created_at desc, x.id desc limit 1
        ) fe on true
       where av.tenant_id = ${tenantId} and av.artifact_id = ${artifactId} and av.file_object_id = ${fileId}
         and f.scan_status = 'clean' and f.removed_at is null
    `
    if (!row) throw authorizationDenied('Artifact 不存在或不可访问')
    if (!BINARY_TEXT_TYPES.some(type => type === row.artifactType)) throw invalidRequest('该成果类型没有解析文本预览，请直接下载或查看原文')
    const type = row.artifactType as BinaryTextType
    if (!row.status) return { status: 'pending', type }
    if (row.status === 'failed' || !row.textStorageKey) return { status: 'failed', type, message: row.errorMessage ?? '文件解析失败' }
    const text = (await this.storage.get(row.textStorageKey)).toString('utf8')
    if (createHash('sha256').update(text).digest('hex') !== row.textSha256) throw stateConflict('成果解析文本与记录不一致，请联系管理员')
    return {
      status: 'available', type, text,
      pageCount: row.pageCount, sheetCount: row.sheetCount, rowCount: row.rowCount,
    }
  }

  /**
   * 团队空间设置写入：先取空间行锁（与归档/成员变更同一把锁、同一锁序），
   * 再在锁内复核「空间活跃」与「调用者仍是成员」（设计方案 14.6 起成员都可改设置）。归档在等待锁期间提交时，
   * 这里必须拒绝，避免设置改写穿透只读态。
   */
  private async runWorkspaceWriteMutation(
    workspaceId: string,
    actorUserId: string,
    action: (transaction: DatabaseTransaction) => Promise<void>,
  ) {
    await this.database.begin(async (transaction) => {
      const [workspace] = await transaction<{ status: string }[]>`
        select status from workspaces
         where tenant_id = ${tenantId} and id = ${workspaceId}
         for update
      `
      if (!workspace) throw authorizationDenied('工作空间不存在或不可访问')
      if (workspace.status !== 'active') {
        throw authorizationDenied('工作空间已归档，仅支持有权限的只读查看与下载')
      }
      const [member] = await transaction<{ role: string }[]>`
        select member_role as role from workspace_members
         where tenant_id = ${tenantId} and workspace_id = ${workspaceId}
           and user_id = ${actorUserId}
      `
      if (!member) throw workspaceAccessDenied()
      await action(transaction)
    })
  }

  private async userDisplayName(userId: string) {
    const [user] = await this.database<{ displayName: string }[]>`
      select display_name as "displayName" from users
       where tenant_id = ${tenantId} and id = ${userId}
    `
    return user?.displayName ?? userId
  }

}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function detectedType(extension: string): 'pdf' | 'docx' | 'xlsx' | 'csv' | 'text' {
  if (extension === '.pdf') return 'pdf'
  if (extension === '.docx') return 'docx'
  if (extension === '.xlsx') return 'xlsx'
  if (extension === '.csv') return 'csv'
  return 'text'
}

/**
 * Artifacts are already text (Markdown, text, CSV, HTML). The extraction keeps the original
 * content, not a summary, so a later turn can revise the file itself. Text that is not valid
 * UTF-8, empty or over the extraction limit is left without an extraction: the artifact is
 * still published, it just cannot be attached to a later message.
 */
function artifactInputText(type: Artifact['type'], bytes: Buffer, fileId: string): ArtifactInputText | null {
  // 二进制成果（Office、PDF）的解析文本由容器解析器生成（attachBinaryArtifactTexts）；不能把原始字节当文本挂载。
  if (!isTextArtifactType(type)) return null
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  content = content.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  if (!content.trim() || content.length > 512_000) return null
  return {
    extractorVersion: SERVICE_EXTRACTOR_VERSION,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
    storageKey: `extractions/${fileId}/${SERVICE_EXTRACTOR_VERSION}.txt`,
    detectedType: type === 'csv' ? 'csv' : 'text',
    rowCount: content.split('\n').length,
  }
}

/** 类型化 422：文件读不出来是请求内容的问题，在失败记录落库之后抛出。 */
function assertUploadParsed(extraction: UploadExtraction) {
  if (!extraction.ok) throw requestInvalid(extraction.message, extraction.suggestion)
}

function binaryArtifactText(fileId: string, extraction: Extract<ArtifactTextExtraction, { ok: true }>): ArtifactInputText {
  return {
    extractorVersion: CONTAINER_EXTRACTOR_VERSION,
    content: extraction.text,
    sha256: createHash('sha256').update(extraction.text).digest('hex'),
    storageKey: `extractions/${fileId}/${CONTAINER_EXTRACTOR_VERSION}.txt`,
    detectedType: extraction.detectedType,
    rowCount: extraction.rowCount,
    pageCount: extraction.pageCount,
    sheetCount: extraction.sheetCount,
  }
}


function formatDateTime(value: Date) {
  return formatMonthDayTimeZh(value)
}

/** Cursor for the (created_at, id) keyset of shared workspace files. */
function encodeFileCursor(createdAt: string, id: string) {
  return Buffer.from(JSON.stringify({ at: createdAt, id })).toString('base64url')
}

function decodeFileCursor(cursor: string): { createdAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown }
    if (typeof parsed.at !== 'string' || typeof parsed.id !== 'string') throw new Error('shape')
    return { createdAt: parsed.at, id: parsed.id }
  } catch {
    throw invalidRequest('无效的分页游标')
  }
}

/** PostgreSQL unique_violation; used to translate a lost version-allocation race into a 409. */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23505'
}
