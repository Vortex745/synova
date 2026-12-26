import assert from 'node:assert/strict'
import { property, constantFrom, integer, string, assert as fcAssert } from 'fast-check'
import { test } from 'vitest'
import { createTestDb } from '../db/test-db.ts'
import { ensureAdminSeed, signToken, verifyJwt } from './auth.ts'

// 不变量：token 只有持有 admin.jwtSecret 才能伪造；解析层对任意畸形输入都返回 false 而不抛错。
// 这不是重复实现签名逻辑，而是断言「任何未经签名的字节都过不了门」。

const db = createTestDb()
ensureAdminSeed(db)

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function mutate(token: string, index: number, replacement: string): string {
  return token.slice(0, index) + replacement + token.slice(index + 1)
}

test('verifyJwt: 合法 token 通过，过期 token 拒绝', () => {
  const valid = signToken(db, 'admin', 3600)
  assert.equal(verifyJwt(db, valid), true)
  const expired = signToken(db, 'admin', -1)
  assert.equal(verifyJwt(db, expired), false)
})

test('verifyJwt: 任意字符串输入都只返回布尔值，不抛错', () => {
  fcAssert(
    property(string({ maxLength: 200 }), (input) => {
      assert.equal(typeof verifyJwt(db, input), 'boolean')
    }),
    { numRuns: 300 }
  )
})

test('verifyJwt: 头或载荷的任意单字符改动都被拒绝', () => {
  const valid = signToken(db, 'admin', 3600)
  const [header, payload] = valid.split('.')
  // 签名段末尾的 base64url 填充位存在同字节等价编码，不属于篡改；只断言被签名内容的改动
  const signedLength = header.length + 1 + payload.length
  fcAssert(
    property(integer({ min: 0, max: signedLength - 1 }), constantFrom(...B64URL.split('')), (index, replacement) => {
      const mutated = mutate(valid, index, replacement)
      if (mutated === valid) return
      assert.equal(verifyJwt(db, mutated), false, `位置 ${index} 改成 ${replacement} 后必须拒绝`)
    }),
    { numRuns: 300 }
  )
})

test('verifyJwt: 拼接/截断/alg=none 都不通过', () => {
  const valid = signToken(db, 'admin', 3600)
  const [header, payload, signature] = valid.split('.')
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  assert.equal(verifyJwt(db, `${noneHeader}.${payload}.${signature}`), false)
  assert.equal(verifyJwt(db, valid.split('.').slice(0, 2).join('.')), false)
  assert.equal(verifyJwt(db, `${valid}.extra`), false)
  assert.equal(verifyJwt(db, `${header}.${payload}.`), false)
  // 两枚合法 token 交叉拼装（载荷来自不同会话）也必须拒绝
  const other = signToken(db, 'someone-else', 3600)
  const [, otherPayload] = other.split('.')
  assert.equal(verifyJwt(db, `${header}.${otherPayload}.${signature}`), false)
})
