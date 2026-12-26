export const SILICONFLOW_BASE_URL = 'https://api.siliconflow.cn/v1'
export const MODEL_OCR = 'deepseek-ai/DeepSeek-OCR'
export const MODEL_LLM = 'deepseek-ai/DeepSeek-V4.1-Flash'
// 判定仍用 SemIf（只服务导入质量检查，不参与检索）
export const MODEL_DECISION = 'SemIf'
// RAW-RAG 检索链：Qwen3 嵌入 + Qwen3 重排，和论文 qwen3 配置一致
export const MODEL_EMBED = 'Qwen/Qwen3-Embedding-4B'
export const MODEL_RERANK = 'Qwen/Qwen3-Reranker-4B'
export const OCR_MIN_TEXT_CHARS = 50
export const OCR_PROMPT = '<|grounding|>Convert the document to markdown.'
// 600 字符约等于英文 218 token、中文 368 token，落在论文 128–1024 token 的消融区间内
export const WINDOW_CHARS = 600
export const WINDOW_OVERLAP = 75
export const EMBED_BATCH_SIZE = 128
export const DENSE_CANDIDATES = 128
export const TOP_R = 15
// 切块版本：老库启动时按这个版本从已存段落重新切窗，不需要重新解析 PDF
export const RAW_CHUNK_VERSION = 'raw-window-v1'
export const JUDGE_EXCERPT_CHARS = 3000
