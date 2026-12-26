import { dialog, ipcMain, type BrowserWindow } from 'electron'
import {
  SKILLS_DELETE_CHANNEL,
  SKILLS_IMPORT_CHANNEL,
  SKILLS_LIST_CHANNEL,
  SKILLS_PICK_IMPORT_CHANNEL,
  SKILLS_READ_DETAIL_CHANNEL,
  SKILLS_TOGGLE_CHANNEL,
  type SkillDetailView,
  type SkillsDeleteResponse,
  type SkillsImportResponse,
  type SkillsListResponse,
  type SkillsPickImportResponse,
  type SkillsToggleResponse,
} from '../../shared/protocol.ts'
import type { AppDb } from '../db/client.ts'
import {
  parseIpcRequest,
  skillsDeleteRequestSchema,
  skillsImportRequestSchema,
  skillsPickImportRequestSchema,
  skillsReadDetailRequestSchema,
  skillsToggleRequestSchema,
} from '../ipc-schemas.ts'
import { deleteImportedSkill, importSkill, listSkills, readSkillDetail, toggleSkill } from './service.ts'

export function registerSkillsIpc(options: {
  getWindow: () => BrowserWindow | null
  db: AppDb
  agentDir: string
  onSkillsUpdated: () => Promise<boolean>
}): void {
  const { getWindow, db, agentDir, onSkillsUpdated } = options

  ipcMain.handle(SKILLS_LIST_CHANNEL, (): SkillsListResponse => listSkills(db, agentDir))

  ipcMain.handle(SKILLS_TOGGLE_CHANNEL, async (_event, request: unknown): Promise<SkillsToggleResponse> => {
    const parsed = parseIpcRequest(skillsToggleRequestSchema, SKILLS_TOGGLE_CHANNEL, request)
    const skills = toggleSkill(db, agentDir, parsed.id, parsed.enabled)
    const appliedImmediately = await onSkillsUpdated()
    return { skills, appliedImmediately }
  })

  ipcMain.handle(SKILLS_READ_DETAIL_CHANNEL, (_event, request: unknown): SkillDetailView => {
    const parsed = parseIpcRequest(skillsReadDetailRequestSchema, SKILLS_READ_DETAIL_CHANNEL, request)
    return readSkillDetail(db, agentDir, parsed.id)
  })

  ipcMain.handle(SKILLS_PICK_IMPORT_CHANNEL, async (_event, request: unknown): Promise<SkillsPickImportResponse> => {
    const parsed = parseIpcRequest(skillsPickImportRequestSchema, SKILLS_PICK_IMPORT_CHANNEL, request)
    const win = getWindow()
    const dialogOptions =
      parsed.mode === 'folder'
        ? { properties: ['openDirectory' as const] }
        : {
            properties: ['openFile' as const],
            filters: [{ name: 'Markdown', extensions: ['md'] }],
          }
    const result =
      win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true }
    }
    return { canceled: false, sourcePath: result.filePaths[0] }
  })

  ipcMain.handle(SKILLS_IMPORT_CHANNEL, async (_event, request: unknown): Promise<SkillsImportResponse> => {
    const parsed = parseIpcRequest(skillsImportRequestSchema, SKILLS_IMPORT_CHANNEL, request)
    const result = importSkill(db, agentDir, parsed)
    if (result.status === 'conflict') {
      return result
    }
    const appliedImmediately = await onSkillsUpdated()
    return {
      ...result,
      appliedImmediately,
    }
  })

  ipcMain.handle(SKILLS_DELETE_CHANNEL, async (_event, request: unknown): Promise<SkillsDeleteResponse> => {
    const parsed = parseIpcRequest(skillsDeleteRequestSchema, SKILLS_DELETE_CHANNEL, request)
    const skills = deleteImportedSkill(db, agentDir, parsed.id)
    const appliedImmediately = await onSkillsUpdated()
    return { skills, appliedImmediately }
  })
}
