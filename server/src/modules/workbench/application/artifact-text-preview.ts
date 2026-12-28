import type { DatabaseClient } from '../../../infrastructure/postgres/database.ts'
import { BINARY_TEXT_TYPES } from './container-artifact-text-extractor.ts'

/** Parsed in the service process: text and CSV. Until exec-office-v2 also uploaded Office and PDF files. */
export const SERVICE_EXTRACTOR_VERSION = 'm4-basic-v1'
/**
 * Extractions whose text can be mounted as a Run input or previewed. Earlier versions stay listed:
 * files parsed by them keep that record.
 */
export const TEXT_EXTRACTOR_VERSIONS = [SERVICE_EXTRACTOR_VERSION, 'exec-office-v1', 'exec-office-v2']

/** Preview state of an Office/PDF artifact's extracted text (2b-5); null for every other type. */
export type ArtifactTextPreviewState = 'available' | 'failed' | 'pending'

/**
 * Select-list fragment for artifact rows aliased `a` (artifacts) and `f` (file_objects):
 * `textPreview` is the latest extraction's outcome for Office/PDF artifacts (`pending` while
 * none exists), and `textPreviewError` the failure message when it failed.
 */
export function artifactTextPreviewColumns(database: DatabaseClient) {
  return database`
    case when a.artifact_type = any(${BINARY_TEXT_TYPES as string[]}) then coalesce((
      select case when fe.status = 'succeeded' then 'available' else 'failed' end
        from file_extractions fe
       where fe.tenant_id = f.tenant_id and fe.file_id = f.id and fe.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
       order by fe.created_at desc, fe.id desc limit 1
    ), 'pending') end as "textPreview",
    case when a.artifact_type = any(${BINARY_TEXT_TYPES as string[]}) then (
      select case when fe.status = 'failed' then fe.error_message end
        from file_extractions fe
       where fe.tenant_id = f.tenant_id and fe.file_id = f.id and fe.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
       order by fe.created_at desc, fe.id desc limit 1
    ) end as "textPreviewError"
  `
}

/**
 * 单次 `LEFT JOIN LATERAL` 读取 Office/PDF 成果的最新文本抽取记录，
 * 避免 `artifactTextPreviewColumns` 对同一行执行两次相同的 `file_extractions` 相关子查询。
 */
export function artifactTextPreviewJoinSql(
  database: DatabaseClient,
  artifactAlias = 'a',
  fileAlias = 'f',
  joinAlias = 'fe_preview',
) {
  const a = database(artifactAlias)
  const f = database(fileAlias)
  const j = database(joinAlias)
  return database`
    left join lateral (
      select fe.status, fe.error_message
        from file_extractions fe
       where ${a}.artifact_type = any(${BINARY_TEXT_TYPES as string[]})
         and fe.tenant_id = ${f}.tenant_id and fe.file_id = ${f}.id
         and fe.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
       order by fe.created_at desc, fe.id desc
       limit 1
    ) ${j} on true
  `
}

export function artifactTextPreviewSelectSql(
  database: DatabaseClient,
  artifactAlias = 'a',
  joinAlias = 'fe_preview',
) {
  const a = database(artifactAlias)
  const j = database(joinAlias)
  return database`
    case when ${a}.artifact_type = any(${BINARY_TEXT_TYPES as string[]}) then
      case
        when ${j}.status = 'succeeded' then 'available'
        when ${j}.status is not null then 'failed'
        else 'pending'
      end
    end as "textPreview",
    case when ${a}.artifact_type = any(${BINARY_TEXT_TYPES as string[]}) and ${j}.status = 'failed'
      then ${j}.error_message
    end as "textPreviewError"
  `
}

/** Copies the preview columns onto an API artifact, leaving them out for types without a text preview. */
export function withTextPreview<T extends object>(
  artifact: T,
  row: { textPreview?: ArtifactTextPreviewState | null; textPreviewError?: string | null },
): T & { textPreview?: ArtifactTextPreviewState; textPreviewError?: string } {
  if (!row.textPreview) return artifact
  return {
    ...artifact,
    textPreview: row.textPreview,
    ...(row.textPreview === 'failed' && row.textPreviewError ? { textPreviewError: row.textPreviewError } : {}),
  }
}
