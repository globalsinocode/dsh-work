/**
 * Marks extracted text that leaves something out, in its first line. The Runtime instructions refer to
 * this wording; `server/config/execution/extract_artifact_text.py` writes the same one.
 */
export const PARTIAL_TEXT_MARK = '仅含部分内容'

/** Marks text read from a scan by recognition, in its first line as well; written by the same script. */
export const RECOGNIZED_TEXT_MARK = '由扫描件识别'
