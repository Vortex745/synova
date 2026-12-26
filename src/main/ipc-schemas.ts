import { z } from 'zod'
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_TEXT_FILE_MAX_BYTES,
  CHAT_TEXT_FILE_MAX_PER_MESSAGE,
  IM_CHANNELS,
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
  MODEL_PROTOCOLS,
  MODEL_SLOT_IDS,
  normalizeSystemPrompt,
  SANDBOX_MODES,
  SEND_SHORTCUTS,
  SYSTEM_PROMPT_MAX_LENGTH,
  THINKING_TIERS,
} from '../shared/protocol.ts'

// IPC 边界：渲染层是不可信输入，在这里解析一次，进入业务层就是确定类型。
// 每个 channel 一个 schema，错误统一成「invalid <channel> request」，保持既有报错口径。

export const chatPdfAttachmentSchema = z.object({
  docId: z.string().trim().min(1),
  fileName: z.string().trim().min(1),
  pageCount: z.number().int().min(0),
  status: z.enum(['ok', 'needs-review', 'unverified']).optional(),
})

export const chatTextFileAttachmentSchema = z.object({
  id: z.string().trim().min(1),
  fileName: z.string().trim().min(1).max(255),
  byteSize: z.number().int().min(1).max(CHAT_TEXT_FILE_MAX_BYTES),
  lineCount: z.number().int().min(1),
  content: z.string().min(1).max(CHAT_TEXT_FILE_MAX_BYTES),
})

export const chatSendRequestSchema = z
  .object({
    text: z.string(),
    skillIds: z.array(z.string().trim().min(1)).max(10).optional(),
    attachments: z.array(chatPdfAttachmentSchema).max(10).optional(),
    imageIds: z.array(z.string().trim().min(1)).max(10).optional(),
    textFiles: z.array(chatTextFileAttachmentSchema).max(CHAT_TEXT_FILE_MAX_PER_MESSAGE).optional(),
  })
  .refine(
    (v) =>
      v.text.length > 0 ||
      (v.attachments?.length ?? 0) > 0 ||
      (v.imageIds?.length ?? 0) > 0 ||
      (v.textFiles?.length ?? 0) > 0,
    'message must contain text or attachments'
  )

export const chatStageImageRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('path'),
    filePath: z.string().trim().min(1),
    sessionId: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal('bytes'),
    bytes: z
      .instanceof(Uint8Array)
      .refine(
        (buf) => buf.byteLength >= 1 && buf.byteLength <= CHAT_IMAGE_MAX_BYTES,
        `image bytes must be between 1 and ${CHAT_IMAGE_MAX_BYTES} bytes`
      ),
    mimeType: z.string().trim().min(1).optional(),
    fileName: z.string().trim().min(1).max(255).optional(),
    sessionId: z.string().trim().min(1).optional(),
  }),
])

export const chatUnstageImageRequestSchema = z.object({
  id: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional(),
})

export const chatReadTextFileRequestSchema = z.object({
  filePath: z.string().trim().min(1),
})

export const chatPickAttachmentRequestSchema = z
  .object({
    sessionId: z.string().trim().min(1).optional(),
  })
  .optional()

export const chatSetThinkingTierRequestSchema = z.object({
  tier: z.enum(THINKING_TIERS),
})

export const chatSetUiEnabledRequestSchema = z.object({
  enabled: z.boolean(),
})

export const chatSetSendShortcutRequestSchema = z.object({
  shortcut: z.enum(SEND_SHORTCUTS),
})

export const chatSetSandboxModeRequestSchema = z.object({
  mode: z.enum(SANDBOX_MODES),
})

export const chatResolveApprovalRequestSchema = z.object({
  id: z.string().trim().min(1),
  decision: z.enum(['allow', 'deny']),
})

export const chatSetSystemPromptRequestSchema = z.object({
  prompt: z
    .string()
    .max(SYSTEM_PROMPT_MAX_LENGTH * 2)
    .transform(normalizeSystemPrompt)
    .pipe(z.string().max(SYSTEM_PROMPT_MAX_LENGTH)),
})

export const chatSwitchSessionRequestSchema = z.object({
  id: z.string().min(1),
})

export const chatDeleteSessionRequestSchema = z.object({
  id: z.string().trim().min(1),
})

export const chatUndoDeleteSessionRequestSchema = z.object({
  id: z.string().trim().min(1),
})

export const chatSubagentDetailRequestSchema = z.object({
  taskId: z.string().trim().min(1),
  callId: z.string().trim().min(1),
})

export const chatResumeTaskRequestSchema = z.object({
  taskId: z.string().trim().min(1),
})

export const ragImportPickRequestSchema = z
  .object({
    sessionId: z.string().trim().min(1).optional(),
  })
  .optional()

export const ragImportFileRequestSchema = z.object({
  filePath: z.string().trim().min(1),
  sessionId: z.string().trim().min(1).optional(),
})

export const ragDiscardTempRequestSchema = z.object({
  jobId: z.string().trim().min(1).optional(),
  docId: z.string().trim().min(1).optional(),
})

export const ragRemoveDocRequestSchema = z.object({
  docId: z.string().min(1),
})

export const ragSearchTestRequestSchema = z.object({
  query: z.string().trim().min(1),
  topK: z.number().int().min(1).max(50).optional(),
  skipRerank: z.boolean().optional(),
  generateAnswer: z.boolean().optional(),
})

export const windowSetOverlayRequestSchema = z.object({
  theme: z.enum(['light', 'dark']),
})

export const windowControlRequestSchema = z.object({
  action: z.enum(['minimize', 'toggle-maximize', 'close', 'state']),
})

export const memoryPinnedPosSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().positive().optional(),
  h: z.number().finite().positive().optional(),
})

export const memorySetPinnedRequestSchema = z.object({
  pinned: z.boolean(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  w: z.number().finite().positive().optional(),
  h: z.number().finite().positive().optional(),
})

export const memoryReadTopicRequestSchema = z.object({
  name: z.string().trim().min(1),
})

export const mcpServerNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]+$/, '服务名仅支持字母、数字、下划线和连字符')

const mcpServerBaseShape = {
  name: mcpServerNameSchema,
  description: z.string().optional(),
  timeout: z.number().positive().finite().optional(),
  enabled: z.boolean().optional(),
}

const mcpStdioServerInputSchema = z.object({
  ...mcpServerBaseShape,
  type: z.literal('stdio'),
  command: z.string().trim().min(1, '请填写启动命令'),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
})

const mcpHttpServerInputSchema = z.object({
  ...mcpServerBaseShape,
  type: z.literal('http'),
  url: z.string().trim().min(1, '请填写服务地址'),
  headers: z.record(z.string(), z.string()).optional(),
})

export const mcpServerInputSchema = z.discriminatedUnion('type', [mcpStdioServerInputSchema, mcpHttpServerInputSchema])

export const mcpSaveRequestSchema = z.object({
  originalName: z.string().trim().min(1).optional(),
  server: mcpServerInputSchema,
})

export const mcpToggleRequestSchema = z.object({
  name: z.string().trim().min(1),
  enabled: z.boolean(),
})

export const mcpDeleteRequestSchema = z.object({
  name: z.string().trim().min(1),
})

export const mcpImportJsonRequestSchema = z.object({
  jsonText: z.string().trim().min(1, '请粘贴 JSON 配置'),
  overwrite: z.boolean().optional(),
})

export const skillsToggleRequestSchema = z.object({
  id: z.string().trim().min(1),
  enabled: z.boolean(),
})

export const skillsReadDetailRequestSchema = z.object({
  id: z.string().trim().min(1),
})

export const skillsPickImportRequestSchema = z.object({
  mode: z.enum(['folder', 'file']),
})

export const skillsImportRequestSchema = z.object({
  sourcePath: z.string().trim().min(1),
  overwrite: z.boolean().optional(),
})

export const skillsDeleteRequestSchema = z.object({
  id: z.string().trim().min(1),
})

export const modelBaseUrlSchema = z
  .string()
  .trim()
  .min(1, '请填写接口地址')
  .refine((val) => {
    try {
      const parsed = new URL(val)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
      return false
    }
  }, '接口地址需为合法的 http 或 https URL')
  .transform((val) => val.replace(/\/+$/, ''))

export const modelSlotInputSchema = z.object({
  slot: z.enum(MODEL_SLOT_IDS),
  protocol: z.enum(MODEL_PROTOCOLS),
  baseUrl: modelBaseUrlSchema,
  apiKey: z.string().trim(),
  model: z.string().trim().min(1, '请填写或选择模型名称'),
  supportsVision: z.boolean(),
  contextWindow: z.number().int().min(MODEL_CONTEXT_WINDOW_MIN).max(MODEL_CONTEXT_WINDOW_MAX),
  followPrimary: z.boolean().optional(),
})

export const modelDetectRequestSchema = z.object({
  protocol: z.enum(MODEL_PROTOCOLS),
  baseUrl: modelBaseUrlSchema,
  apiKey: z.string().trim(),
})

export const modelCheckRequestSchema = z.object({
  slot: z.enum(MODEL_SLOT_IDS),
})

export const imSaveConfigRequestSchema = z.object({
  enabled: z.boolean().optional(),
  minimizeToTray: z.boolean().optional(),
  requireGroupMention: z.boolean().optional(),
  approvalTimeoutSec: z.number().int().min(30).max(3600).optional(),
  rateLimitPerMinute: z.number().int().min(1).max(120).optional(),
  wechatEnabled: z.boolean().optional(),
  qqEnabled: z.boolean().optional(),
  qqAppId: z.string().trim().max(128).optional(),
  qqAppSecret: z.string().trim().max(256).optional(),
})

export const imPairingActionRequestSchema = z.object({
  code: z.string().trim().min(4).max(16),
})

export const imRemoveAllowlistRequestSchema = z.object({
  channel: z.enum(IM_CHANNELS),
  senderId: z.string().trim().min(1).max(256),
})

export const imLogoutRequestSchema = z.object({
  channel: z.enum(IM_CHANNELS),
})

export const imSubmitVerifyCodeRequestSchema = z.object({
  code: z.string().trim().min(1).max(32),
})

export function parseIpcRequest<T extends z.ZodType>(schema: T, channel: string, request: unknown): z.infer<T> {
  const parsed = schema.safeParse(request)
  if (!parsed.success) {
    const detail = parsed.error.issues[0]
    throw new Error(`invalid ${channel} request${detail ? `: ${detail.path.join('.')} ${detail.message}` : ''}`)
  }
  return parsed.data
}
