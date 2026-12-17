import type { PersonalFile } from '@/types/domain'

/** “我的文件”的来源名称：列表页与对话中的“从我的文件选择”共用。 */
export const personalFileSourceNames: Record<PersonalFile['source'], string> = {
  material: '个人材料',
  attachment: '对话附件',
  artifact: '生成成果',
}
