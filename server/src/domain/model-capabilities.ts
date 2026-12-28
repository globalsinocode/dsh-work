/** 管理端“模型治理”中表示“图片理解”的能力值；没有标注按不支持处理。 */
const IMAGE_INPUT_CAPABILITY = 'vision'

export function supportsImageInput(modelCapabilities: readonly string[]): boolean {
  return modelCapabilities.includes(IMAGE_INPUT_CAPABILITY)
}
