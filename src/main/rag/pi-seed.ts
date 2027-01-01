import { eq } from 'drizzle-orm'
import type { AppDb } from '../db/client.ts'
import { settings } from '../db/schema.ts'
import { MODEL_LLM } from './config.ts'

// 零密钥磁盘设计：不再向 agentDir/models.json 写明文配置或 API Key；
// 仅保证默认 router.model 指向内置模型引用，实际 provider 与密钥由主进程从集中 Vault 内存注入。
export function ensurePiProviderSeed(db: AppDb, _agentDir?: string): void {
  const row = db.select({ value: settings.value }).from(settings).where(eq(settings.key, 'router.model')).get()
  if (!row) {
    db.insert(settings)
      .values({ key: 'router.model', value: `siliconflow/${MODEL_LLM}` })
      .run()
  }
}
