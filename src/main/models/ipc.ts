import { ipcMain } from 'electron'
import {
  MODELS_CHECK_CHANNEL,
  MODELS_DETECT_CHANNEL,
  MODELS_LIST_CHANNEL,
  MODELS_SAVE_CHANNEL,
  type ModelCheckResponse,
  type ModelDetectResponse,
  type ModelSaveResponse,
  type ModelsListResponse,
} from '../../shared/protocol.ts'
import type { AppDb } from '../db/client.ts'
import {
  modelCheckRequestSchema,
  modelDetectRequestSchema,
  modelSlotInputSchema,
  parseIpcRequest,
} from '../ipc-schemas.ts'
import { detectOpenAiModels, listModelSlots, recheckModelSlot, saveModelSlotConfig } from './service.ts'

export function registerModelsIpc(options: {
  db: AppDb
  agentDir: string
  onChatModelUpdated: () => Promise<boolean>
}): void {
  const { db, agentDir, onChatModelUpdated } = options

  ipcMain.handle(MODELS_LIST_CHANNEL, (): ModelsListResponse => ({
    slots: listModelSlots(db, agentDir),
  }))

  ipcMain.handle(MODELS_SAVE_CHANNEL, async (_event, request: unknown): Promise<ModelSaveResponse> => {
    const parsed = parseIpcRequest(modelSlotInputSchema, MODELS_SAVE_CHANNEL, request)
    return saveModelSlotConfig(db, agentDir, parsed, { onChatModelUpdated })
  })

  ipcMain.handle(MODELS_DETECT_CHANNEL, async (_event, request: unknown): Promise<ModelDetectResponse> => {
    const parsed = parseIpcRequest(modelDetectRequestSchema, MODELS_DETECT_CHANNEL, request)
    const models = await detectOpenAiModels(parsed)
    return { models }
  })

  ipcMain.handle(MODELS_CHECK_CHANNEL, async (_event, request: unknown): Promise<ModelCheckResponse> => {
    const parsed = parseIpcRequest(modelCheckRequestSchema, MODELS_CHECK_CHANNEL, request)
    return recheckModelSlot(db, agentDir, parsed.slot)
  })
}
