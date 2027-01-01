import { z } from 'zod'

export const WORKER_READY_TIMEOUT_MS = 15_000
export const WORKER_START_TIMEOUT_MS = 15_000
export const WORKER_CLEANUP_TIMEOUT_MS = 5_000

export const proxyModelSpecSchema = z.object({
  providerId: z.string().min(1),
  providerName: z.string().min(1),
  baseUrl: z.string().min(1),
  apiKey: z.string().min(1),
  modelId: z.string().min(1),
  modelName: z.string().min(1),
  supportsVision: z.boolean(),
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  siliconFlowThinkingCompat: z.boolean().optional(),
})

export type ProxyModelSpec = z.infer<typeof proxyModelSpecSchema>

export const workerStartPayloadSchema = z.object({
  taskId: z.string().min(1),
  title: z.string(),
  prompt: z.string(),
  workspaceRoot: z.string().min(1),
  agentDir: z.string().optional(),
  vaultDir: z.string().optional(),
  sessionDir: z.string().optional(),
  resumeSessionFile: z.string().optional(),
  initialTurns: z.number().int().nonnegative().optional(),
  mode: z.enum(['fake', 'real']),
  realModelId: z.string().optional(),
  proxyModel: proxyModelSpecSchema.optional(),
  streamDelayMs: z.number().nonnegative().optional(),
  maxTurns: z.number().int().positive().optional(),
  skillsEnabled: z.record(z.string(), z.boolean()).optional(),
  globalSkillsDir: z.string().optional(),
})

export type WorkerStartPayload = z.infer<typeof workerStartPayloadSchema>

export const mainToWorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), payload: workerStartPayloadSchema }),
  z.object({ type: z.literal('cancel') }),
  z.object({
    type: z.literal('approval-decision'),
    requestId: z.string().min(1),
    decision: z.enum(['allow', 'deny']),
  }),
])

export type MainToWorkerMessage = z.infer<typeof mainToWorkerMessageSchema>

export const childToMainMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('started') }),
  z.object({
    type: z.literal('progress'),
    turnsUsed: z.number().int().nonnegative(),
    sessionFile: z.string().optional(),
  }),
  z.object({
    type: z.literal('activity'),
    kind: z.enum(['tool', 'text']),
    label: z.string().max(2000),
  }),
  z.object({
    type: z.literal('notice'),
    kind: z.enum(['model-not-configured', 'router-error', 'extension-warning']),
    message: z.string().max(4000),
  }),
  z.object({
    type: z.literal('approval-request'),
    requestId: z.string().min(1),
    toolName: z.string().min(1),
    risk: z.enum(['high', 'critical']),
    summary: z.string().max(1000),
    commandOrPath: z.string().max(4000),
    reason: z.string().max(2000),
    input: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    type: z.literal('final'),
    outcome: z.object({
      status: z.enum(['done', 'failed', 'aborted']),
      report: z.string(),
    }),
  }),
])

export type ChildToMainMessage = z.infer<typeof childToMainMessageSchema>
