// 向量存储与相似度：入库前统一归一化，检索时只用点积，省掉每次查询的模长计算

export function normalize(vec: number[]): Float32Array {
  const out = new Float32Array(vec.length)
  let norm = 0
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i]
  norm = Math.sqrt(norm)
  if (norm === 0) return out
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm
  return out
}

export function toBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

// sqlite 返回的 BLOB 字节偏移不保证 4 字节对齐，先复制到新 ArrayBuffer 再转 Float32Array
export function fromBuffer(buf: Uint8Array, dim: number): Float32Array {
  const out = new Float32Array(dim)
  new Uint8Array(out.buffer).set(buf.subarray(0, Math.min(buf.byteLength, out.byteLength)))
  return out
}

export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}
