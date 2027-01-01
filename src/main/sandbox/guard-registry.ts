import { resolve } from 'node:path'
import type { SandboxMode } from '../../shared/protocol.ts'
import type { ApprovalRequester } from './approval-broker.ts'

export interface WorkerGuardBinding {
  taskId: string
  taskTitle: string
  taskDir: string
  agentDir?: string
  vaultDir?: string
  getSandboxMode: () => SandboxMode
  requestApproval?: ApprovalRequester
  signal?: AbortSignal
}

const REGISTRY_KEY = Symbol.for('synova.sandbox.workerGuardRegistry')

type GuardRegistryMap = Map<string, WorkerGuardBinding>

function getRegistryMap(): GuardRegistryMap {
  const holder = globalThis as Record<symbol, unknown>
  let map = holder[REGISTRY_KEY] as GuardRegistryMap | undefined
  if (!map) {
    map = new Map<string, WorkerGuardBinding>()
    holder[REGISTRY_KEY] = map
  }
  return map
}

function normalizeKey(dir: string): string {
  const abs = resolve(dir)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function registerWorkerGuardBinding(binding: WorkerGuardBinding): () => void {
  const map = getRegistryMap()
  const key = normalizeKey(binding.taskDir)
  map.set(key, binding)
  return () => {
    if (map.get(key) === binding) {
      map.delete(key)
    }
  }
}

export function lookupWorkerGuardBinding(cwd: string): WorkerGuardBinding | undefined {
  const map = getRegistryMap()
  const target = normalizeKey(cwd)
  const exact = map.get(target)
  if (exact) return exact
  for (const [key, binding] of map.entries()) {
    const sep = process.platform === 'win32' ? '\\' : '/'
    if (target.startsWith(`${key}${sep}`)) return binding
  }
  return undefined
}
