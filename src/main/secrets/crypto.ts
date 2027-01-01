import * as electron from 'electron'

function getSafeStorage(): typeof electron.safeStorage | undefined {
  try {
    const ss = electron.safeStorage
    return ss && typeof ss.isEncryptionAvailable === 'function' ? ss : undefined
  } catch {
    return undefined
  }
}

export function encryptSecret(plain: string): string {
  if (!plain) return ''
  const ss = getSafeStorage()
  try {
    if (ss && ss.isEncryptionAvailable()) {
      return `enc:${ss.encryptString(plain).toString('base64')}`
    }
  } catch {
    // 无桌面密钥环环境（单测/无头）回退 base64 标记前缀
  }
  return `plain:${Buffer.from(plain, 'utf8').toString('base64')}`
}

export function decryptSecret(stored: string | undefined): string {
  if (!stored) return ''
  if (stored.startsWith('enc:')) {
    const ss = getSafeStorage()
    try {
      if (ss && ss.isEncryptionAvailable()) {
        return ss.decryptString(Buffer.from(stored.slice(4), 'base64'))
      }
    } catch {
      return ''
    }
    return ''
  }
  if (stored.startsWith('plain:')) {
    try {
      return Buffer.from(stored.slice(6), 'base64').toString('utf8')
    } catch {
      return ''
    }
  }
  return stored
}
