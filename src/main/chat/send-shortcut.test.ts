import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { createTestDb } from '../db/test-db.ts'
import { chatSetSendShortcutRequestSchema, parseIpcRequest } from '../ipc-schemas.ts'
import { CHAT_SET_SEND_SHORTCUT_CHANNEL } from '../../shared/protocol.ts'

vi.mock('electron', () => ({
  app: { getPath: () => '' },
}))

test('getSendShortcutSetting defaults to enter, returns ctrl-enter when stored, and ignores invalid values', async () => {
  const { CHAT_SEND_SHORTCUT_KEY, getSendShortcutSetting, setSetting } = await import('../db.ts')
  const db = createTestDb()

  assert.equal(getSendShortcutSetting(db), 'enter')

  setSetting(db, CHAT_SEND_SHORTCUT_KEY, 'ctrl-enter')
  assert.equal(getSendShortcutSetting(db), 'ctrl-enter')

  setSetting(db, CHAT_SEND_SHORTCUT_KEY, 'enter')
  assert.equal(getSendShortcutSetting(db), 'enter')

  setSetting(db, CHAT_SEND_SHORTCUT_KEY, 'shift-enter')
  assert.equal(getSendShortcutSetting(db), 'enter')

  setSetting(db, CHAT_SEND_SHORTCUT_KEY, '')
  assert.equal(getSendShortcutSetting(db), 'enter')
})

test('chatSetSendShortcutRequestSchema accepts enter and ctrl-enter and rejects invalid values', () => {
  assert.deepEqual(
    parseIpcRequest(chatSetSendShortcutRequestSchema, CHAT_SET_SEND_SHORTCUT_CHANNEL, { shortcut: 'enter' }),
    { shortcut: 'enter' }
  )
  assert.deepEqual(
    parseIpcRequest(chatSetSendShortcutRequestSchema, CHAT_SET_SEND_SHORTCUT_CHANNEL, { shortcut: 'ctrl-enter' }),
    { shortcut: 'ctrl-enter' }
  )
  assert.throws(
    () =>
      parseIpcRequest(chatSetSendShortcutRequestSchema, CHAT_SET_SEND_SHORTCUT_CHANNEL, { shortcut: 'shift-enter' }),
    /invalid chat:set-send-shortcut request/
  )
  assert.throws(
    () => parseIpcRequest(chatSetSendShortcutRequestSchema, CHAT_SET_SEND_SHORTCUT_CHANNEL, { shortcut: '' }),
    /invalid chat:set-send-shortcut request/
  )
  assert.throws(
    () => parseIpcRequest(chatSetSendShortcutRequestSchema, CHAT_SET_SEND_SHORTCUT_CHANNEL, {}),
    /invalid chat:set-send-shortcut request/
  )
})
