import assert from 'node:assert/strict'
import { test } from 'vitest'
import { extractPastedImageFiles, shouldSubmitComposerKey, type ComposerKeyEvent } from './composer.tsx'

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
