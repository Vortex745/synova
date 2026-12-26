import assert from 'node:assert/strict'
import { property, string, assert as fcAssert } from 'fast-check'
import { test } from 'vitest'
import {
  DEFAULT_THINKING_TIER,
  SDK_LEVEL_BY_TIER,
  THINKING_LEVELS,
  THINKING_TIERS,
  parseThinkingTier,
  tierForLegacyLevel,
  tierForSdkLevel,
} from '../../shared/protocol.ts'

// 已修 bug 的回归属性（2026-11-08）：旧键 thinking.level 的 'high' 与新档位 'high' 同名，
// 迁移必须走独立映射：旧 high/xhigh/max → max，旧 medium → high，off/minimal/low → low。
// 同时断言产品三档与 SDK 档位的往返映射是恒等，否则档位会在重启后漂移。

test('产品三档 ↔ SDK 档位往返恒等（迁移与状态回报不漂移）', () => {
  for (const tier of THINKING_TIERS) {
    assert.equal(tierForSdkLevel(SDK_LEVEL_BY_TIER[tier]), tier, `${tier} 往返后必须还是 ${tier}`)
  }
})

test('SDK 任意档位都收敛到合法产品档位', () => {
  for (const level of THINKING_LEVELS) {
    assert.ok((THINKING_TIERS as readonly string[]).includes(tierForSdkLevel(level)))
  }
})

test('旧键迁移表覆盖全部 SDK 档位且不把旧 high 误读成新 high', () => {
  assert.equal(tierForLegacyLevel('off'), 'low')
  assert.equal(tierForLegacyLevel('minimal'), 'low')
  assert.equal(tierForLegacyLevel('low'), 'low')
  assert.equal(tierForLegacyLevel('medium'), 'high')
  assert.equal(tierForLegacyLevel('high'), 'max')
  assert.equal(tierForLegacyLevel('xhigh'), 'max')
  assert.equal(tierForLegacyLevel('max'), 'max')
  assert.equal(tierForLegacyLevel(undefined), undefined)
})

test('parseThinkingTier 只接受产品三档，其余输入回落默认值', () => {
  for (const tier of THINKING_TIERS) assert.equal(parseThinkingTier(tier), tier)
  assert.equal(parseThinkingTier(undefined), DEFAULT_THINKING_TIER)
  fcAssert(
    property(string({ maxLength: 30 }), (input) => {
      const parsed = parseThinkingTier(input)
      assert.ok((THINKING_TIERS as readonly string[]).includes(parsed))
      if (!(THINKING_TIERS as readonly string[]).includes(input)) {
        assert.equal(parsed, DEFAULT_THINKING_TIER)
      }
    }),
    { numRuns: 300 }
  )
})
