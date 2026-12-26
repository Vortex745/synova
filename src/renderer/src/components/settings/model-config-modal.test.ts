import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { ModelSlotView } from '../../../../shared/protocol.ts'
import { resolveModelSaveOutcome } from './model-config-modal.tsx'

function makeSlot(overrides?: Partial<ModelSlotView>): ModelSlotView {
  return {
    slot: 'rerank',
    label: '检索重排',
    probeKind: 'rerank',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-test',
    model: 'BAAI/bge-reranker-v2-m3',
    supportsVision: false,
    contextWindow: 8192,
    supportsVisionOption: false,
    supportsContextWindowOption: false,
    canFollowPrimary: false,
    followingPrimary: false,
    ...overrides,
  }
}

describe('resolveModelSaveOutcome', () => {
  test('保存并检测通过时直接关闭窗口并返回成功提示', () => {
    const slot = makeSlot()
    const check = { status: 'ok' as const, checkedAt: '2026-12-26T00:00:00.000Z', latencyMs: 180 }

    const immediate = resolveModelSaveOutcome({
      ok: true,
      slot,
      slots: [slot],
      check,
      appliedImmediately: true,
    })
    assert.deepEqual(immediate, {
      action: 'close',
      toastMessage: '已保存，模型可用',
    })

    const deferred = resolveModelSaveOutcome({
      ok: true,
      slot,
      slots: [slot],
      check,
      appliedImmediately: false,
    })
    assert.deepEqual(deferred, {
      action: 'close',
      toastMessage: '已保存，模型可用（将在空闲时生效）',
    })
  })

  test('保存后模型检测失败时不关闭窗口并透出具体失败原因', () => {
    const slot = makeSlot()
    const failedCheck = {
      status: 'error' as const,
      checkedAt: '2026-12-26T00:00:00.000Z',
      latencyMs: 240,
      message: 'HTTP 401: Invalid API key',
    }

    const withReason = resolveModelSaveOutcome({
      ok: true,
      slot,
      slots: [slot],
      check: failedCheck,
      appliedImmediately: true,
    })
    assert.deepEqual(withReason, {
      action: 'stay',
      check: failedCheck,
      toastMessage: '检测失败：HTTP 401: Invalid API key',
    })

    const withoutReason = resolveModelSaveOutcome({
      ok: true,
      slot,
      slots: [slot],
      check: { status: 'error', checkedAt: '2026-12-26T00:00:00.000Z', latencyMs: 90 },
      appliedImmediately: true,
    })
    assert.deepEqual(withoutReason, {
      action: 'stay',
      check: { status: 'error', checkedAt: '2026-12-26T00:00:00.000Z', latencyMs: 90 },
      toastMessage: '配置已保存，但模型检测失败',
    })
  })

  test('保存接口报错时不关闭窗口并展示错误原因', () => {
    const failed = resolveModelSaveOutcome({
      ok: false,
      error: 'models.json 格式损坏，无法同步模型配置',
    })
    assert.deepEqual(failed, {
      action: 'stay',
      formError: 'models.json 格式损坏，无法同步模型配置',
    })

    const blank = resolveModelSaveOutcome({
      ok: false,
      error: '   ',
    })
    assert.deepEqual(blank, {
      action: 'stay',
      formError: '保存配置失败',
    })
  })
})
