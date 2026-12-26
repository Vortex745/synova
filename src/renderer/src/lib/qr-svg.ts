// 标准 ISO/IEC 18004 QR Code 编码器（Byte 模式，ECC-L，支持 Version 1-10，最多 271 字节 UTF-8），
// 零第三方依赖，用于在设置弹窗内直接绘制可扫码的高清 SVG 微信登录二维码。

interface QrVersionSpec {
  version: number
  size: number
  dataBytes: number
  ecPerBlock: number
  blocks: ReadonlyArray<{ count: number; dataCodewords: number }>
  align: readonly number[]
}

const QR_VERSIONS_L: readonly QrVersionSpec[] = [
  { version: 1, size: 21, dataBytes: 19, ecPerBlock: 7, blocks: [{ count: 1, dataCodewords: 19 }], align: [] },
  { version: 2, size: 25, dataBytes: 34, ecPerBlock: 10, blocks: [{ count: 1, dataCodewords: 34 }], align: [6, 18] },
  { version: 3, size: 29, dataBytes: 55, ecPerBlock: 15, blocks: [{ count: 1, dataCodewords: 55 }], align: [6, 22] },
  { version: 4, size: 33, dataBytes: 80, ecPerBlock: 20, blocks: [{ count: 1, dataCodewords: 80 }], align: [6, 26] },
  { version: 5, size: 37, dataBytes: 108, ecPerBlock: 26, blocks: [{ count: 1, dataCodewords: 108 }], align: [6, 30] },
  { version: 6, size: 41, dataBytes: 136, ecPerBlock: 18, blocks: [{ count: 2, dataCodewords: 68 }], align: [6, 34] },
  {
    version: 7,
    size: 45,
    dataBytes: 156,
    ecPerBlock: 20,
    blocks: [{ count: 2, dataCodewords: 78 }],
    align: [6, 22, 38],
  },
  {
    version: 8,
    size: 49,
    dataBytes: 194,
    ecPerBlock: 24,
    blocks: [{ count: 2, dataCodewords: 97 }],
    align: [6, 24, 42],
  },
  {
    version: 9,
    size: 53,
    dataBytes: 232,
    ecPerBlock: 30,
    blocks: [{ count: 2, dataCodewords: 116 }],
    align: [6, 26, 46],
  },
  {
    version: 10,
    size: 57,
    dataBytes: 274,
    ecPerBlock: 18,
    blocks: [
      { count: 2, dataCodewords: 68 },
      { count: 2, dataCodewords: 69 },
    ],
    align: [6, 28, 50],
  },
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]!
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]!
      next[j + 1] ^= gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen)
  const rem = new Uint8Array(ecLen)
  for (const byte of data) {
    const factor = byte ^ rem[0]!
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) {
        rem[i] ^= gfMul(gen[i + 1]!, factor)
      }
    }
  }
  return rem
}

function encodeFormatBits(mask: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | (mask & 0b111)
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function encodeVersionBits(version: number): number {
  let rem = version << 12
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12)
  }
  return (version << 12) | rem
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

export interface QrMatrix {
  version: number
  size: number
  modules: boolean[][]
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const spec = QR_VERSIONS_L.find((v) => {
    const countBits = v.version >= 10 ? 16 : 8
    const capacityBits = v.dataBytes * 8
    return 4 + countBits + bytes.length * 8 <= capacityBits
  })
  if (!spec) {
    throw new Error('二维码内容过长（超过 271 字节）')
  }

  // 1. 构造数据码字（Byte mode 0100 + 长度 + UTF-8 字节 + 终止符 + 0xEC/0x11 交替填充）
  const bits: number[] = []
  const pushBits = (val: number, count: number): void => {
    for (let i = count - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version >= 10 ? 16 : 8)
  for (const b of bytes) pushBits(b, 8)
  const capacityBits = spec.dataBytes * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  pushBits(0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)
  const padBytes = [0xec, 0x11]
  let padIdx = 0
  while (bits.length < capacityBits) {
    pushBits(padBytes[padIdx % 2]!, 8)
    padIdx += 1
  }

  const dataCodewords = new Uint8Array(spec.dataBytes)
  for (let i = 0; i < spec.dataBytes; i++) {
    let val = 0
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b]!
    dataCodewords[i] = val
  }

  // 2. 分块 Reed-Solomon 纠错并交错输出最终码字流
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (const group of spec.blocks) {
    for (let i = 0; i < group.count; i++) {
      const slice = dataCodewords.slice(offset, offset + group.dataCodewords)
      offset += group.dataCodewords
      dataBlocks.push(slice)
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock))
    }
  }
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length))
  const finalCodewords: number[] = []
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) finalCodewords.push(block[i]!)
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) finalCodewords.push(block[i]!)
  }

  // 3. 放置固定功能图形
  const size = spec.size
  const isFunc = Array.from({ length: size }, () => Array.from({ length: size }, () => false))
  const grid = Array.from({ length: size }, () => Array.from({ length: size }, () => false))

  const setFunc = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    isFunc[r]![c] = true
    grid[r]![c] = dark
  }

  const drawFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr
        const c = left + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunc(r, c, inOuter && (onBorder || inCore))
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // 对齐图形
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      const overlapsFinder = (ar <= 8 && ac <= 8) || (ar <= 8 && ac >= size - 9) || (ar >= size - 9 && ac <= 8)
      if (overlapsFinder) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFunc(ar + dr, ac + dc, dist === 2 || dist === 0)
        }
      }
    }
  }

  // 预留格式信息位与暗模块
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false)
      setFunc(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false)
    setFunc(size - 1 - i, 8, false)
  }
  setFunc(size - 8, 8, true)

  if (spec.version >= 7) {
    const vBits = encodeVersionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >> i) & 1) === 1
      const a = Math.floor(i / 3)
      const b = size - 11 + (i % 3)
      setFunc(a, b, dark)
      setFunc(b, a, dark)
    }
  }

  // 4. 蛇形填入数据比特
  let bitIdx = 0
  const totalBits = finalCodewords.length * 8
  let upward = true
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc
        if (isFunc[r]![c]) continue
        let dark = false
        if (bitIdx < totalBits) {
          const byte = finalCodewords[bitIdx >> 3]!
          dark = ((byte >> (7 - (bitIdx & 7))) & 1) === 1
        }
        grid[r]![c] = dark
        bitIdx += 1
      }
    }
    upward = !upward
  }

  // 5. 应用最优掩码（选惩罚分最低）并写入格式信息
  const applyMask = (mask: number): boolean[][] => {
    const out = grid.map((row, r) =>
      row.map((val, c) => (isFunc[r]![c] ? val : maskPredicate(mask, r, c) ? !val : val))
    )
    const fmt = encodeFormatBits(mask)
    for (let i = 0; i <= 5; i++) out[8]![i] = ((fmt >> (14 - i)) & 1) === 1
    out[8]![7] = ((fmt >> 8) & 1) === 1
    out[8]![8] = ((fmt >> 7) & 1) === 1
    out[7]![8] = ((fmt >> 6) & 1) === 1
    for (let i = 0; i <= 5; i++) out[5 - i]![8] = ((fmt >> (5 - i)) & 1) === 1
    for (let i = 0; i < 8; i++) out[8]![size - 8 + i] = ((fmt >> (7 - i)) & 1) === 1
    for (let i = 0; i < 7; i++) out[size - 1 - i]![8] = ((fmt >> (14 - i)) & 1) === 1
    return out
  }

  const penaltyOf = (m: boolean[][]): number => {
    let score = 0
    for (let r = 0; r < size; r++) {
      let run = 1
      for (let c = 1; c < size; c++) {
        if (m[r]![c] === m[r]![c - 1]) run += 1
        else {
          if (run >= 5) score += run - 2
          run = 1
        }
      }
      if (run >= 5) score += run - 2
    }
    for (let c = 0; c < size; c++) {
      let run = 1
      for (let r = 1; r < size; r++) {
        if (m[r]![c] === m[r - 1]![c]) run += 1
        else {
          if (run >= 5) score += run - 2
          run = 1
        }
      }
      if (run >= 5) score += run - 2
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = m[r]![c]
        if (v === m[r]![c + 1] && v === m[r + 1]![c] && v === m[r + 1]![c + 1]) score += 3
      }
    }
    return score
  }

  let bestModules = applyMask(0)
  let bestScore = penaltyOf(bestModules)
  for (let mask = 1; mask < 8; mask++) {
    const candidate = applyMask(mask)
    const score = penaltyOf(candidate)
    if (score < bestScore) {
      bestModules = candidate
      bestScore = score
    }
  }
  return { version: spec.version, size, modules: bestModules }
}

export function renderQrSvgPath(matrix: QrMatrix, quietZone = 4): { viewBox: string; pathData: string } {
  const total = matrix.size + quietZone * 2
  const parts: string[] = []
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.modules[r]![c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
      }
    }
  }
  return {
    viewBox: `0 0 ${total} ${total}`,
    pathData: parts.join(''),
  }
}
