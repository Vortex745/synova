import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  createAgentSession,
  defineTool,
  type AgentSessionEvent,
  loadProjectContextFiles,
  loadSkills,
  type LoadSkillsResult,
  ModelRuntime,
  type SessionMessageEntry,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import type { Api, AssistantMessageEvent, ImageContent, Model, UserMessage } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { createActor, type ActorRefFrom } from 'xstate'
import {
  CHAT_IMAGE_DEFAULT_MAX_PER_MESSAGE,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_TEXT_FILE_MAX_BYTES,
  CHAT_TEXT_FILE_MAX_PER_MESSAGE,
  type ChatCheckpointEvent,
  type ChatCheckpointState,
  type ChatChunkEvent,
  type ChatCompactionEvent,
  type ChatContextStatus,
  type ChatHistoryMessage,
  type ChatInputCapabilities,
  type ChatInputModality,
  type ChatNoticeEvent,
  type ChatStreamEvent,
  type ChatThinkingEvent,
  type ApprovalSource,
  type ThinkingLevel,
} from '../../shared/protocol.ts'
import {
  buildStructuredSystemPrompt,
  createInMemoryRealModelRuntime,
  driveFakeAssistantStream,
  errorMessageOf,
  extractUserMetaBlocks,
  fakeChatModelConfig,
  formatResponsePersonalization,
  formatToolDisplay,
  hasModelConfig,
  imagesOf,
  isProactiveAssistantMessage,
  loadAppExtensions,
  MANUAL_COMPRESS_INSTRUCTION,
  MANUAL_COMPRESS_PREFIX,
  minimalResourceLoader,
  parseEnvelope,
  PROACTIVE_MESSAGE_PROVIDER,
  stripEnvContextBlocks,
  resolveRealModel,
  RESUME_CHECKPOINT_PREFIX,
  stripUserMetaBlocks,
  TASK_EVENT_ENVELOPE_MARKER,
  TASK_REPORT_PREFIX,
  textOf,
  toHistoryMessages,
  boundText,
  toolResultText,
  toolDisplayInfo,
  asRecord,
  TOOL_TEXT_LIMIT,
  USER_ENVELOPE_MARKER,
  type AgentMode,
  type PromptToolContribution,
  type RuntimeProviderSpec,
  type ScriptedTurn,
} from './pi-shared.ts'
import type { SecretVault } from '../secrets/vault.ts'
import {
  appendPauseCheckpoint,
  extractTurnUserPrompt,
  readActivePauseCheckpoint,
  rollbackToEntry,
  sanitizeResumableTail,
} from './checkpoint.ts'
import { isAcpExtensionPath, loadAcpExtension, type AcpGuard } from './acp-extension.ts'
import { loadAppMcpConfig } from './mcp-config.ts'
import type { McpRuntimeStatus } from '../mcp/service.ts'
import { formatMemorySnapshotSection, readMemoryOverview, readMemorySnapshot } from '../memory/consolidator.ts'
import { createLogger } from '../logger.ts'
import { createLocalSandboxBackend } from '../sandbox/backend.ts'
import { createSandboxGuardExtension } from '../sandbox/extension.ts'
import { listTopics, readTopic, writeTopic } from '../memory/store.ts'
import { searchTranscripts, type TranscriptSearchHit } from '../memory/transcript-search.ts'
import { getSharedStateInspector } from '../state/inspector.ts'
import { createRouterLoopMachine, type BufferedItem } from './router-machine.ts'

const routerLog = createLogger('router')

type AgentSession = Awaited<ReturnType<typeof createAgentSession>>['session']

export interface DispatchInput {
  title: string
  prompt: string
  source?: ApprovalSource
  dependsOn?: string[]
  exclusive?: boolean
}

export type OnDispatchTask = (input: DispatchInput) => { taskId: string } | Promise<{ taskId: string }>

// task_status 工具需要的任务行最小面（store.TaskRow 结构兼容即可，避免 chat → tasks 类型耦合）
export interface TaskStatusRow {
  id: string
  title: string
  status: string
  created: string
  finished: string | null
}

export type OnTaskStatus = (taskId?: string) => TaskStatusRow[] | Promise<TaskStatusRow[]>

export type OnSearchKnowledge = (query: string, docId?: string) => Promise<string>

export type OnInterruptTask = (taskId?: string) => Promise<{ ok: boolean; message: string }>

export type OnResumeTask = (taskId?: string, source?: ApprovalSource) => Promise<{ ok: boolean; message: string }>

export interface RouterOptions {
  mode: AgentMode
  cwd?: string
  /** 仅用于 SessionManager 会话发现与落盘目录分组，缺省跟随 cwd */
  sessionCwd?: string
  agentDir?: string
  /** 集中加密仓库目录：硬拒绝智能体读写访问 */
  vaultDir?: string
  /** 提供时从 Vault 读取 MCP 配置（不落盘 pi-agent/mcp.json） */
  mcpVault?: SecretVault
  /** 零落盘内存模型配置：优先于 agentDir/models.json */
  realModelConfig?: RuntimeProviderSpec
  /** 提供时启用持久会话（continueRecent：有则继续最近会话、无则新建，文件直接落在该目录）；缺省 inMemory */
  sessionDir?: string
  /** true 时强制新建会话（"新会话"功能）；缺省 false=continueRecent 续最近会话 */
  newSession?: boolean
  /** 启动恢复：按 id 精确续接会话（db 记录的当前会话）；文件未命中（被删等）回落 continueRecent */
  resumeSessionId?: string
  fakeStreamDelayMs?: number
  /** fake 模式：模型声明的输入模态，缺省支持 ['text', 'image']（SUPER_AGENT_FAKE_IMAGE_INPUT=0 时仅 ['text']） */
  fakeInputModalities?: ChatInputModality[]
  /** real 模式：settings 键 router.model 的值（"provider/model-id"），缺省取第一个可用模型 */
  realModelId?: string
  /** 全局思考档位（app.db settings）；缺省 off，避免 SDK 默认的 medium 悄悄打开思考 */
  thinkingLevel?: ThinkingLevel
  /** 受控 UI 块开关（app.db settings）；缺省 true，false 时系统提示不含 UI 说明 */
  uiBlocksEnabled?: boolean
  /** 个性化回复偏好（app.db settings）；通过 Pi 的 addendum 分节注入，不修改默认 system prompt */
  customSystemPrompt?: string
  onDispatchTask?: OnDispatchTask
  onInterruptTask?: OnInterruptTask
  onResumeTask?: OnResumeTask
  onTaskStatus?: OnTaskStatus
  onSearchKnowledge?: OnSearchKnowledge
  onChunk: (event: ChatChunkEvent) => void
  onNotice: (event: ChatNoticeEvent) => void
  /** 低频结构化流事件（工具生命周期 start/end）透传；缺省不订阅。与 onChunk 分通道：delta 绝不双发 */
  onStreamEvent?: (event: ChatStreamEvent) => void
  /** 思考内容流透传；与 onChunk 分通道独立合批，delta 绝不双发 */
  onThinking?: (event: ChatThinkingEvent) => void
  /** 上下文压缩事件透传（pi 的 compaction_start/end）；缺省不订阅 */
  onCompaction?: (event: ChatCompactionEvent) => void
  /** 会话上下文用量变化（每回合结束后推送；恢复会话尚无真实用量时由状态查询估算） */
  onContext?: (status: ChatContextStatus) => void
  /** 暂停存档点状态变化（暂停落盘时推送激活态，新发送/续写/回退时推送 null） */
  onCheckpoint?: (event: ChatCheckpointEvent) => void
  /** 回合结束且缓冲清空进入真正空闲时回调（用于重置 10 分钟空闲记忆整理计时器） */
  onTurnSettled?: () => void
  /** memory_write 落盘成功后回调（用于通知记忆 IPC 刷新设置页 UI，不触发会话内 Router 重建） */
  onMemoryChanged?: () => void
  /** regenerate 重发时刷新用户消息前导 <env_context>（零反向依赖 proactive/*） */
  refreshEnvContext?: (text: string) => string
  /** ACP（billion-context-pi）只在 real 模式且提供 guard 时加载；缺省不加载 */
  acp?: AcpGuard
  /** 可选技能加载器：提供时覆盖默认的 agentDir/skills 全量扫描 */
  resolveSkills?: () => LoadSkillsResult
}

export interface ThinkingStatus {
  thinkingLevel: ThinkingLevel
  availableLevels: ThinkingLevel[]
}

export interface RouterSendOptions {
  messageId?: string
  source?: ApprovalSource
}

export interface PendingInputInfo {
  id: string
  text: string
  images?: ImageContent[]
  source?: ApprovalSource
}

export interface Router {
  send: (text: string, images?: ImageContent[], options?: RouterSendOptions) => Promise<string>
  /** 尚未开始执行的缓冲输入（追问），用于切换前提示取消数量 */
  getPendingInputs: (filter?: { source?: ApprovalSource }) => PendingInputInfo[]
  /** 取消尚未执行的缓冲输入并保留正在生成的当前轮；返回被取消的原条目（含顺序） */
  cancelPendingInputs: (filter?: { source?: ApprovalSource }) => PendingInputInfo[]
  /** 当前模型声明的输入模态与富输入限制（供 UI 门控图片入口与前端提示） */
  getInputCapabilities: () => ChatInputCapabilities
  /** 用户叫停当前 run：无活跃 run 时 no-op；被叫停的消息以 stopReason='aborted' 终结（非 error），缓冲照常泵出 */
  stopRun: () => Promise<void>
  /** 重新生成：把最后一条 user 原文经 send 路径重发一次，返回新 assistant messageId；忙碌或无可重发时抛错 */
  regenerate: () => Promise<string>
  /** 向当前会话分支独立追加主动消息（assistant role + synova-proactive provider），不触发模型调用 */
  appendProactiveMessage: (input: { deliveryId: string; eventId?: string; text: string; createdAt?: string }) => {
    appended: boolean
    reason?: 'paused' | 'busy' | 'disposed' | 'duplicate'
  }
  /** 当前会话尾部是否停在有效的暂停存档点（忙碌时返回 null） */
  getCheckpoint: () => ChatCheckpointState | null
  /** 从当前暂停存档点续写（清洗残缺尾部后继续生成），返回新 assistant messageId */
  resumeCheckpoint: () => Promise<string>
  /** 回退到当前暂停存档点对应回合之前并落盘固化，返回被撤回的用户原话供前端填回草稿 */
  rollbackCheckpoint: () => { restoredDraft?: string }
  /** 恢复的历史消息（user/assistant + 摘要条目），渲染层就绪后经 chat:history 一次性推送 */
  getHistory: () => ChatHistoryMessage[]
  /** 当前会话 id（db 落账与切换校验用） */
  getSessionId: () => string
  /** 当前生效的系统提示词（pi 只读 getter）。AGENTS.md 记忆在 createRouter 时读定，改动要等 Router 重建才生效 */
  getSystemPrompt: () => string
  getActiveToolNames: () => string[]
  /** 当前 Router 的 MCP 工具名与运行期错误快照 */
  getMcpRuntimeStatus: () => McpRuntimeStatus
  /** 当前生效档位与模型支持的档位（clamp 后的真实结果，UI 据此生成选项） */
  getThinkingStatus: () => ThinkingStatus
  /** 即时切换档位；SDK 会 clamp 并写入会话记录，不重建 Router */
  setThinkingLevel: (level: ThinkingLevel) => void
  /** fake 模式下 streamSimple 被调用次数（合并批处理断言用）；real 模式恒 0 */
  getLLMCallCount: () => number
  /** 手动压缩：注入固定指令让模型调用 ACP compress；ACP 未启用时抛错 */
  requestCompression: () => Promise<string>
  /** 当前会话的模型侧上下文用量（tokens/window/acpEnabled） */
  getContextStatus: () => ChatContextStatus
  /** 空闲判定（记忆整理后的热重建门卫）：无运行中回合、无压缩、无攒批积压 */
  isIdle: () => boolean
  dispose: () => void
}

// 任务意图：匹配则派发 dispatch_task
const INTENT_PATTERN = /做个|写一个|创建/

// 叫停意图：匹配则调用 interrupt_task
const INTERRUPT_PATTERN = /停|叫停|取消/

// 续跑任务意图：匹配则调用 resume_task
const RESUME_TASK_PATTERN = /继续任务|续跑任务|恢复任务/

// 查询意图：匹配则调用 task_status
const STATUS_PATTERN = /忙|状态|在干什么/

// 知识检索意图：匹配则调用 search_knowledge（排在任务意图之后判定，"写一个知识库工具"仍走派发）
const KNOWLEDGE_PATTERN = /查资料|知识库|帮我查/

// 受控 UI 块演示意图（排在任务/知识意图之后判定，避免抢走「写一个」等意图）：
// 界面错误演示返回非法 ui 块（回退验收），界面演示返回合法 ui 块（含 Slider 便于交互验收）
const UI_ERROR_PATTERN = /界面错误演示|界面错误/
const UI_DEMO_PATTERN = /界面演示|智能界面/
const UI_ERROR_REPLY = [
  '下面是一个故意写错的界面块，用来验证回退显示。',
  '',
  '```ui',
  '<Stack>',
  '  <Unknown label="未知组件" />',
  '</Stack>',
  '```',
].join('\n')
const UI_DEMO_REPLY = [
  '下面是一个可交互的周跑步训练规划器：你可以拖动目标周跑量滑块、点击快捷增减按钮、切换每日分配/方案对比视图或勾选恢复打卡项，面板里的指标、图表与建议会实时联动更新。',
  '',
  '```ui',
  'const [target, setTarget] = useState(30)',
  'const [stretch, setStretch] = useState(true)',
  'const [recovery, setRecovery] = useState(false)',
  'const [tab, setTab] = useState("plan")',
  'const mon = Math.round(target * 0.2)',
  'const wed = Math.round(target * 0.3)',
  'const sat = target - mon - wed',
  'const doneCount = (stretch ? 1 : 0) + (recovery ? 1 : 0)',
  'const loadTone = target > 45 ? "warn" : "ok"',
  'const advice = target > 45 ? "周跑量偏高，建议增加低强度恢复跑并保证睡眠。" : "负荷适中，保持配速节奏并留出恢复日。"',
  '<Stack gap="md">',
  '  <Card title="本周跑步训练规划" subtitle="拖动滑块或勾选打卡实时计算配比">',
  '    <Stack direction="horizontal" gap="sm" align="center" justify="between">',
  '      <Badge tone={loadTone}>{target > 45 ? "高负荷" : "负荷适中"}</Badge>',
  '      <Tabs id="view-tab" value={tab} options={[{ label: "每日分配", value: "plan" }, { label: "方案对比", value: "compare" }]} onChange={setTab} />',
  '    </Stack>',
  '    <Grid columns={3} gap="sm">',
  '      <Stat label="目标周跑量" value={`${target} km`} hint="拖动下方滑块调整" tone={loadTone} />',
  '      <Stat label="周六长距离" value={`${sat} km`} hint="约占 50%" />',
  '      <Stat label="恢复打卡" value={`${doneCount} / 2`} tone={doneCount === 2 ? "ok" : "default"} />',
  '    </Grid>',
  '    <Slider id="weekly-target" label="目标周跑量" min={10} max={60} step={5} value={target} unit="km" onChange={setTarget} />',
  '    <Stack direction="horizontal" gap="sm">',
  '      <Button variant="primary" disabled={target >= 60} onClick={() => setTarget(Math.min(60, target + 5))}>+5 km</Button>',
  '      <Button variant="secondary" disabled={target <= 10} onClick={() => setTarget(Math.max(10, target - 5))}>-5 km</Button>',
  '      <Button variant="ghost" onClick={() => { setTarget(30); setStretch(true); setRecovery(false); setTab("plan") }}>重置</Button>',
  '    </Stack>',
  '  </Card>',
  '  {tab === "plan" ? (',
  '    <Stack gap="md">',
  '      <BarChart title="每日跑量分配" unit="km" data={[{ label: "周一", value: mon }, { label: "周三", value: wed }, { label: "周六", value: sat }]} />',
  '      <Card title="恢复与热身清单">',
  '        <Progress label="打卡完成度" value={doneCount} max={2} hint={`${Math.round((doneCount / 2) * 100)}%`} tone={doneCount === 2 ? "ok" : "default"} />',
  '        <Checkbox id="stretch" label="跑后拉伸 15 分钟" hint="降低肌肉紧绷风险" checked={stretch} onChange={setStretch} />',
  '        <Checkbox id="recovery" label="安排 1 天交叉恢复训练" hint="骑行或游泳 30 分钟" checked={recovery} onChange={setRecovery} />',
  '      </Card>',
  '    </Stack>',
  '  ) : (',
  '    <Table caption="不同周跑量方案对比" columns={["训练日", "当前方案(km)", "保守方案(km)"]} rows={[["周一轻松跑", mon, 5], ["周三节奏跑", wed, 8], ["周六长距离", sat, 12]]} />',
  '  )}',
  '  <Callout tone={loadTone} title="训练建议">{advice}</Callout>',
  '</Stack>',
  '```',
].join('\n')

// bash 意图：匹配则调用 bash（固定探针命令，$(( )) 算术只有真 bash 能算，回显即证明真实执行链路）
const BASH_PATTERN = /跑命令|执行命令/
const BASH_PROBE_COMMAND = 'echo PI-BASH-OK-$((41+1))'

// MCP 探针意图：匹配则调用 MCP 扩展注册的 mcp__probe__echo 工具（server 由测试种进 mcp.json，exposure 缺省 direct）
const MCP_PATTERN = /mcp探针/
const MCP_PROBE_PAYLOAD = 'MCP-PROBE-PAYLOAD'

// 技能探针意图：匹配则用 bash 读种子技能全文（验证渐进披露的读取环：提示词只放 name+description，正文靠 bash）
const SKILL_PATTERN = /技能探针/
export const SKILL_PROBE_DIR = 'probe-skill'

// 从用户文本派生 taskId（有则精确叫停，无则由主进程取最近运行任务）
const TASK_ID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i

// pi 把压缩摘要注回上下文时的 user 消息前缀（pi 的 COMPACTION_SUMMARY_PREFIX 未从包根导出，按文本识别）：
// 上下文出现该前缀即表示压缩前历史已被摘要取代
const COMPACTION_SUMMARY_MARKER = 'The conversation history before this point was compacted into the following summary:'

// 单条直投原文（保持既有行为）；多条才拼信封，一次 LLM 调用覆盖全部，图片按入队顺序合并
function mergeBufferItems(items: BufferedItem[]): { text: string; images?: ImageContent[] } {
  const images: ImageContent[] = []
  for (const item of items) {
    if (item.images && item.images.length > 0) images.push(...item.images)
  }
  const text =
    items.length === 1
      ? items[0]!.text
      : items
          .map((item) => {
            const marker = item.text.startsWith(TASK_REPORT_PREFIX) ? TASK_EVENT_ENVELOPE_MARKER : USER_ENVELOPE_MARKER
            return `${marker}\n${item.text}`
          })
          .join('\n')
  return images.length > 0 ? { text, images } : { text }
}

// 记忆探针意图：支撑无网络离线单测与 CDP 验收（排在通用意图之前，避免写入内容/检索词撞上其他关键词）
const MEMORY_WRITE_PATTERN = /记忆写入\s+([^\s:：]+)\s*[:：]\s*([\s\S]+)/
const MEMORY_READ_PATTERN = /记忆读取(?:\s+([^\s:：]+))?/
const TRANSCRIPT_SEARCH_PATTERN = /历史检索\s+([\s\S]+)/

function matchMemoryToolTurn(text: string): ScriptedTurn | undefined {
  const writeMatch = MEMORY_WRITE_PATTERN.exec(text)
  if (writeMatch) {
    return {
      kind: 'toolCall',
      name: 'memory_write',
      arguments: { name: writeMatch[1], content: writeMatch[2].trim() },
    }
  }
  const readMatch = MEMORY_READ_PATTERN.exec(text)
  if (readMatch) {
    return {
      kind: 'toolCall',
      name: 'memory_read',
      arguments: readMatch[1] ? { name: readMatch[1] } : {},
    }
  }
  const searchMatch = TRANSCRIPT_SEARCH_PATTERN.exec(text)
  if (searchMatch) {
    return {
      kind: 'toolCall',
      name: 'search_transcripts',
      arguments: { query: searchMatch[1].trim() },
    }
  }
  return undefined
}

// 确定性脚本（按转录末尾状态分流）：
// 1. 末条是 toolResult → 转述任务回执（含 taskId）
// 2. 末条用户消息是 [task-report] 注入 → 向用户转述任务结果
// 3. 末条是合并信封 → 含任务汇报则转述；含叫停/查询/任务意图则分别派发对应工具
// 4. 末条用户消息命中叫停/查询/bash/MCP/技能意图 → 分别派发对应工具
// 5. 末条用户消息命中任务意图 → emit dispatch_task toolCall（title/prompt 从用户文本派生）
// 6. 末条用户消息命中知识检索意图 → emit search_knowledge toolCall（query 用原文整句）
// 7. 其余 → "OK: <原文>"（多轮时引用首轮；信封原样回显，便于断言注入内容）
function scriptedTurn(messages: { role: string; content: unknown }[], skillProbeCommand?: string): ScriptedTurn {
  const last = messages.at(-1)
  if (last && last.role === 'toolResult') {
    return { kind: 'text', text: `已收到任务回执：${textOf(last)}` }
  }
  const userMessages = messages.filter((m) => m.role === 'user')
  const userTexts = userMessages.map(textOf)
  const lastUserMsg = userMessages.at(-1)
  const lastUser = userTexts.at(-1) ?? ''
  const imageCount = lastUserMsg ? imagesOf(lastUserMsg).length : 0
  const extractedLastUser = extractUserMetaBlocks(lastUser)
  const cleanLastUser = extractedLastUser.text
  const attachedDocId = extractedLastUser.attachments.at(-1)?.docId
  if (cleanLastUser.startsWith(TASK_REPORT_PREFIX)) {
    return { kind: 'text', text: cleanLastUser.slice(TASK_REPORT_PREFIX.length).trim() }
  }
  if (cleanLastUser.startsWith(RESUME_CHECKPOINT_PREFIX)) {
    return { kind: 'text', text: '续写完成：已从上次暂停处继续输出。' }
  }
  const envelope = parseEnvelope(lastUser)
  if (envelope) {
    if (envelope.taskTexts.length > 0) {
      const reports = envelope.taskTexts.map((t) =>
        t.startsWith(TASK_REPORT_PREFIX) ? t.slice(TASK_REPORT_PREFIX.length).trim() : t
      )
      return { kind: 'text', text: reports.join('；') }
    }
    const cleanEnvelopeUsers = envelope.userTexts.map(stripUserMetaBlocks)
    for (const userText of cleanEnvelopeUsers) {
      const memoryTurn = matchMemoryToolTurn(userText)
      if (memoryTurn) return memoryTurn
    }
    const resumeUser = cleanEnvelopeUsers.find((t) => RESUME_TASK_PATTERN.test(t))
    if (resumeUser) {
      const taskId = TASK_ID_PATTERN.exec(resumeUser)?.[0]
      return { kind: 'toolCall', name: 'resume_task', arguments: taskId ? { taskId } : {} }
    }
    const interruptUser = cleanEnvelopeUsers.find((t) => INTERRUPT_PATTERN.test(t))
    if (interruptUser) {
      const taskId = TASK_ID_PATTERN.exec(interruptUser)?.[0]
      return { kind: 'toolCall', name: 'interrupt_task', arguments: taskId ? { taskId } : {} }
    }
    const statusUser = cleanEnvelopeUsers.find((t) => STATUS_PATTERN.test(t))
    if (statusUser) {
      return { kind: 'toolCall', name: 'task_status', arguments: {} }
    }
    const bashUser = cleanEnvelopeUsers.find((t) => BASH_PATTERN.test(t))
    if (bashUser) {
      return { kind: 'toolCall', name: 'bash', arguments: { command: BASH_PROBE_COMMAND } }
    }
    const mcpUser = cleanEnvelopeUsers.find((t) => MCP_PATTERN.test(t))
    if (mcpUser) {
      return { kind: 'toolCall', name: 'mcp__probe__echo', arguments: { text: MCP_PROBE_PAYLOAD } }
    }
    const skillUser = cleanEnvelopeUsers.find((t) => SKILL_PATTERN.test(t))
    if (skillUser && skillProbeCommand) {
      return { kind: 'toolCall', name: 'bash', arguments: { command: skillProbeCommand } }
    }
    const intentUser = cleanEnvelopeUsers.find((t) => INTENT_PATTERN.test(t))
    if (intentUser) {
      return {
        kind: 'toolCall',
        name: 'dispatch_task',
        arguments: { title: intentUser.slice(0, 20), prompt: intentUser },
      }
    }
    const knowledgeUser = cleanEnvelopeUsers.find((t) => KNOWLEDGE_PATTERN.test(t))
    if (knowledgeUser) {
      return { kind: 'toolCall', name: 'search_knowledge', arguments: { query: knowledgeUser } }
    }
  } else {
    const memoryTurn = matchMemoryToolTurn(cleanLastUser)
    if (memoryTurn) return memoryTurn
    if (RESUME_TASK_PATTERN.test(cleanLastUser)) {
      const taskId = TASK_ID_PATTERN.exec(cleanLastUser)?.[0]
      return { kind: 'toolCall', name: 'resume_task', arguments: taskId ? { taskId } : {} }
    }
    if (INTERRUPT_PATTERN.test(cleanLastUser)) {
      const taskId = TASK_ID_PATTERN.exec(cleanLastUser)?.[0]
      return { kind: 'toolCall', name: 'interrupt_task', arguments: taskId ? { taskId } : {} }
    }
    if (STATUS_PATTERN.test(cleanLastUser)) {
      return { kind: 'toolCall', name: 'task_status', arguments: {} }
    }
    if (BASH_PATTERN.test(cleanLastUser)) {
      return { kind: 'toolCall', name: 'bash', arguments: { command: BASH_PROBE_COMMAND } }
    }
    if (MCP_PATTERN.test(cleanLastUser)) {
      return { kind: 'toolCall', name: 'mcp__probe__echo', arguments: { text: MCP_PROBE_PAYLOAD } }
    }
    if (SKILL_PATTERN.test(cleanLastUser) && skillProbeCommand) {
      return { kind: 'toolCall', name: 'bash', arguments: { command: skillProbeCommand } }
    }
  }
  if (INTENT_PATTERN.test(cleanLastUser)) {
    return {
      kind: 'toolCall',
      name: 'dispatch_task',
      arguments: { title: cleanLastUser.slice(0, 20), prompt: cleanLastUser },
    }
  }
  if (KNOWLEDGE_PATTERN.test(cleanLastUser) || (attachedDocId && /文章|文档|总结|讲了什么/.test(cleanLastUser))) {
    return {
      kind: 'toolCall',
      name: 'search_knowledge',
      arguments: attachedDocId ? { query: cleanLastUser, docId: attachedDocId } : { query: cleanLastUser },
    }
  }
  if (UI_ERROR_PATTERN.test(cleanLastUser)) {
    return { kind: 'text', text: UI_ERROR_REPLY }
  }
  if (UI_DEMO_PATTERN.test(cleanLastUser)) {
    return { kind: 'text', text: UI_DEMO_REPLY }
  }
  const echoLastUser = stripEnvContextBlocks(lastUser)
  if (imageCount > 0) {
    const text = cleanLastUser ? `OK: [收到 ${imageCount} 张图片] ${echoLastUser}` : `OK: [收到 ${imageCount} 张图片]`
    return { kind: 'text', text }
  }
  if (extractedLastUser.textFiles.length > 0 && cleanLastUser === '') {
    return {
      kind: 'text',
      text: `OK: [收到 ${extractedLastUser.textFiles.length} 个文件] ${extractedLastUser.textFiles.map((f) => f.fileName).join(', ')}`,
    }
  }
  const hadAssistantReply = messages.some((m) => m.role === 'assistant')
  // 压缩后上下文的首条 user 是压缩摘要回执（非真实发言，且回显含压缩前全文）：
  // "首轮"已被摘要取代，不再引用，否则回复会把压缩前内容原样带回
  const compacted = userTexts.some((t) => t.startsWith(COMPACTION_SUMMARY_MARKER))
  const echoFirstUser = stripEnvContextBlocks(userTexts[0] ?? '')
  const text =
    hadAssistantReply && userTexts.length > 1 && !compacted
      ? `OK: ${echoLastUser} | 首轮: ${echoFirstUser}`
      : `OK: ${echoLastUser}`
  return { kind: 'text', text }
}

async function createFakeModelRuntime(
  fakeStreamDelayMs: number,
  thinkingLevel: ThinkingLevel,
  onLLMCall: () => void,
  skillProbeCommand?: string,
  fakeInputModalities: ChatInputModality[] = ['text', 'image']
): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({ modelsPath: null })
  modelRuntime.registerProvider('fake', {
    name: 'Fake',
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'test',
    api: 'fake-api',
    // 事件序列（start→延迟→abort 终结→toolcall/text→done）由 pi-shared 的驱动统一保证
    streamSimple: (model, context, options) => {
      onLLMCall()
      // off 不产生思考块；其余档位按档位名生成可辨认的思考文本，便于离线断言档位确实传到流里
      const level = (options?.reasoning ?? thinkingLevel) as ThinkingLevel
      return driveFakeAssistantStream({
        model,
        getTurn: () => scriptedTurn(context.messages, skillProbeCommand),
        delayMs: fakeStreamDelayMs,
        signal: options?.signal,
        thinkingText: level === 'off' ? undefined : `思考档位 ${level}：先拆解问题，再给出回答。`,
        // 透传请求上下文：usage 按 chars/4 造数，让 pi 的自动压缩在 fake 模式下真实触发
        context,
      })
    },
    models: [fakeChatModelConfig('scripted-1', 'Scripted', true, fakeInputModalities)],
  })
  return modelRuntime
}

function isUnconfiguredError(message: string): boolean {
  return /api key/i.test(message)
}

export const ROUTER_IDENTITY_REPLY =
  '我是Synova，一个能帮你完成日常任务的AI助手。我可以帮你完成问答交流与图文文件分析、PDF 与本地知识库检索、代码编写与文件处理、命令执行与后台多步任务、长期记忆与历史对话查询，以及调用自定义技能和 MCP 工具等任务，有需要可以跟我说。'

const ROUTER_PREAMBLE =
  '你是 Synova，一个能帮用户完成日常任务的 AI 助手，常驻对话流，负责理解用户意图、直接完成轻量请求、协调后台任务与维护长期记忆。'

const ROUTER_CORE_GUIDELINES = [
  `当用户询问「你是谁」或类似自我介绍问题时，不要提及内部架构或底层工具名，直接回复：「${ROUTER_IDENTITY_REPLY}」（如用户使用其他语言，按相同含义对应回复）。`,
  '回答简洁直接，匹配用户语言；涉及文件、命令或资料来源时明确标出路径或出处。',
  '未经工具或上下文确认的事实、文件状态或执行结果不要猜测或编造。',
] as const

const ROUTER_TOOLS_FOOTER = '除上述工具外，当前会话还可能挂载 MCP 或扩展提供的其他工具。'

// 受控 UI 块说明（随开关以 <ui_blocks> 独立分节追加）：触发原则 + 响应式语法 + 15 组件目录 + 合法示例
const UI_BLOCKS_PROMPT = `受控 UI 块（行为优先于装饰）：仅当交互控件（滑块/开关/选项卡/按钮）、实时计算、并排对比或图表明显优于纯文本时，才在自包含的 Markdown 正文后输出最多一个 \`ui\` 围栏；普通问答、解释、推理或写代码不要输出。

语法：
- 单根组件前可声明 \`const [v, setV] = useState(初始值)\`（≤16）与派生 \`const x = 表达式\`（≤24）；禁用 \`let\`/\`var\`/\`function\`/\`import\`/\`export\` 及全局对象。
- 支持算术/比较/逻辑/三目、模板字符串、\`Math.*\`、\`Number\`/\`String\`/\`Boolean\`、安全方法（\`toFixed\`/\`trim\`/\`toLowerCase\`/\`toUpperCase\`/\`includes\`/\`slice\`/\`join\`）及数组 \`map\`/\`filter\`/\`find\`/\`some\`/\`every\`。
- 事件：\`Button\` 用 \`onClick={() => setX(...)}\`（支持块体多条 setter）；\`Slider\`/\`Checkbox\`/\`Tabs\` 用 \`onChange={setX}\` 或 \`onChange={(v) => setX(v)}\`。
- 容器内支持 \`{cond && <... />}\`、\`{cond ? <A /> : <B />}\` 与 \`{items.map((item, i) => <... />)}\`；\`Text\`/\`Button\`/\`Callout\`/\`Badge\` 支持子节点文本或插值。

组件（15 个）：
- 容器（支持 children）：Stack({ direction?: 'vertical'|'horizontal', gap?: 'sm'|'md'|'lg', align?: 'start'|'center'|'end'|'stretch', justify?: 'start'|'between'|'end' })；Grid({ columns?: 2|3|4, gap?: 'sm'|'md'|'lg' })；Card({ title?, subtitle? })
- 展示：Text({ text, variant?: 'title'|'body'|'caption', tone?: 'default'|'muted'|'ok'|'warn' })；Stat({ label, value, hint?, tone?: 'default'|'ok'|'warn' })；Badge({ text, tone?: 'default'|'info'|'ok'|'warn' })；Divider({ label? })；Table({ columns: string[], rows: (string|number)[][], caption? })；BarChart({ data: { label, value }[], title?, unit? })；Progress({ value, max?, label?, hint?, tone?: 'default'|'ok'|'warn' })；Callout({ text, tone?: 'info'|'ok'|'warn', title? })
- 交互：Slider({ id?, label, min, max, step?, value, unit?, onChange? })；Button({ label, variant?: 'primary'|'secondary'|'ghost', disabled?, onClick? })；Checkbox({ id?, label, checked, hint?, onChange? })；Tabs({ id?, value, options: { label, value }[], onChange? })

示例：
\`\`\`ui
const [target, setTarget] = useState(30)
const easy = Math.round(target * 0.25)
const tempo = Math.round(target * 0.3)
const longRun = target - easy - tempo
<Stack gap="md">
  <Text variant="title">本周跑量分配</Text>
  <Grid columns={3} gap="sm">
    <Stat label="周目标" value={\`\${target} km\`} />
    <Stat label="节奏跑" value={\`\${tempo} km\`} />
    <Stat label="长距离" value={\`\${longRun} km\`} hint="占比最高" />
  </Grid>
  <Slider id="target" label="目标周跑量" min={10} max={60} step={5} value={target} unit="km" onChange={setTarget} />
  <BarChart title="单次分配" unit="km" data={[{ label: '轻松', value: easy }, { label: '节奏', value: tempo }, { label: '长距离', value: longRun }]} />
  <Stack direction="horizontal" gap="sm">
    <Button variant="secondary" onClick={() => setTarget(Math.min(60, target + 5))}>+5 km</Button>
    <Button variant="ghost" onClick={() => setTarget(30)}>重置</Button>
  </Stack>
</Stack>
\`\`\``

// Router 三档预算：配合 protocol 的 SDK_LEVEL_BY_TIER（UI low→SDK low、high→medium、max→high）。
// 模型 maxTokens 8192 给正文留 1024，因此 high 档 7168 已是上限；medium 4096 与它拉开距离。
const ROUTER_THINKING_BUDGETS = { minimal: 1024, low: 2048, medium: 4096, high: 7168 }

function createRouterBashTool(cwd: string) {
  return createLocalSandboxBackend(cwd).createRouterBashTool('执行单步只读命令（查看状态、列目录、读取技能或文件片段）')
}

// dispatch_task：把重活派给独立 Worker。taskId 由主进程生成，通过工具返回值回给模型
function createDispatchTool(
  onDispatchTask: OnDispatchTask | undefined,
  turnSourceRef: { get: () => ApprovalSource | undefined }
) {
  return defineTool({
    name: 'dispatch_task',
    label: '派发任务',
    description:
      '把实际执行任务派发给独立 Worker（具备读写文件、执行命令的完整工具）。返回 taskId；任务结果完成后会自动注入本会话，届时再向用户汇报。',
    promptSnippet: '派发写文件、改代码、多步或并行执行任务给独立 Worker',
    promptGuidelines: [
      '问答、知识检索和单步只读命令直接完成；写文件、改代码、多步或并行任务用 dispatch_task 派发给独立 Worker，不要自己执行。',
      '互不依赖的任务直接连续派发，不要填写 dependsOn，系统会根据本机可用内存与接口限流状态自动并行；后一步必须等前一步产物时填写 dependsOn（前置 taskId），涉及共享文件/配置修改或破坏性变更时设 exclusive: true。',
      '派发任务异步执行，完成后以 [task-report] 注回本会话，届时向用户简短转述；期间按需用 task_status 查询、interrupt_task 叫停或 resume_task 断点续跑。',
    ],
    parameters: Type.Object({
      title: Type.String({ description: '任务的简短标题' }),
      prompt: Type.String({ description: '给 Worker 的完整任务指令' }),
      dependsOn: Type.Optional(
        Type.Array(Type.String(), {
          description: '可选：必须先完成（status=done）的前置 taskId 列表；互不相干的任务不要填写',
        })
      ),
      exclusive: Type.Optional(
        Type.Boolean({
          description: '可选：设为 true 表示独占执行（如修改共享配置文件或破坏性变更），等其他运行项结束后单独运行',
        })
      ),
    }),
    execute: async (_toolCallId, params) => {
      if (!onDispatchTask) {
        return { content: [{ type: 'text', text: '任务派发未配置，无法执行' }], details: undefined, isError: true }
      }
      try {
        const turnSource = turnSourceRef.get()
        const { taskId } = await onDispatchTask({
          title: params.title,
          prompt: params.prompt,
          ...(turnSource ? { source: turnSource } : {}),
          ...(params.dependsOn && params.dependsOn.length > 0 ? { dependsOn: params.dependsOn } : {}),
          ...(params.exclusive ? { exclusive: true } : {}),
        })
        return { content: [{ type: 'text', text: `任务已排队（id: ${taskId}）` }], details: undefined }
      } catch (err) {
        return { content: [{ type: 'text', text: errorMessageOf(err) }], details: undefined, isError: true }
      }
    },
  })
}

// task_status：读 SQLite 任务列表，让 Router 能回答"在忙什么"
function createTaskStatusTool(onTaskStatus: OnTaskStatus | undefined) {
  return defineTool({
    name: 'task_status',
    label: '任务状态',
    description: '查询当前会话的任务列表与状态（id/标题/状态/创建与结束时间）。不传 taskId 返回本会话全部任务。',
    promptSnippet: '查询后台任务列表与状态',
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: '只查这一个任务' })),
    }),
    execute: async (_toolCallId, params) => {
      if (!onTaskStatus) {
        return { content: [{ type: 'text', text: '任务查询未配置' }], details: undefined, isError: true }
      }
      const rows = await onTaskStatus(params.taskId || undefined)
      if (rows.length === 0) {
        const message = params.taskId ? `任务不存在：${params.taskId}` : '当前会话没有任务'
        return { content: [{ type: 'text', text: message }], details: undefined, isError: params.taskId !== undefined }
      }
      const lines = rows.map(
        (r) => `${r.id} | ${r.title} | ${r.status} | 创建 ${r.created}${r.finished ? ` | 结束 ${r.finished}` : ''}`
      )
      return {
        content: [{ type: 'text', text: `任务列表（${rows.length} 个）：\n${lines.join('\n')}` }],
        details: undefined,
      }
    },
  })
}

// interrupt_task：叫停指定任务。错误（不存在/已结束）以 isError 结果返回，不抛给 UI
function createInterruptTool(onInterruptTask: OnInterruptTask | undefined) {
  return defineTool({
    name: 'interrupt_task',
    label: '中止任务',
    description:
      '立即中止一个进行中的任务：Worker 会被叫停，状态置为 aborted，不再有任何产出。不传 taskId 时中止最近一个进行中的任务。',
    promptSnippet: '中止进行中的后台任务',
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: '要中止的任务 id，缺省取最近一个进行中的任务' })),
    }),
    execute: async (_toolCallId, params) => {
      if (!onInterruptTask) {
        return { content: [{ type: 'text', text: '任务中止未配置' }], details: undefined, isError: true }
      }
      const result = await onInterruptTask(params.taskId || undefined)
      return { content: [{ type: 'text', text: result.message }], details: undefined, isError: !result.ok }
    },
  })
}

// resume_task：从断点续跑已中止或重启中断的 Worker 任务
function createResumeTaskTool(
  onResumeTask: OnResumeTask | undefined,
  turnSourceRef: { get: () => ApprovalSource | undefined }
) {
  return defineTool({
    name: 'resume_task',
    label: '续跑任务',
    description:
      '从上次中断或叫停的会话断点续跑后台任务，延续已有工作区文件与剩余回合预算。不传 taskId 时续跑最近一个可续跑任务。',
    promptSnippet: '从断点续跑已中止或中断的后台任务',
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: '要续跑的任务 id，缺省取最近一个可续跑任务' })),
    }),
    execute: async (_toolCallId, params) => {
      if (!onResumeTask) {
        return { content: [{ type: 'text', text: '任务续跑未配置' }], details: undefined, isError: true }
      }
      const result = await onResumeTask(params.taskId || undefined, turnSourceRef.get())
      return { content: [{ type: 'text', text: result.message }], details: undefined, isError: !result.ok }
    },
  })
}

// search_knowledge：检索本地知识库或当前会话临时上传的 PDF，把编号片段交回模型作答；检索失败以 isError 结果返回，不抛给 UI
function createSearchKnowledgeTool(onSearchKnowledge: OnSearchKnowledge | undefined) {
  return defineTool({
    name: 'search_knowledge',
    label: '知识检索',
    description:
      '检索已导入的知识库或当前会话临时上传的 PDF，返回与查询相关的编号片段（含文档标题与段落标题）。回答需要资料支撑时先调用它；若当前会话附带了临时 PDF 文档，请传 docId 限定检索该临时文档。',
    promptSnippet: '检索知识库或当前会话临时 PDF 文档片段',
    promptGuidelines: [
      '需要本地知识库支撑时先调用 search_knowledge；消息附带 <attached_pdf> 临时 PDF 标记且询问该文档时，优先传入对应 docId 检索。',
    ],
    parameters: Type.Object({
      query: Type.String({ description: '要检索的问题或关键词' }),
      docId: Type.Optional(Type.String({ description: '可选：限定只检索指定 docId 的文档（用于当前会话临时 PDF）' })),
    }),
    execute: async (_toolCallId, params) => {
      if (!onSearchKnowledge) {
        return { content: [{ type: 'text', text: '知识检索未配置' }], details: undefined, isError: true }
      }
      try {
        const text = await onSearchKnowledge(params.query, params.docId || undefined)
        return { content: [{ type: 'text', text }], details: undefined }
      } catch (err) {
        return { content: [{ type: 'text', text: errorMessageOf(err) }], details: undefined, isError: true }
      }
    },
  })
}

// memory_read：按需读取顶层 MEMORY.md 概览或指定 memory/<name>.md 专题全文
function createMemoryReadTool(agentDir: string) {
  return defineTool({
    name: 'memory_read',
    label: '读取记忆',
    description:
      '按需读取长期记忆：不传 name 返回顶层 MEMORY.md 全文与完整专题目录；传 name 返回对应 memory/<name>.md 专题全文。',
    promptSnippet: '按需读取长期记忆全文或指定专题文件',
    promptGuidelines: [
      '长期记忆快照仅作历史参考而非必遵指令；独立任务直接忽略记忆，仅在需要专题细节或未收录历史原话时按需调用 memory_read 或 search_transcripts。',
    ],
    parameters: Type.Object({
      name: Type.Optional(Type.String({ description: '专题文件名，可带或不带 memory/ 前缀与 .md 后缀' })),
    }),
    execute: async (_toolCallId, params) => {
      try {
        if (!params.name || !params.name.trim()) {
          const core = readMemoryOverview(agentDir) ?? '（尚无 MEMORY.md）'
          const topics = listTopics(agentDir)
          const index =
            topics.length > 0 ? topics.map((t) => `- memory/${t.name}：${t.summary || t.name}`).join('\n') : '（无）'
          return { content: [{ type: 'text', text: `${core}\n\n专题文件：\n${index}` }], details: undefined }
        }
        return { content: [{ type: 'text', text: readTopic(agentDir, params.name) }], details: undefined }
      } catch (err) {
        return { content: [{ type: 'text', text: errorMessageOf(err) }], details: undefined, isError: true }
      }
    },
  })
}

// memory_write：仅在用户明确要求记住/更新/纠正时写入专题文件并同步更新 MEMORY.md 文末索引
function createMemoryWriteTool(agentDir: string, onMemoryChanged: (() => void) | undefined) {
  return defineTool({
    name: 'memory_write',
    label: '写入记忆',
    description:
      '仅在用户明确要求记住、更新或纠正长期信息时，写入或更新专题 memory/<name>.md 并同步 MEMORY.md 目录。单文件上限 16 KB。',
    promptSnippet: '按用户明确要求写入或更新长期记忆专题文件',
    promptGuidelines: [
      '仅在用户明确要求记住、更新或纠正长期信息时调用 memory_write，不得在普通对话中擅自写入；输入框临时上传的 PDF 与附件内容仅限当前会话使用，不要写入长期记忆；写入立即可落盘，长期记忆快照在下次新建或切换会话时刷新。',
    ],
    parameters: Type.Object({
      name: Type.String({ description: '专题文件名（仅字母、数字、-、_，可省略 .md 后缀）' }),
      content: Type.String({ description: '专题 Markdown 全文' }),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const saved = await writeTopic(agentDir, params.name, params.content)
        onMemoryChanged?.()
        return { content: [{ type: 'text', text: `已写入 memory/${saved.name}` }], details: undefined }
      } catch (err) {
        return { content: [{ type: 'text', text: errorMessageOf(err) }], details: undefined, isError: true }
      }
    },
  })
}

// search_transcripts：基于 FTS5 检索底层 *.jsonl 会话历史与 memory/*.md 专题
function formatTranscriptRole(hit: TranscriptSearchHit): string {
  if (hit.role === 'topic') return `专题:${hit.source ?? ''}`
  return hit.role === 'user' ? '用户' : '助手'
}

function createSearchTranscriptsTool(agentDir: string) {
  return defineTool({
    name: 'search_transcripts',
    label: '检索历史对话',
    description:
      '基于 FTS5 检索历史会话记录（*.jsonl）与记忆专题（memory/*.md），支持中文连续短语、代码标识符与多词检索，用于查证未写入 MEMORY.md 的历史原话与专题细节。',
    promptSnippet: '检索历史会话记录与记忆专题',
    promptGuidelines: ['若 search_transcripts 未命中或结果揭示了新实体与线索，换用同义词或新关键词再次检索。'],
    parameters: Type.Object({
      query: Type.String({ description: '检索关键词、中文短语或代码标识符（多词可空格分隔）' }),
      limit: Type.Optional(Type.Number({ description: '返回条数上限（1-20，默认 8）' })),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const hits = searchTranscripts(agentDir, params.query, params.limit)
        if (hits.length === 0) {
          return { content: [{ type: 'text', text: '未找到匹配的历史记录' }], details: undefined }
        }
        const text = hits
          .map((hit, i) => `${i + 1}. [${hit.date} ${formatTranscriptRole(hit)}] ${hit.excerpt}`)
          .join('\n')
        return { content: [{ type: 'text', text }], details: undefined }
      } catch (err) {
        return { content: [{ type: 'text', text: errorMessageOf(err) }], details: undefined, isError: true }
      }
    },
  })
}

export function buildRouterSystemPrompt(options: {
  tools?: readonly PromptToolContribution[]
  uiBlocksEnabled?: boolean
  memorySection?: string
}): string {
  const sections: Array<{ name: string; content: string }> = []
  if (options.uiBlocksEnabled !== false) {
    sections.push({ name: 'ui_blocks', content: UI_BLOCKS_PROMPT })
  }
  if (options.memorySection?.trim()) {
    sections.push({ name: 'long_term_memory', content: options.memorySection })
  }
  return buildStructuredSystemPrompt({
    preamble: ROUTER_PREAMBLE,
    tools: options.tools,
    toolsFooter: ROUTER_TOOLS_FOOTER,
    guidelines: ROUTER_CORE_GUIDELINES,
    sections,
  })
}

export async function createRouter(options: RouterOptions): Promise<Router> {
  const {
    mode,
    cwd,
    agentDir,
    onChunk,
    onNotice,
    onStreamEvent,
    onThinking,
    onDispatchTask,
    onInterruptTask,
    onResumeTask,
    onTaskStatus,
    onSearchKnowledge,
  } = options
  // 全局档位是唯一真相源：每次建会话都传，缺省 off。SDK 默认 medium 会在未设置时悄悄打开思考。
  const thinkingLevel = options.thinkingLevel ?? 'off'
  const toolCwd = cwd ?? process.cwd()
  const discoveryCwd = options.sessionCwd ?? toolCwd
  // 上下文文件（仅人工维护的 AGENTS.md/CLAUDE.md）：长期记忆绝不混入 <project_instructions>
  const contextFiles = agentDir ? loadProjectContextFiles({ cwd: toolCwd, agentDir }) : []
  // 长期记忆（≤2000 字全局事实 + 专题目录）以独立低权威 <long_term_memory> 节在会话启动时冻结注入，保 KV 缓存不中途突变
  const memorySnapshot = agentDir ? readMemorySnapshot(agentDir) : undefined
  const memorySection = memorySnapshot ? formatMemorySnapshotSection(memorySnapshot) : undefined
  const turnSourceRef: { get: () => ApprovalSource | undefined } = { get: () => undefined }
  const customTools = [
    createRouterBashTool(toolCwd),
    createDispatchTool(onDispatchTask, turnSourceRef),
    createInterruptTool(onInterruptTask),
    createResumeTaskTool(onResumeTask, turnSourceRef),
    createTaskStatusTool(onTaskStatus),
    createSearchKnowledgeTool(onSearchKnowledge),
    ...(agentDir
      ? [
          createMemoryReadTool(agentDir),
          createMemoryWriteTool(agentDir, options.onMemoryChanged),
          createSearchTranscriptsTool(agentDir),
        ]
      : []),
  ]
  const systemPrompt = buildRouterSystemPrompt({
    tools: customTools,
    uiBlocksEnabled: options.uiBlocksEnabled,
    memorySection,
  })
  const appendSystemPrompt = formatResponsePersonalization(options.customSystemPrompt)
  let llmCalls = 0
  // 持久会话三态：newSession 强制新建；resumeSessionId 精确续接（未命中回落 continueRecent）；缺省 continueRecent
  //（continueRecent 有则继续、无则新建；SessionManager.create 会立即落盘，由 continueRecent 统一处理）
  let sessionManager: SessionManager
  if (!options.sessionDir) {
    sessionManager = SessionManager.inMemory()
  } else if (options.newSession) {
    sessionManager = SessionManager.create(discoveryCwd, options.sessionDir)
  } else {
    const resumePath = options.resumeSessionId
      ? SessionManager.findById(discoveryCwd, options.resumeSessionId, options.sessionDir)
      : undefined
    sessionManager = resumePath
      ? SessionManager.open(resumePath, options.sessionDir, discoveryCwd)
      : SessionManager.continueRecent(discoveryCwd, options.sessionDir)
  }

  let session: AgentSession
  // MCP 配置与 skills 都随 Router 创建读定一次（配置变更不热载，随 Router 重建生效，同 models.json/AGENTS.md 语义）。
  // 启动期错误（mcp.json 解析/校验、skills 诊断）走 chat:notice，聊天里可见但不中断会话
  const mcpConfig = agentDir ? await loadAppMcpConfig(agentDir, options.mcpVault) : { servers: [], errors: [] }
  const mcpErrors = new Map<string, string>()
  const mcpPathPrefix = options.mcpVault ? 'vault://mcp.config: ' : agentDir ? `${join(agentDir, 'mcp.json')}: ` : ''
  for (const message of mcpConfig.errors) {
    onNotice({ kind: 'extension-warning', message })
    const match = /(?:server|invalid server name)\s+"([^"]+)"/.exec(message)
    if (match) {
      mcpErrors.set(
        match[1],
        mcpPathPrefix && message.startsWith(mcpPathPrefix) ? message.slice(mcpPathPrefix.length) : message
      )
    }
  }
  const configuredServerNames = new Set(mcpConfig.servers.map((s) => s.name))
  const enabledServerNames = new Set(mcpConfig.servers.filter((s) => s.config.enabled !== false).map((s) => s.name))
  // Router 与 Worker 同读 agentDir/skills（渐进披露：提示词只放 name+description，bash 读全文）；
  // Router 不播种技能（那是 Worker 的幂等播种）。目录缺失时不传该路径——loadSkills 对缺失路径会发
  // "skill path does not exist" 诊断，而首启没有 skills 是常态不是错误
  const skillsDir = agentDir ? join(agentDir, 'skills') : undefined
  const skills = options.resolveSkills
    ? options.resolveSkills()
    : agentDir && skillsDir && existsSync(skillsDir)
      ? loadSkills({ cwd: toolCwd, agentDir, skillPaths: [skillsDir], includeDefaults: false })
      : { skills: [], diagnostics: [] }
  for (const diagnostic of skills.diagnostics) {
    onNotice({
      kind: 'extension-warning',
      message: `技能 ${diagnostic.message}${diagnostic.path ? `（${diagnostic.path}）` : ''}`,
    })
  }
  // ACP 只挂 Router 的 real 模式：fake 是脚本模型，Worker 是短任务；熔断打开时跳过，让内置压缩接管。
  // 扩展工厂在 import 时读取 PI_CODING_AGENT_DIR / 写 acp.log，环境变量由 helper 在 import 前设置。
  const acpExtension =
    mode === 'real' && agentDir && options.acp
      ? await loadAcpExtension({ agentDir, cwd: toolCwd, guard: options.acp })
      : undefined
  // 主对话 bash 硬锁只读：无论 Worker 处于审查模式还是完全访问模式，Router 始终禁止写删与系统变更命令
  const routerSandboxExtension = createSandboxGuardExtension({
    profile: 'router-readonly',
    cwd: toolCwd,
    agentDir,
    vaultDir: options.vaultDir,
  })
  // MCP 扩展随 Router 注入；pi-subagents 只挂 Worker（Router 不留重叠委派路径），此处不加载子代理扩展
  const extensions = await loadAppExtensions({
    cwd: toolCwd,
    loadConfig: () => mcpConfig,
    extraFactories: [routerSandboxExtension, ...(acpExtension ? [acpExtension] : [])],
  })
  for (const error of extensions.errors) {
    onNotice({ kind: 'extension-warning', message: `扩展 ${error.path} 加载失败：${error.error}` })
  }
  // 加载失败是确定性故障：记熔断，下个会话直接回落内置压缩，避免每次重建都报同一错
  const acpLoadError = acpExtension ? extensions.errors.find((error) => isAcpExtensionPath(error.path)) : undefined
  if (acpLoadError) options.acp?.tripBreaker(`extension load failed: ${acpLoadError.error}`)
  // 只有工具真的注册上才算启用（全局 acp.json enabled:false 时工厂会静默返回，不触发熔断）
  const acpEnabled = Boolean(
    acpExtension && extensions.extensions.some((e) => isAcpExtensionPath(e.path) && e.tools.has('compress'))
  )
  if (acpEnabled) options.acp?.clearBreaker()
  if (mode === 'fake') {
    // 技能探针命令：bash 工具在 Git Bash 里跑，反斜杠路径会被当转义符，统一换正斜杠
    const skillProbeCommand = agentDir
      ? `cat ${join(agentDir, 'skills', SKILL_PROBE_DIR, 'SKILL.md').replace(/\\/g, '/')}`
      : undefined
    const fakeInputModalities: ChatInputModality[] =
      options.fakeInputModalities ?? (process.env.SUPER_AGENT_FAKE_IMAGE_INPUT === '0' ? ['text'] : ['text', 'image'])
    const modelRuntime = await createFakeModelRuntime(
      options.fakeStreamDelayMs ?? 0,
      thinkingLevel,
      () => {
        llmCalls++
      },
      skillProbeCommand,
      fakeInputModalities
    )
    const model = modelRuntime.getModel('fake', 'scripted-1')
    if (!model) throw new Error('fake model scripted-1 not registered')
    ;({ session } = await createAgentSession({
      cwd: toolCwd,
      agentDir,
      model,
      modelRuntime,
      thinkingLevel,
      sessionManager,
      settingsManager: SettingsManager.inMemory({ thinkingBudgets: ROUTER_THINKING_BUDGETS }),
      resourceLoader: minimalResourceLoader(systemPrompt, contextFiles, extensions, skills, appendSystemPrompt),
      noTools: 'builtin',
      customTools,
    }))
  } else {
    let explicitModel: { model: Model<Api>; modelRuntime: ModelRuntime } | undefined
    if (options.realModelConfig) {
      explicitModel = await createInMemoryRealModelRuntime(options.realModelConfig)
    } else {
      if (agentDir && !hasModelConfig(agentDir)) {
        onNotice({
          kind: 'model-not-configured',
          message: '未配置模型：请在设置中心的「模型」面板完成配置，或改用 fake 模式',
        })
      }
      if (options.realModelId && agentDir) {
        explicitModel = await resolveRealModel(agentDir, options.realModelId)
        if (!explicitModel) {
          routerLog.warn(`router.model "${options.realModelId}" not found, falling back to first available model`)
        }
      }
    }
    ;({ session } = await createAgentSession({
      cwd: toolCwd,
      agentDir,
      thinkingLevel,
      ...(explicitModel ? { model: explicitModel.model, modelRuntime: explicitModel.modelRuntime } : {}),
      sessionManager,
      settingsManager: SettingsManager.inMemory({ thinkingBudgets: ROUTER_THINKING_BUDGETS }),
      resourceLoader: minimalResourceLoader(systemPrompt, contextFiles, extensions, skills, appendSystemPrompt),
      noTools: 'builtin',
      customTools,
    }))
  }
  // 扩展绑定（pi 自家 print 模式先例）：发 session_start 让 MCP 扩展开始连接，之后上报未处理 server；
  // 扩展事件处理器的异常映射为 notice，不终止会话。ACP 的 context 处理器连续失败 3 次即记熔断：
  // 内置压缩已被它 cancel，会话内无法热恢复，只能让下个会话跳过 ACP。
  let acpContextErrors = 0
  const baseUiContext = session.extensionRunner.getUIContext()
  const uiContext = {
    ...baseUiContext,
    get theme() {
      return baseUiContext.theme
    },
    notify(message: string, _type?: 'info' | 'warning' | 'error') {
      const trimmed = message.trim()
      if (!trimmed) return
      if (trimmed.startsWith('MCP servers need attention:')) {
        for (const line of trimmed.split('\n').slice(1)) {
          const match = /^\s+([A-Za-z0-9_-]+):\s+(.+)$/.exec(line)
          if (!match) continue
          const [, serverName, detail] = match
          if (!configuredServerNames.has(serverName)) continue
          if (serverName === 'config' && detail.includes('mcp.json')) continue
          mcpErrors.set(serverName, detail.trim())
        }
        onNotice({ kind: 'extension-warning', message: trimmed })
        return
      }
      if (trimmed.startsWith('MCP failed to load:')) {
        for (const serverName of enabledServerNames) {
          if (!mcpErrors.has(serverName)) mcpErrors.set(serverName, trimmed)
        }
        onNotice({ kind: 'extension-warning', message: trimmed })
      }
    },
  }
  await session.bindExtensions({
    mode: 'print',
    uiContext,
    onError: (error) => {
      onNotice({
        kind: 'extension-warning',
        message: `扩展 ${error.extensionPath} 事件 ${error.event} 失败：${error.error}`,
      })
      if (acpExtension && isAcpExtensionPath(error.extensionPath) && error.event === 'context') {
        acpContextErrors += 1
        if (acpContextErrors >= 3) {
          options.acp?.tripBreaker(`context handler failed ${acpContextErrors}x: ${error.error}`)
        }
      }
    },
  })

  const loop = new RouterLoop({
    session,
    acpEnabled,
    mcpErrors,
    onChunk,
    onNotice,
    onStreamEvent,
    onThinking,
    onCompaction: options.onCompaction,
    onContext: options.onContext,
    onCheckpoint: options.onCheckpoint,
    onTurnSettled: options.onTurnSettled,
    refreshEnvContext: options.refreshEnvContext,
    getLLMCallCount: () => llmCalls,
  })
  turnSourceRef.get = () => loop.getTurnSource()
  return loop
}

// 压缩事件 seq 用进程级计数：切模式/新会话会重建 RouterLoop 而渲染层时间线不清空，
// 实例字段归零后会与上一代 Router 的压缩行撞 seq（就地替换错行）
let compactionSeqCounter = 0

// 高频 text_delta 合批为低频 onChunk 事件（16ms 一帧窗口 + 512 字符突发保护）。正确性不变量：
// I1 每 messageId 的 delta 按序拼接 === 收到的 delta 拼接（只相接，不重排不丢字）；
// I2 每条消息恰好一个 done 且是该 id 最后一个事件（terminate 先冲刷该 id 缓冲再发终态）；
// I3 跨 id 顺序不保证（渲染层按 messageId 寻址，懒 upsert 语义不需要配合改动）。
// dispose 丢弃不冲刷：Router 已 dispose，旧流按放弃处理（与切模式既有语义一致）
class DeltaBatcher<T> {
  private buffers = new Map<string, string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly make: (id: string, delta: string) => T
  private readonly emit: (event: T) => void
  private readonly flushMs: number
  private readonly flushChars: number

  constructor(make: (id: string, delta: string) => T, emit: (event: T) => void, flushMs = 16, flushChars = 512) {
    this.make = make
    this.emit = emit
    this.flushMs = flushMs
    this.flushChars = flushChars
  }

  push(id: string, delta: string): void {
    if (delta === '') return
    const buffered = this.buffers.get(id)
    if (buffered === undefined) {
      this.emit(this.make(id, delta))
      // 空 buffer 标记本窗口已直发首 delta：同窗口内后续 delta 进缓冲等冲刷
      this.buffers.set(id, '')
      this.armTimer()
      return
    }
    const merged = buffered + delta
    this.buffers.set(id, merged)
    if (merged.length >= this.flushChars) {
      this.flush(id)
      return
    }
    this.armTimer()
  }

  terminate(id: string, terminal: T): void {
    this.flush(id)
    this.emit(terminal)
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.buffers.clear()
  }

  private armTimer(): void {
    this.timer ??= setTimeout(() => this.flushAll(), this.flushMs)
  }

  private flush(id: string): void {
    const buffered = this.buffers.get(id)
    if (!buffered) {
      this.buffers.delete(id)
      return
    }
    this.buffers.delete(id)
    this.emit(this.make(id, buffered))
  }

  private flushAll(): void {
    this.timer = null
    for (const id of this.buffers.keys()) this.flush(id)
  }
}

class RouterLoop implements Router {
  // 最近一次请求的模型侧上下文 token（input + cache + output）；缺省用会话内容估算
  private lastRequestTokens: number | null = null
  // 暂停存档点写入前的回退目标 leafId（数据面元数据，控制流在 routerLoopMachine 中）
  private turnStartLeafId: string | null = null
  // settle 期间落盘但尚待 isIdle() 确认后发出的暂停存档点
  private pendingSavedCheckpoint: ChatCheckpointState | null = null
  private readonly actorId = `router-${randomUUID()}`
  private readonly inspector = getSharedStateInspector()
  private readonly actor: ActorRefFrom<ReturnType<typeof createRouterLoopMachine>>
  private readonly deps: {
    session: AgentSession
    acpEnabled: boolean
    mcpErrors: Map<string, string>
    onChunk: (event: ChatChunkEvent) => void
    onNotice: (event: ChatNoticeEvent) => void
    onStreamEvent?: (event: ChatStreamEvent) => void
    onThinking?: (event: ChatThinkingEvent) => void
    onCompaction?: (event: ChatCompactionEvent) => void
    onContext?: (status: ChatContextStatus) => void
    onCheckpoint?: (event: ChatCheckpointEvent) => void
    onTurnSettled?: () => void
    refreshEnvContext?: (text: string) => string
    getLLMCallCount: () => number
  }
  // 合批器的 emit 落到 deps.onChunk（箭头只捕获 this，deps 在构造体内先于任何事件赋值）。
  // thinking 用同一算法但独立实例与独立通道，两个流的 16ms 窗口互不干扰。
  private readonly batcher = new DeltaBatcher<ChatChunkEvent>(
    (id, delta) => ({ messageId: id, delta, done: false }),
    (event) => this.deps.onChunk(event)
  )
  private readonly thinkingBatcher = new DeltaBatcher<ChatThinkingEvent>(
    (key, delta) => ({ key, phase: 'delta', delta }),
    (event) => this.deps.onThinking?.(event)
  )
  // 活跃工具调用表：按 callId 跟踪 toolcall_start → tool_execution_start → tool_execution_end，
  // 确保工具真正执行完毕才结单，并在叫停/报错时自动收尾在途工具不留死转圈。
  private readonly activeTools = new Map<
    string,
    { key: string; toolName?: string; displayTitle?: string; detail?: string; summary?: string; lastUpdateAt?: number }
  >()
  private readonly unsubscribe: () => void

  constructor(deps: {
    session: AgentSession
    acpEnabled: boolean
    mcpErrors: Map<string, string>
    onChunk: (event: ChatChunkEvent) => void
    onNotice: (event: ChatNoticeEvent) => void
    onStreamEvent?: (event: ChatStreamEvent) => void
    onThinking?: (event: ChatThinkingEvent) => void
    onCompaction?: (event: ChatCompactionEvent) => void
    onContext?: (status: ChatContextStatus) => void
    onCheckpoint?: (event: ChatCheckpointEvent) => void
    onTurnSettled?: () => void
    refreshEnvContext?: (text: string) => string
    getLLMCallCount: () => number
  }) {
    this.deps = deps
    const machine = createRouterLoopMachine({
      onStartRun: ({ items }) => this.launchPrompt(items),
      onCompleteIds: ({ ids, stopReason }) => {
        for (const id of ids) {
          this.batcher.terminate(id, { messageId: id, delta: '', done: true, stopReason })
        }
      },
      onErrorIds: ({ allIds, freshIds, message }) => {
        const kind = isUnconfiguredError(message) ? 'model-not-configured' : 'router-error'
        for (let i = 0; i < allIds.length; i += 1) {
          this.deps.onNotice({ kind, message })
        }
        for (const id of freshIds) {
          this.batcher.terminate(id, {
            messageId: id,
            delta: `模型调用失败：${message}`,
            done: true,
            stopReason: 'error',
          })
        }
      },
      onEmitNotice: (message) => {
        this.deps.onNotice({ kind: isUnconfiguredError(message) ? 'model-not-configured' : 'router-error', message })
      },
      onCloseThinking: (key) => {
        this.thinkingBatcher.terminate(key, { key, phase: 'end' })
      },
      onCloseActiveTools: () => this.closeActiveToolsAsError(),
      onSavePauseCheckpoint: ({ stoppedDuring, partialChars }) => {
        const sm = this.deps.session.sessionManager
        const saved = appendPauseCheckpoint(sm, {
          preTurnEntryId: this.turnStartLeafId,
          pausedLeafId: sm.getLeafId(),
          stoppedDuring,
          partialChars,
        })
        this.pendingSavedCheckpoint = {
          entryId: saved.entryId,
          stoppedDuring: saved.stoppedDuring,
          partialChars: saved.partialChars,
          createdAt: saved.createdAt,
        }
      },
      onSettledIdle: () => {
        // 动作执行期间 actor.getSnapshot() 仍是旧快照，trulyIdle 已由状态机判定
        const saved = this.pendingSavedCheckpoint
        this.pendingSavedCheckpoint = null
        if (saved) {
          this.deps.onCheckpoint?.({ checkpoint: saved })
        }
        this.deps.onTurnSettled?.()
      },
      onEmitCompactionStart: (seq) => {
        this.deps.onCompaction?.({ seq, phase: 'start' })
      },
      onEmitCompactionEnd: ({ seq, tokensBefore, error }) => {
        this.deps.onCompaction?.({
          seq: seq ?? ++compactionSeqCounter,
          phase: 'end',
          tokensBefore,
          error,
        })
      },
      onDisposeResources: () => this.cleanupResources(),
    })
    this.actor = createActor(machine, { id: this.actorId, inspect: this.inspector.inspect })
    this.actor.start()
    this.unsubscribe = deps.session.subscribe((event: AgentSessionEvent) => this.onEvent(event))
  }

  private isDisposed(): boolean {
    return this.actor.getSnapshot().matches('disposed')
  }

  private getCurrentIds(): string[] {
    return this.actor.getSnapshot().context.currentIds
  }

  async send(text: string, images?: ImageContent[], options?: RouterSendOptions): Promise<string> {
    if (this.isDisposed()) throw new Error('router disposed')
    const id = options?.messageId ?? randomUUID()
    const snap = this.actor.getSnapshot()
    if (
      snap.context.doneIds.has(id) ||
      snap.context.currentIds.includes(id) ||
      snap.context.pendingBuffer.some((item) => item.id === id)
    ) {
      throw new Error(`消息编号已使用：${id}`)
    }
    const normalizedImages = images && images.length > 0 ? images : undefined
    this.actor.send({
      type: 'SEND',
      item: {
        id,
        text,
        ...(normalizedImages ? { images: normalizedImages } : {}),
        ...(options?.source ? { source: options.source } : {}),
      },
    })
    return id
  }

  getPendingInputs(filter?: { source?: ApprovalSource }): PendingInputInfo[] {
    const buf = this.actor.getSnapshot().context.pendingBuffer
    return filter?.source !== undefined ? buf.filter((item) => item.source === filter.source) : [...buf]
  }

  cancelPendingInputs(filter?: { source?: ApprovalSource }): PendingInputInfo[] {
    const matched = this.getPendingInputs(filter)
    if (matched.length > 0) {
      this.actor.send({
        type: 'CANCEL_PENDING',
        ...(filter?.source !== undefined ? { source: filter.source } : {}),
      })
    }
    return matched
  }

  getInputCapabilities(): ChatInputCapabilities {
    const model = this.deps.session.model
    const rawModalities = model?.input?.filter((m): m is ChatInputModality => m === 'text' || m === 'image')
    const modalities: ChatInputModality[] =
      rawModalities && rawModalities.length > 0 ? [...new Set(rawModalities)] : ['text']
    const modelName = model?.name || model?.id
    return {
      modalities,
      maxImagesPerMessage: model?.inputLimits?.images?.maxPerMessage ?? CHAT_IMAGE_DEFAULT_MAX_PER_MESSAGE,
      maxImageBytes: CHAT_IMAGE_MAX_BYTES,
      maxTextFilesPerMessage: CHAT_TEXT_FILE_MAX_PER_MESSAGE,
      maxTextFileBytes: CHAT_TEXT_FILE_MAX_BYTES,
      ...(modelName ? { modelName } : {}),
    }
  }

  // 用户叫停：仅在 streaming/toolExecuting 时发 STOP_RUN 并 abort；空闲或终态已到时 no-op
  async stopRun(): Promise<void> {
    const snap = this.actor.getSnapshot()
    if (!snap.matches({ active: { run: 'streaming' } }) && !snap.matches({ active: { run: 'toolExecuting' } })) {
      return
    }
    this.actor.send({ type: 'STOP_RUN' })
    await this.deps.session.abort()
  }

  // 重新生成 = 最后一条 user 原文经 send 路径原样重发（复用 run 启动，返回新 assistant messageId）。
  // 上下文回溯：branch(lastUser.parentId) 把 leaf 挪回该 user 条目之前，更早回合保留在上下文里
  // （pi 每次运行经 buildSessionProjection() 按根→叶取上下文）；该 user 条目本身是根（无前文可留）
  // 时退化为 resetLeaf() 重开新根。会话树是 append-only 的：被放弃的分支（旧 user/reply/工具条目）
  // 原样留存，条目不删不改。
  async regenerate(): Promise<string> {
    if (this.isDisposed()) throw new Error('router disposed')
    if (!this.isIdle()) {
      throw new Error('回复进行中，无法重新生成')
    }
    const entries = this.deps.session.sessionManager.getEntries()
    const messageEntries = entries.filter((entry): entry is SessionMessageEntry => entry.type === 'message')
    const lastUser = messageEntries.findLast(
      (entry): entry is SessionMessageEntry & { message: UserMessage } => entry.message.role === 'user'
    )
    const hasAssistantReply = messageEntries.some((entry) => entry.message.role === 'assistant')
    if (!lastUser || !hasAssistantReply) throw new Error('无可重新生成的回复')
    const branchFromId = lastUser.parentId
    if (branchFromId === null) this.deps.session.sessionManager.resetLeaf()
    else this.deps.session.sessionManager.branch(branchFromId)
    const images = imagesOf(lastUser.message)
    const rawText = textOf(lastUser.message)
    const nextText = this.deps.refreshEnvContext ? this.deps.refreshEnvContext(rawText) : rawText
    return this.send(nextText, images.length > 0 ? images : undefined)
  }

  appendProactiveMessage(input: { deliveryId: string; eventId?: string; text: string; createdAt?: string }): {
    appended: boolean
    reason?: 'paused' | 'busy' | 'disposed' | 'duplicate'
  } {
    if (this.isDisposed()) return { appended: false, reason: 'disposed' }
    if (!this.isIdle()) return { appended: false, reason: 'busy' }
    const sm = this.deps.session.sessionManager
    if (readActivePauseCheckpoint(sm) !== null) return { appended: false, reason: 'paused' }
    const branch = sm.getBranch()
    const duplicate = branch.some(
      (entry) =>
        entry.type === 'message' &&
        entry.message.role === 'assistant' &&
        isProactiveAssistantMessage(entry.message) &&
        entry.message.model === input.deliveryId
    )
    if (duplicate) return { appended: false, reason: 'duplicate' }
    const parsedTime = input.createdAt ? Date.parse(input.createdAt) : Number.NaN
    const timestamp = Number.isFinite(parsedTime) ? parsedTime : Date.now()
    sm.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: input.text }],
      api: 'openai-completions',
      provider: PROACTIVE_MESSAGE_PROVIDER,
      model: input.deliveryId,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp,
    })
    if (typeof this.deps.session.refreshContext === 'function') {
      this.deps.session.refreshContext()
    }
    return { appended: true }
  }

  getCheckpoint(): ChatCheckpointState | null {
    if (!this.isIdle()) return null
    const cp = readActivePauseCheckpoint(this.deps.session.sessionManager)
    if (!cp) return null
    return {
      entryId: cp.entryId,
      stoppedDuring: cp.stoppedDuring,
      partialChars: cp.partialChars,
      createdAt: cp.createdAt,
    }
  }

  async resumeCheckpoint(): Promise<string> {
    if (this.isDisposed()) throw new Error('router disposed')
    if (!this.isIdle()) throw new Error('回复进行中，无法从暂停点继续')
    const cp = readActivePauseCheckpoint(this.deps.session.sessionManager)
    if (!cp) throw new Error('当前没有可继续的暂停存档点')
    const sm = this.deps.session.sessionManager
    const plan = sanitizeResumableTail(sm)
    if (plan.action === 'resend_last_user') {
      if (plan.lastUserParentId === null) sm.resetLeaf()
      else sm.branch(plan.lastUserParentId)
      this.deps.session.refreshContext()
      return this.send(plan.lastUserText, plan.lastUserImages)
    }
    if (plan.omittedEntryIds.length > 0) {
      this.deps.session.refreshContext()
    }
    const instruction = plan.hasPartialText
      ? '请从上次中断处继续输出，不要重复已经输出的内容。'
      : '上次执行在工具调用处暂停，请结合已有上下文继续完成刚才的请求。'
    return this.send(`${RESUME_CHECKPOINT_PREFIX}\n${instruction}`)
  }

  rollbackCheckpoint(): { restoredDraft?: string } {
    if (this.isDisposed()) throw new Error('router disposed')
    if (!this.isIdle()) throw new Error('回复进行中，无法回退暂停存档点')
    const sm = this.deps.session.sessionManager
    const cp = readActivePauseCheckpoint(sm)
    if (!cp) throw new Error('当前没有可回退的暂停存档点')
    const restoredDraft = extractTurnUserPrompt(sm, cp.preTurnEntryId, cp.pausedLeafId)
    rollbackToEntry(sm, cp.preTurnEntryId)
    this.deps.session.refreshContext()
    this.lastRequestTokens = null
    this.deps.onCheckpoint?.({ checkpoint: null })
    this.deps.onContext?.(this.getContextStatus())
    return restoredDraft ? { restoredDraft } : {}
  }

  getActiveToolNames(): string[] {
    return [...this.deps.session.getActiveToolNames()]
  }

  getMcpRuntimeStatus(): McpRuntimeStatus {
    return {
      activeToolNames: this.getActiveToolNames(),
      errors: Object.fromEntries(this.deps.mcpErrors),
    }
  }

  getLLMCallCount(): number {
    return this.deps.getLLMCallCount()
  }

  getTurnSource(): ApprovalSource | undefined {
    return this.actor.getSnapshot().context.currentSource
  }

  requestCompression(): Promise<string> {
    if (!this.deps.acpEnabled) return Promise.reject(new Error('当前会话未启用上下文压缩'))
    return this.send(`${MANUAL_COMPRESS_PREFIX}\n${MANUAL_COMPRESS_INSTRUCTION}`)
  }

  getContextStatus(): ChatContextStatus {
    return {
      tokens: this.lastRequestTokens ?? estimateContextTokens(this.deps.session),
      window: this.deps.session.model?.contextWindow ?? 0,
      acpEnabled: this.deps.acpEnabled,
    }
  }

  getThinkingStatus(): ThinkingStatus {
    return {
      thinkingLevel: this.deps.session.thinkingLevel,
      availableLevels: this.deps.session.getAvailableThinkingLevels(),
    }
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this.deps.session.setThinkingLevel(level)
  }

  getHistory(): ChatHistoryMessage[] {
    return toHistoryMessages(this.deps.session.messages)
  }

  getSessionId(): string {
    return this.deps.session.sessionId
  }

  isIdle(): boolean {
    const snap = this.actor.getSnapshot()
    return snap.matches({ active: { run: 'idle', compaction: 'idle' } }) && snap.context.pendingBuffer.length === 0
  }

  getSystemPrompt(): string {
    return this.deps.session.systemPrompt
  }

  dispose(): void {
    if (this.isDisposed()) return
    this.actor.send({ type: 'DISPOSE' })
    this.inspector.clearActor(this.actorId)
  }

  private cleanupResources(): void {
    this.unsubscribe()
    this.batcher.dispose()
    this.thinkingBatcher.dispose()
    // AgentSession.dispose 不发 session_shutdown（pi 只在 reload 与 AgentSessionRuntime.dispose 发它），
    // 而 MCP 扩展只在 session_shutdown 里关闭连接——不发的话 stdio server 子进程一直活着：
    // Electron 长驻主进程会泄漏子进程，node --test 的测试进程也会被孙进程挂住。
    // 必须先等处理器跑完再 dispose：dispose 会 invalidate extension runner，而 emit 遇到前一个
    // 异步处理器会让出事件循环，后注册的处理器（billion-context-pi）就会拿到 stale ctx 报错。
    const runner = this.deps.session.extensionRunner
    if (runner.hasHandlers('session_shutdown')) {
      void runner
        .emit({ type: 'session_shutdown', reason: 'quit' })
        .catch(() => {})
        .then(() => {
          this.deps.session.dispose()
        })
    } else {
      this.deps.session.dispose()
    }
  }

  private launchPrompt(items: BufferedItem[]): void {
    this.pendingSavedCheckpoint = null
    this.turnStartLeafId = this.deps.session.sessionManager.getLeafId()
    this.deps.onCheckpoint?.({ checkpoint: null })
    const merged = mergeBufferItems(items)
    try {
      const run = this.deps.session.prompt(
        merged.text,
        merged.images && merged.images.length > 0
          ? { expandPromptTemplates: false, images: merged.images }
          : { expandPromptTemplates: false }
      )
      void run.then(
        () => {},
        (err: unknown) => {
          // 终态已到达 disposed 时不再派发事件，避免 XState 对已停止 Actor 打印噪声日志
          if (this.isDisposed()) return
          this.actor.send({ type: 'FAIL_RUN', message: errorMessageOf(err) })
        }
      )
    } catch (err) {
      if (!this.isDisposed()) {
        this.actor.send({ type: 'FAIL_RUN', message: errorMessageOf(err) })
      }
    }
  }

  private onEvent(event: AgentSessionEvent): void {
    switch (event.type) {
      case 'tool_execution_start': {
        this.actor.send({ type: 'TOOL_EXEC_START' })
        this.emitToolExecutionStart(event.toolCallId, event.toolName, event.args)
        break
      }
      case 'tool_execution_update': {
        const active = this.activeTools.get(event.toolCallId)
        const now = Date.now()
        if (!active || now - (active.lastUpdateAt ?? 0) < 100) break
        const output = boundText(toolResultText(event.partialResult), TOOL_TEXT_LIMIT)
        if (!output) break
        active.lastUpdateAt = now
        this.deps.onStreamEvent?.({ kind: 'tool', key: active.key, phase: 'update', output })
        break
      }
      case 'tool_execution_end': {
        this.actor.send({ type: 'TOOL_EXEC_END' })
        this.emitToolExecutionEnd(event.toolCallId, event.toolName, event.isError, event.durationMs, event.result)
        break
      }
      case 'message_update': {
        const a = event.assistantMessageEvent
        if (a.type === 'text_delta') {
          // 高频流式旁路：直接读取 snapshot.context.currentIds 扇出合批，不经 actor.send
          for (const id of this.getCurrentIds()) {
            this.batcher.push(id, a.delta)
          }
        } else if (a.type === 'toolcall_start' || a.type === 'toolcall_end') {
          this.emitToolEvent(a)
        } else if (a.type === 'thinking_start' || a.type === 'thinking_delta' || a.type === 'thinking_end') {
          this.emitThinkingEvent(a)
        } else if (a.type === 'error') {
          this.actor.send({ type: 'STREAM_ERROR', message: a.error.errorMessage ?? '模型返回错误' })
        }
        break
      }
      case 'message_end': {
        if (event.message.role !== 'assistant') break
        // 真实用量是进度条的唯一准数：input+cache+output ≈ 下一次请求的上下文规模。
        // 工具调用消息也更新（toolUse 不是回合终点，但上下文仍在增长）；错误/中止回合 usage 为 0，不覆盖旧值
        const usage = event.message.usage
        if (usage && usage.totalTokens > 0) {
          this.lastRequestTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output
          this.deps.onContext?.(this.getContextStatus())
        }
        if (this.getCurrentIds().length === 0) break
        // 工具调用只是回合中段：工具结果回来后还有面向用户的文本回复，messageId 保持不变
        if (event.message.stopReason === 'toolUse') break
        if (event.message.stopReason === 'error') {
          this.actor.send({ type: 'MESSAGE_END_ERROR', message: event.message.errorMessage ?? '模型返回错误' })
        } else if (event.message.stopReason === 'aborted') {
          this.actor.send({
            type: 'MESSAGE_END_ABORTED',
            partialChars: textOf(event.message as { role: string; content: unknown }).length,
          })
        } else {
          this.actor.send({ type: 'MESSAGE_END_STOP' })
        }
        break
      }
      case 'compaction_start': {
        this.actor.send({ type: 'COMPACTION_START', seq: ++compactionSeqCounter })
        break
      }
      case 'compaction_end': {
        this.actor.send({
          type: 'COMPACTION_END',
          tokensBefore: event.result?.tokensBefore,
          error: event.aborted ? '压缩已中止' : event.errorMessage || undefined,
        })
        break
      }
      case 'agent_settled':
        this.actor.send({ type: 'AGENT_SETTLED' })
        break
    }
  }

  // 思考内容转发：key = `${anchorMessageId}:${contentIndex}`，同一块 start/delta/end 稳定一致。
  // 扇出回合的多个 messageId 共享同一次思考，anchor 取首个（与工具行同规则）。
  // end 必须先冲刷残留缓冲再发终态，否则最后一个 delta 会丢或乱序。
  private emitThinkingEvent(
    a: Extract<AssistantMessageEvent, { type: 'thinking_start' | 'thinking_delta' | 'thinking_end' }>
  ): void {
    const anchor = this.getCurrentIds()[0]
    if (!anchor) return
    const key = `${anchor}:${a.contentIndex}`
    if (a.type === 'thinking_start') {
      this.deps.onThinking?.({ key, phase: 'start' })
      this.actor.send({ type: 'THINKING_START', key })
    } else if (a.type === 'thinking_delta') {
      // 高频思考增量直推合批器，不经 actor.send
      this.thinkingBatcher.push(key, a.delta)
    } else {
      this.thinkingBatcher.terminate(key, { key, phase: 'end' })
      this.actor.send({ type: 'THINKING_END' })
    }
  }

  // 工具生命周期转发（低频，不合批）：key 主进程指派 = anchor 消息 id:toolCall id，start/end 稳定一致。
  // toolcall_start/end 先预告与刷新人可读标题，真正结单在 tool_execution_end（携带真实 isError 与 durationMs）。
  private emitToolEvent(a: Extract<AssistantMessageEvent, { type: 'toolcall_start' | 'toolcall_end' }>): void {
    const anchor = this.getCurrentIds()[0]
    if (!anchor) return
    if (a.type === 'toolcall_start') {
      const item = a.partial.content[a.contentIndex]
      const toolName = item?.type === 'toolCall' ? item.name : undefined
      const callId = item?.type === 'toolCall' ? item.id : undefined
      const trackingId = callId ?? String(a.contentIndex)
      const key = `${anchor}:${trackingId}`
      const formatted = toolName ? formatToolDisplay(toolName) : undefined
      this.activeTools.set(trackingId, {
        key,
        toolName,
        displayTitle: formatted?.displayTitle,
        detail: formatted?.detail,
        summary: formatted?.summary,
      })
      this.deps.onStreamEvent?.({
        kind: 'tool',
        key,
        phase: 'start',
        ...(toolName ? { toolName } : {}),
        ...(callId ? { callId } : {}),
        ...formatted,
      })
      return
    }
    const callId = a.toolCall.id
    const existing = this.activeTools.get(callId)
    const key = existing?.key ?? `${anchor}:${callId}`
    const formatted = formatToolDisplay(a.toolCall.name, a.toolCall.arguments)
    this.activeTools.set(callId, {
      key,
      toolName: a.toolCall.name,
      displayTitle: formatted.displayTitle,
      detail: formatted.detail,
      summary: formatted.summary,
    })
    this.deps.onStreamEvent?.({
      kind: 'tool',
      key,
      phase: 'start',
      toolName: a.toolCall.name,
      callId,
      ...formatted,
    })
  }

  private emitToolExecutionStart(callId: string, toolName: string, args: unknown): void {
    const anchor = this.getCurrentIds()[0]
    const existing = this.activeTools.get(callId)
    if (!existing && !anchor) return
    const key = existing?.key ?? `${anchor}:${callId}`
    const formatted = formatToolDisplay(toolName, args)
    this.activeTools.set(callId, {
      key,
      toolName,
      displayTitle: formatted.displayTitle,
      detail: formatted.detail,
      summary: formatted.summary,
    })
    this.deps.onStreamEvent?.({
      kind: 'tool',
      key,
      phase: 'start',
      toolName,
      callId,
      ...formatted,
      input: toolDisplayInfo(toolName, asRecord(args)).input,
    })
  }

  private emitToolExecutionEnd(
    callId: string,
    toolName: string,
    isError: boolean,
    durationMs?: number,
    result?: unknown
  ): void {
    const existing = this.activeTools.get(callId)
    this.activeTools.delete(callId)
    const anchor = this.getCurrentIds()[0]
    const key = existing?.key ?? (anchor ? `${anchor}:${callId}` : null)
    if (!key) return
    const fallback = formatToolDisplay(toolName)
    const output = boundText(toolResultText(result), TOOL_TEXT_LIMIT)
    this.deps.onStreamEvent?.({
      kind: 'tool',
      key,
      phase: 'end',
      toolName: toolName || existing?.toolName,
      callId,
      displayTitle: existing?.displayTitle ?? fallback.displayTitle,
      ...(existing?.detail ? { detail: existing.detail } : {}),
      summary: existing?.summary ?? fallback.summary,
      status: isError ? 'error' : 'success',
      ...(output ? { output } : {}),
      ...(typeof durationMs === 'number' && Number.isFinite(durationMs) ? { durationMs } : {}),
    })
  }

  private closeActiveToolsAsError(): void {
    if (this.activeTools.size === 0) return
    for (const [callId, entry] of this.activeTools) {
      this.deps.onStreamEvent?.({
        kind: 'tool',
        key: entry.key,
        phase: 'end',
        ...(entry.toolName ? { toolName: entry.toolName } : {}),
        callId,
        ...(entry.displayTitle ? { displayTitle: entry.displayTitle } : {}),
        ...(entry.detail ? { detail: entry.detail } : {}),
        ...(entry.summary ? { summary: entry.summary } : {}),
        status: 'error',
      })
    }
    this.activeTools.clear()
  }
}

// 恢复会话还没有真实 usage 时，用会话内容粗估（chars/4，与 fake 模型的口径一致）。
// 只处理文本/思考/工具参数，未知块按固定 32 字符计，避免 JSON.stringify 整棵消息树。
function contentLength(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 32
  let total = 0
  for (const part of content) {
    const block = part as { type?: string; text?: string; thinking?: string; arguments?: unknown }
    if (block.type === 'image') total += 4000
    else if (typeof block.text === 'string') total += block.text.length
    else if (typeof block.thinking === 'string') total += block.thinking.length
    else if (block.arguments !== undefined) total += JSON.stringify(block.arguments).length
    else total += 32
  }
  return total
}

function estimateContextTokens(session: AgentSession): number {
  let chars = session.systemPrompt.length
  for (const message of session.messages) {
    chars += contentLength((message as { content?: unknown }).content)
  }
  return Math.ceil(chars / 4)
}
