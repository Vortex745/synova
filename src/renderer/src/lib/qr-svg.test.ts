import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { encodeQrMatrix, renderQrSvgPath } from './qr-svg.ts'

describe('qr-svg pure encoder', () => {
  it('encodes WeChat login URLs into valid QR matrices with finder patterns and SVG paths', () => {
    const url = 'https://liteapp.weixin.qq.com/q/7SDNorgs1234567890abcdef'
    const matrix = encodeQrMatrix(url)
    assert.ok(matrix.version >= 3 && matrix.version <= 10)
    assert.equal(matrix.size, 17 + matrix.version * 4)
    assert.equal(matrix.modules.length, matrix.size)

    // 左上、右上、左下三个 7×7 定位探测图形中心 3×3 必须全暗
    for (const [top, left] of [
      [0, 0],
      [0, matrix.size - 7],
      [matrix.size - 7, 0],
    ]) {
      assert.equal(matrix.modules[top]![left], true)
      assert.equal(matrix.modules[top + 3]![left + 3], true)
      assert.equal(matrix.modules[top + 1]![left + 1], false)
    }

    const svg = renderQrSvgPath(matrix)
    assert.equal(svg.viewBox, `0 0 ${matrix.size + 8} ${matrix.size + 8}`)
    assert.ok(svg.pathData.startsWith('M'))
  })
})
