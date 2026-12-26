import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import type { ChatChunkEvent, ChatNoticeEvent } from '../../shared/protocol.ts'
import type { UiNode } from '../../shared/ui-blocks.ts'
import { evaluateUiScope, executeUiAction, resolveUiProp } from '../../shared/ui-expr.ts'
import { createRouter } from './router.ts'
import { compileMessageUiBlocks } from './ui-compiler.ts'

async function makeFakeRouter(options?: { uiBlocksEnabled?: boolean }) {
  const chunks: ChatChunkEvent[] = []
  const notices: ChatNoticeEvent[] = []
  const dir = mkdtempSync(join(tmpdir(), 'ui-blocks-router-'))
  const router = await createRouter({
    mode: 'fake',
    cwd: dir,
    agentDir: dir,
    uiBlocksEnabled: options?.uiBlocksEnabled,
    onChunk: (event) => chunks.push(event),
    onNotice: (event) => notices.push(event),
  })
  return { router, chunks, notices }
}

function untilDone(chunks: ChatChunkEvent[], messageId: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (chunks.some((c) => c.messageId === messageId && c.done)) resolve()
      else setTimeout(check, 5)
    }
    check()
  })
}

function replyOf(chunks: ChatChunkEvent[], messageId: string): string {
  return chunks
    .filter((c) => c.messageId === messageId)
    .map((c) => c.delta)
    .join('')
}

function findNode(node: UiNode, predicate: (n: UiNode) => boolean): UiNode | null {
  if (predicate(node)) return node
  if (node.type === 'Stack' || node.type === 'Grid' || node.type === 'Card') {
    for (const child of node.children ?? []) {
      const hit = findNode(child, predicate)
      if (hit) return hit
    }
  } else if (node.type === 'Conditional') {
    if (node.consequent) {
      const hit = findNode(node.consequent, predicate)
      if (hit) return hit
    }
    if (node.alternate) {
      const hit = findNode(node.alternate, predicate)
      if (hit) return hit
    }
  } else if (node.type === 'Repeat') {
    return findNode(node.template, predicate)
  }
  return null
}

test('fake mode answers 界面演示 with a stateful interactive ui block whose actions recompute props', async () => {
  const { router, chunks } = await makeFakeRouter()
  const id = await router.send('界面演示')
  await untilDone(chunks, id)
  const reply = replyOf(chunks, id)
  assert.ok(reply.includes('```ui'), 'reply carries a ui fence')
  const results = compileMessageUiBlocks(reply)
  assert.equal(results.length, 1)
  const ready = results[0]!
  assert.equal(ready.status, 'ready', ready.status === 'error' ? ready.error : '')
  if (ready.status === 'ready') {
    assert.equal(ready.tree.type, 'Stack')
    assert.ok(ready.state && ready.state.length > 0, 'demo declares reactive state')
    assert.ok(ready.derived && ready.derived.length > 0, 'demo declares derived values')

    const initScope = evaluateUiScope(ready.state, undefined, ready.derived)
    const slider = findNode(ready.tree, (n) => n.type === 'Slider' && n.props.id === 'weekly-target')
    assert.ok(slider && slider.type === 'Slider' && slider.props.onChange)

    const updates = executeUiAction(slider.props.onChange, initScope, 50)
    assert.equal(updates.target, 50)
    const nextScope = evaluateUiScope(ready.state, updates, ready.derived)

    const chart = findNode(ready.tree, (n) => n.type === 'BarChart')
    assert.ok(chart && chart.type === 'BarChart')
    const data = resolveUiProp(chart.props.data, nextScope) as Array<{ label: string; value: number }>
    assert.deepEqual(data, [
      { label: '周一', value: 10 },
      { label: '周三', value: 15 },
      { label: '周六', value: 25 },
    ])

    const callout = findNode(ready.tree, (n) => n.type === 'Callout')
    assert.ok(callout && callout.type === 'Callout')
    assert.equal(resolveUiProp(callout.props.tone, initScope), 'ok')
    assert.equal(resolveUiProp(callout.props.tone, nextScope), 'warn')
  }
  router.dispose()
})

test('fake mode answers 界面错误 with an invalid ui block for fallback checks', async () => {
  const { router, chunks } = await makeFakeRouter()
  const id = await router.send('界面错误')
  await untilDone(chunks, id)
  const results = compileMessageUiBlocks(replyOf(chunks, id))
  assert.equal(results.length, 1)
  assert.equal(results[0]!.status, 'error')
  router.dispose()
})

test('system prompt includes a valid ui block example unless uiBlocksEnabled is false', async () => {
  const enabled = await makeFakeRouter()
  const prompt = enabled.router.getSystemPrompt()
  assert.ok(prompt.includes('受控 UI 块'))
  assert.ok(prompt.includes('Slider'))
  const examples = compileMessageUiBlocks(prompt)
  assert.equal(examples.length, 1, 'system prompt embeds exactly one ```ui example')
  assert.equal(examples[0]!.status, 'ready', examples[0]!.status === 'error' ? examples[0]!.error : '')
  enabled.router.dispose()

  const disabled = await makeFakeRouter({ uiBlocksEnabled: false })
  assert.ok(!disabled.router.getSystemPrompt().includes('受控 UI 块'))
  assert.ok(!disabled.router.getSystemPrompt().includes('Stack'))
  disabled.router.dispose()
})
