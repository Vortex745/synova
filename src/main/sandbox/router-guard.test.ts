import { describe, expect, it } from 'vitest'
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from '@earendil-works/pi-coding-agent'
import { createRouter } from '../chat/router.ts'
import { bindSandboxGuard } from './extension.ts'

describe('router readonly sandbox lock', () => {
  it('blocks write/delete commands on router-readonly guard regardless of worker sandbox mode', async () => {
    let handler: ((event: ToolCallEvent) => Promise<ToolCallEventResult | undefined>) | undefined
    const fakePi = {
      on: (event: string, fn: (e: ToolCallEvent) => Promise<ToolCallEventResult | undefined>) => {
        if (event === 'tool_call') handler = fn
      },
    } as unknown as ExtensionAPI

    bindSandboxGuard(fakePi, {
      profile: 'router-readonly',
      cwd: process.cwd(),
      getSandboxMode: () => 'full-access',
    })

    expect(handler).toBeDefined()
    const blocked = await handler!({
      type: 'tool_call',
      toolCallId: 'c1',
      toolName: 'bash',
      input: { command: 'rm -rf temp.txt' },
    } as ToolCallEvent)
    expect(blocked?.block).toBe(true)

    const allowed = await handler!({
      type: 'tool_call',
      toolCallId: 'c2',
      toolName: 'bash',
      input: { command: 'echo PI-BASH-OK-$((41+1))' },
    } as ToolCallEvent)
    expect(allowed).toBeUndefined()
  })

  it('keeps router read-only bash probe working end-to-end', async () => {
    const chunks: string[] = []
    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const router = await createRouter({
      mode: 'fake',
      onChunk: (e) => {
        if (e.delta) chunks.push(e.delta)
        if (e.done) resolveDone()
      },
      onNotice: () => {},
    })
    try {
      await router.send('请跑命令验证')
      await donePromise
      expect(chunks.join('')).toContain('PI-BASH-OK-42')
    } finally {
      router.dispose()
    }
  })
})
