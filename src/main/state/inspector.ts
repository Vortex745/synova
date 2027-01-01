import type { InspectionEvent } from 'xstate'
import { createLogger, type AppLogger } from '../logger.ts'

export interface StateTransitionRecord {
  timestamp: number
  actorId: string
  eventType: string
  fromState: string
  toState: string
}

export interface StateInspectorOptions {
  /** 是否开启 electron-log debug 输出，默认读取 process.env.SYNOVA_STATE_TRACE === '1' */
  traceEnabled?: boolean
  /** 每个 actor 在内存中保留的最近迁徙条数，默认 200 */
  maxRecordsPerActor?: number
  /** 注入自定义 logger 便于单测断言，默认 createLogger('state') */
  logger?: AppLogger
  now?: () => number
}

export interface StateInspector {
  /** 直接传给 createActor(machine, { inspect: inspector.inspect }) */
  inspect: (event: InspectionEvent) => void
  /** 查询指定 actor 最近 N 条状态迁徙记录 */
  getHistory: (actorId: string) => StateTransitionRecord[]
  /** 清除指定 actor 历史（在 actor stop 后调用，防止长驻进程内存积累） */
  clearActor: (actorId: string) => void
  /** 获取全部已记录 actorId */
  listActorIds: () => string[]
}

export function formatStateValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (typeof value !== 'object') return ''
  const entries = Object.entries(value)
  if (entries.length === 0) return ''
  return entries
    .map(([key, child]) => {
      if (typeof child === 'string') return `${key}=${child}`
      const formatted = formatStateValue(child)
      return formatted ? `${key}(${formatted})` : key
    })
    .join(',')
}

function readSnapshotValue(snapshot: unknown): string | null {
  if (typeof snapshot !== 'object' || snapshot === null) return null
  if (!('value' in snapshot)) return null
  return formatStateValue(snapshot.value)
}

function readActorId(actorRef: InspectionEvent['actorRef']): string {
  if ('id' in actorRef && typeof actorRef.id === 'string' && actorRef.id.length > 0) {
    return actorRef.id
  }
  return actorRef.sessionId
}

export function createStateInspector(options: StateInspectorOptions = {}): StateInspector {
  const maxRecords = Math.max(1, options.maxRecordsPerActor ?? 200)
  const logger = options.logger ?? createLogger('state')
  const now = options.now ?? Date.now
  const historyByActor = new Map<string, StateTransitionRecord[]>()
  const lastStateByActor = new Map<string, string>()

  const isTraceEnabled = (): boolean => options.traceEnabled ?? process.env.SYNOVA_STATE_TRACE === '1'

  const inspect = (event: InspectionEvent): void => {
    if (event.type !== '@xstate.snapshot') return
    const actorId = readActorId(event.actorRef)
    const toState = readSnapshotValue(event.snapshot)
    if (toState === null) return
    const fromState = lastStateByActor.get(actorId)
    lastStateByActor.set(actorId, toState)
    if (fromState === undefined || fromState === toState) return

    const record: StateTransitionRecord = {
      timestamp: now(),
      actorId,
      eventType: event.event.type,
      fromState,
      toState,
    }

    let list = historyByActor.get(actorId)
    if (!list) {
      list = []
      historyByActor.set(actorId, list)
    }
    list.push(record)
    if (list.length > maxRecords) {
      list.splice(0, list.length - maxRecords)
    }

    if (isTraceEnabled()) {
      logger.debug(`[${record.actorId}] ${record.fromState} -> ${record.toState} (${record.eventType})`)
    }
  }

  return {
    inspect,
    getHistory: (actorId) => [...(historyByActor.get(actorId) ?? [])],
    clearActor: (actorId) => {
      historyByActor.delete(actorId)
      lastStateByActor.delete(actorId)
    },
    listActorIds: () => [...historyByActor.keys()],
  }
}

let sharedInspector: StateInspector | null = null

export function getSharedStateInspector(): StateInspector {
  sharedInspector ??= createStateInspector()
  return sharedInspector
}
