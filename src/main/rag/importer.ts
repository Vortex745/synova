import { readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AppDb } from '../db/client.ts'
import type { RagImportEvent } from '../../shared/protocol.ts'
import { createLogger } from '../logger.ts'
import {
  EMBED_BATCH_SIZE,
  JUDGE_EXCERPT_CHARS,
  MODEL_DECISION,
  MODEL_EMBED,
  MODEL_OCR,
  OCR_MIN_TEXT_CHARS,
  OCR_PROMPT,
  RAW_CHUNK_VERSION,
  WINDOW_CHARS,
  WINDOW_OVERLAP,
} from './config.ts'
import { splitWindows } from './chunking.ts'
import { normalize, toBuffer } from './vector.ts'
import type { NoulQuestion, SiliconFlowClient, SystemOneAnswer } from './siliconflow.ts'
import {
  insertDocBundle,
  insertImport,
  listDocs,
  listPassages,
  replaceDocPassages,
  updateImport,
  type RagDocScope,
  type RagDocStatus,
} from './store.ts'
import type { ParseResult } from './pymupdf.ts'

// 导入流水线：parsing → extracting → chunking → indexing → judging → done|failed（单阶段机，无双布尔）
// build 步只保留原文、切窗、算向量；不再做分组摘要或 LLM 文档摘要。
// 判定降级：judging 接口失败不拖垮导入（status=unverified）；其余阶段失败 → import failed，不落 doc

const JUDGE_QUESTIONS: Record<string, NoulQuestion> = {
  title_accuracy: { type: 'noul', instructions: '文档标题与内容是否相符，能否准确概括这份文档的主题？' },
  chunk_integrity: { type: 'noul', instructions: '这些段落切分是否都是语义完整的片段，而不是被截断的半句或无关碎片？' },
  structure_clarity: {
    type: 'noul',
    instructions: '这份文档是否具有可用于检索导航的清晰结构（标题、章节或明确主题）？',
  },
}

// DeepSeek-OCR 的 grounding 输出夹带 <|ref|>标签<|/ref|><|det|>坐标<|/det|> 布局元数据行，不属于文档内容
const OCR_LAYOUT_MARKER = /<\|ref\|>[\s\S]*?<\|\/ref\|><\|det\|>[\s\S]*?<\|\/det\|>\n?/g

export function sanitizeOcrText(text: string): string {
  return text.replace(OCR_LAYOUT_MARKER, '').trim()
}

function readNoul(answer: SystemOneAnswer | undefined): number {
  if (typeof answer !== 'object' || answer === null || !('noul' in answer)) return 0
  const value = (answer as { noul: unknown }).noul
  return typeof value === 'number' ? value : 0
}

async function embedWindows(
  client: SiliconFlowClient,
  windows: Array<{ content: string }>,
  embedModel: string = MODEL_EMBED
): Promise<Buffer[]> {
  const vectors: Buffer[] = []
  for (let start = 0; start < windows.length; start += EMBED_BATCH_SIZE) {
    const batch = windows.slice(start, start + EMBED_BATCH_SIZE).map((window) => window.content)
    const embedded = await client.embed({ model: embedModel, input: batch })
    vectors.push(...embedded.map((vector) => toBuffer(normalize(vector))))
  }
  return vectors
}

const ragLog = createLogger('rag')

export interface ImportQueueResolvedModels {
  ocr: { client: SiliconFlowClient; model: string }
  embedding: { client: SiliconFlowClient; model: string }
  decision?: { client: SiliconFlowClient; model: string }
}

export interface EnqueueImportOptions {
  sessionId?: string
  scope?: RagDocScope
}

const CANCELLED_JOBS_CAP = 64

export function createImportQueue(deps: {
  db: AppDb
  client: SiliconFlowClient
  parsePdf: (pdfPath: string, outDir: string) => Promise<ParseResult>
  onEvent: (event: RagImportEvent) => void
  workRoot: string
  resolveModels?: () => ImportQueueResolvedModels
}): { enqueue(filePath: string, options?: string | EnqueueImportOptions): string; cancel(jobId: string): void } {
  const { db, client, parsePdf, onEvent, workRoot, resolveModels } = deps
  let chain: Promise<void> = Promise.resolve()
  const cancelledJobIds = new Set<string>()

  const rememberCancelled = (jobId: string): void => {
    if (!jobId) return
    cancelledJobIds.add(jobId)
    if (cancelledJobIds.size > CANCELLED_JOBS_CAP) {
      const oldest = cancelledJobIds.values().next().value
      if (oldest !== undefined) cancelledJobIds.delete(oldest)
    }
  }

  const emit = (
    jobId: string,
    fileName: string,
    sessionId: string | undefined,
    payload: Omit<RagImportEvent, 'jobId' | 'fileName' | 'sessionId'>
  ): void => {
    onEvent({
      jobId,
      fileName,
      ...(sessionId ? { sessionId } : {}),
      ...payload,
    })
  }

  const beginStage = (
    jobId: string,
    fileName: string,
    sessionId: string | undefined,
    scope: RagDocScope,
    stage: string
  ): void => {
    if (scope === 'knowledge') {
      updateImport(db, jobId, { status: 'running', stage })
    }
    ragLog.debug('import stage', { jobId, sessionId, scope, fileName, stage })
    emit(jobId, fileName, sessionId, { stage })
  }

  const runJob = async (
    jobId: string,
    filePath: string,
    sessionId: string | undefined,
    scope: RagDocScope
  ): Promise<void> => {
    const fileName = basename(filePath.replace(/\\/g, '/'))
    const startedAt = Date.now()
    const jobWorkDir = join(workRoot, jobId)
    const isTemporary = scope === 'temporary'
    if (isTemporary && cancelledJobIds.has(jobId)) {
      ragLog.info('temporary import cancelled before start', { jobId, sessionId, fileName })
      return
    }
    const resolvedModels = resolveModels?.()
    const ocrClient = resolvedModels?.ocr.client ?? client
    const ocrModel = resolvedModels?.ocr.model ?? MODEL_OCR
    const embedClient = resolvedModels?.embedding.client ?? client
    const embedModel = resolvedModels?.embedding.model ?? MODEL_EMBED
    const decisionClient = resolvedModels?.decision?.client ?? client
    const decisionModel = resolvedModels?.decision?.model ?? MODEL_DECISION
    try {
      beginStage(jobId, fileName, sessionId, scope, 'parsing')
      const parse = await parsePdf(filePath, jobWorkDir)
      if (isTemporary && cancelledJobIds.has(jobId)) return

      beginStage(jobId, fileName, sessionId, scope, 'extracting')
      const pageTexts: string[] = []
      for (let i = 0; i < parse.pages.length; i++) {
        if (isTemporary && cancelledJobIds.has(jobId)) return
        const page = parse.pages[i]
        let text = page.text
        if (text.length < OCR_MIN_TEXT_CHARS) {
          if (!page.imagePath) throw new Error(`第 ${i + 1} 页缺少 OCR 渲染图片`)
          const base64 = readFileSync(page.imagePath).toString('base64')
          text = sanitizeOcrText(
            await ocrClient.chatComplete({
              model: ocrModel,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } },
                    { type: 'text', text: OCR_PROMPT },
                  ],
                },
              ],
            })
          )
        }
        pageTexts.push(text)
        emit(jobId, fileName, sessionId, { stage: 'extracting', pageDone: i + 1, pageCount: parse.pageCount })
      }
      if (isTemporary && cancelledJobIds.has(jobId)) return

      beginStage(jobId, fileName, sessionId, scope, 'chunking')
      const windows = splitWindows(pageTexts, WINDOW_CHARS, WINDOW_OVERLAP)
      if (windows.length === 0) throw new Error('文档没有可索引的文本')

      beginStage(jobId, fileName, sessionId, scope, 'indexing')
      const vectors = await embedWindows(embedClient, windows, embedModel)
      if (vectors.length !== windows.length) throw new Error('向量数量与窗口数量不一致')
      if (isTemporary && cancelledJobIds.has(jobId)) return

      const combined = pageTexts.join('\n\n')
      const title = fileName.replace(/\.pdf$/i, '')
      // 摘要只给后台看，检索不再依赖它；用正文前 120 字，省一次 LLM 调用
      const summary = combined.trim().slice(0, 120) || title

      let status: RagDocStatus = 'ok'
      let formatIssues: string | null = null
      if (!isTemporary) {
        beginStage(jobId, fileName, sessionId, scope, 'judging')
        try {
          const answers = await decisionClient.systemOne({
            model: decisionModel,
            state: { title, summary, excerpt: combined.slice(0, JUDGE_EXCERPT_CHARS) },
            questions: JUDGE_QUESTIONS,
          })
          const issues = Object.keys(JUDGE_QUESTIONS).filter((q) => readNoul(answers[q]) < 0.5)
          status = issues.length > 0 ? 'needs-review' : 'ok'
          formatIssues = issues.length > 0 ? JSON.stringify(issues) : null
        } catch {
          status = 'unverified'
          formatIssues = null
        }
      }

      if (isTemporary && cancelledJobIds.has(jobId)) return

      const docId = randomUUID()
      insertDocBundle(
        db,
        {
          id: docId,
          title,
          summary,
          sourcePath: filePath,
          pageCount: parse.pageCount,
          status,
          formatIssues,
          chunkCount: windows.length,
          chunkVersion: RAW_CHUNK_VERSION,
          scope,
          sessionId: sessionId ?? null,
          createdAt: new Date().toISOString(),
        },
        windows,
        vectors,
        embedModel
      )
      if (!isTemporary) {
        updateImport(db, jobId, { status: 'done', stage: 'done', docId, finishedAt: new Date().toISOString() })
      }
      ragLog.info('import done', {
        jobId,
        sessionId,
        scope,
        docId,
        fileName,
        pageCount: parse.pageCount,
        chunkCount: windows.length,
        status,
        elapsedMs: Date.now() - startedAt,
      })
      emit(jobId, fileName, sessionId, { stage: 'done', docId, pageCount: parse.pageCount, status })
    } catch (err) {
      if (isTemporary && cancelledJobIds.has(jobId)) return
      const message = err instanceof Error ? err.message : String(err)
      if (!isTemporary) {
        updateImport(db, jobId, { status: 'failed', stage: 'failed', message, finishedAt: new Date().toISOString() })
      }
      ragLog.error('import failed', {
        jobId,
        sessionId,
        scope,
        fileName,
        error: message,
        elapsedMs: Date.now() - startedAt,
      })
      emit(jobId, fileName, sessionId, { stage: 'failed', message })
    } finally {
      try {
        rmSync(jobWorkDir, { recursive: true, force: true })
      } catch {
        // 清理渲染临时目录失败不影响主流程
      }
    }
  }

  return {
    // 单飞队列：任务链在上一任务完全落账后才开始，绝不交叠；任何异常都在任务内消化，链不死
    enqueue(filePath: string, options?: string | EnqueueImportOptions): string {
      const normalized: EnqueueImportOptions = typeof options === 'string' ? { sessionId: options } : (options ?? {})
      const sessionId = normalized.sessionId
      const scope: RagDocScope = normalized.scope ?? 'knowledge'
      const jobId = randomUUID()
      const fileName = basename(filePath.replace(/\\/g, '/'))
      if (scope === 'knowledge') {
        insertImport(db, jobId, filePath, sessionId)
      }
      ragLog.info('import enqueued', { jobId, sessionId, scope, fileName })
      chain = chain.then(() => runJob(jobId, filePath, sessionId, scope)).catch(() => {})
      return jobId
    },
    cancel(jobId: string): void {
      rememberCancelled(jobId)
    },
  }
}

// 老库升级：原文段落已经落账，直接按新窗口重新切，不需要重新解析 PDF 或重新 OCR。
// 只在启动时跑一次；chunkVersion 命中后跳过。向量留给检索时懒回填。
export function rechunkLegacyDocs(db: AppDb): void {
  for (const doc of listDocs(db)) {
    if (doc.chunkVersion === RAW_CHUNK_VERSION) continue
    const old = listPassages(db, doc.id)
    const stream = old
      .map((passage) => (passage.heading ? `## ${passage.heading}\n${passage.content}` : passage.content))
      .join('\n\n')
    replaceDocPassages(db, doc.id, splitWindows([stream], WINDOW_CHARS, WINDOW_OVERLAP), RAW_CHUNK_VERSION)
  }
}
