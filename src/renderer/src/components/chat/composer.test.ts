import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  extractPastedImageFiles,
  resolveComposerButtonMode,
  shouldSubmitComposerKey,
  type ComposerKeyEvent,
} from './composer.tsx'

function keyEvent(overrides: Partial<ComposerKeyEvent> = {}): ComposerKeyEvent {
  return {
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    ...overrides,
  }
}

test('shouldSubmitComposerKey in enter mode', () => {
  assert.equal(shouldSubmitComposerKey(keyEvent(), 'enter'), true)
  assert.equal(shouldSubmitComposerKey(keyEvent({ shiftKey: true }), 'enter'), false)
  assert.equal(shouldSubmitComposerKey(keyEvent({ altKey: true }), 'enter'), false)
  assert.equal(shouldSubmitComposerKey(keyEvent({ isComposing: true }), 'enter'), false)
  assert.equal(shouldSubmitComposerKey(keyEvent({ ctrlKey: true }), 'enter'), true)
  assert.equal(shouldSubmitComposerKey(keyEvent({ key: 'a' }), 'enter'), false)
})

test('shouldSubmitComposerKey in ctrl-enter mode', () => {
  assert.equal(shouldSubmitComposerKey(keyEvent(), 'ctrl-enter'), false)
  assert.equal(shouldSubmitComposerKey(keyEvent({ shiftKey: true }), 'ctrl-enter'), false)
  assert.equal(shouldSubmitComposerKey(keyEvent({ ctrlKey: true }), 'ctrl-enter'), true)
  assert.equal(shouldSubmitComposerKey(keyEvent({ metaKey: true }), 'ctrl-enter'), true)
  assert.equal(shouldSubmitComposerKey(keyEvent({ ctrlKey: true, isComposing: true }), 'ctrl-enter'), false)
  assert.equal(shouldSubmitComposerKey(keyEvent({ metaKey: true, isComposing: true }), 'ctrl-enter'), false)
})

test('shouldSubmitComposerKey blocks submit while slash menu is open across shortcuts and IME states', () => {
  for (const shortcut of ['enter', 'ctrl-enter'] as const) {
    assert.equal(shouldSubmitComposerKey(keyEvent({ slashMenuOpen: true }), shortcut), false)
    assert.equal(shouldSubmitComposerKey(keyEvent({ ctrlKey: true, slashMenuOpen: true }), shortcut), false)
    assert.equal(shouldSubmitComposerKey(keyEvent({ metaKey: true, slashMenuOpen: true }), shortcut), false)
    assert.equal(
      shouldSubmitComposerKey(keyEvent({ ctrlKey: true, isComposing: true, slashMenuOpen: true }), shortcut),
      false
    )
    assert.equal(shouldSubmitComposerKey(keyEvent({ isComposing: true, slashMenuOpen: true }), shortcut), false)
  }
})

test('resolveComposerButtonMode shows stop while generating unless a message can be sent right now', () => {
  assert.equal(resolveComposerButtonMode({ generating: false, hasStopHandler: true, canSend: false }), 'send')
  assert.equal(resolveComposerButtonMode({ generating: false, hasStopHandler: true, canSend: true }), 'send')
  assert.equal(resolveComposerButtonMode({ generating: true, hasStopHandler: false, canSend: false }), 'send')
  assert.equal(resolveComposerButtonMode({ generating: true, hasStopHandler: true, canSend: false }), 'stop')
  assert.equal(resolveComposerButtonMode({ generating: true, hasStopHandler: true, canSend: true }), 'send')
  assert.equal(resolveComposerButtonMode({ generating: true, hasStopHandler: true, canSend: false }), 'stop')
})

test('resolveComposerButtonMode keeps stop clickable when sendBlocked prevents sending a non-empty draft', () => {
  const hasDraft = true
  const sendBlocked = true
  const canSend = hasDraft && !sendBlocked
  assert.equal(canSend, false)
  assert.equal(resolveComposerButtonMode({ generating: true, hasStopHandler: true, canSend }), 'stop')
})

test('extractPastedImageFiles reads image files from clipboardData.files and falls back to items', () => {
  const png = { name: 'a.png', type: 'image/png' } as unknown as File
  const pdf = { name: 'doc.pdf', type: 'application/pdf' } as unknown as File
  const webp = { name: 'b.webp', type: 'image/webp' } as unknown as File

  assert.deepEqual(
    extractPastedImageFiles({
      files: [png, pdf] as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
    }),
    [png]
  )

  assert.deepEqual(
    extractPastedImageFiles({
      files: [] as unknown as FileList,
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
        { kind: 'file', type: 'application/pdf', getAsFile: () => pdf },
        { kind: 'file', type: 'image/webp', getAsFile: () => webp },
      ] as unknown as DataTransferItemList,
    }),
    [webp]
  )

  assert.deepEqual(extractPastedImageFiles(null), [])
})
