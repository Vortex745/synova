import {
  createContext,
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  attachStreamSpan,
  getStreamReplayVersion,
  getStreamTuning,
  hasActiveStreams,
  hasStream,
  isStreamIdle,
  releaseStream,
  segmentStreamUnits,
  setStreamArrived,
  splitGraphemes,
  startStreamReplay,
  subscribeStream,
  subscribeStreamActivity,
  subscribeStreamReplay,
  subscribeStreamTuning,
  surfaceConfig,
  wordGroupRanges,
  type StreamConfig,
  type StreamSurface,
  type StreamUnit,
} from '@/lib/stream-text'

export function useSurfaceConfig(surface: StreamSurface): StreamConfig {
  const tuning = useSyncExternalStore(subscribeStreamTuning, getStreamTuning, getStreamTuning)
  return surfaceConfig(surface, tuning)
}

export function useStreamIdle(streamId: string): boolean {
  const subscribe = useCallback((listener: () => void) => subscribeStream(streamId, listener), [streamId])
  return useSyncExternalStore(
    subscribe,
    () => isStreamIdle(streamId),
    () => true
  )
}

export function useStreamActivity(): boolean {
  return useSyncExternalStore(subscribeStreamActivity, hasActiveStreams, () => false)
}

export function useStreamReplayVersion(): number {
  return useSyncExternalStore(subscribeStreamReplay, getStreamReplayVersion, () => 0)
}

export function useStreamVisual(
  streamId: string,
  contentLength: number,
  streaming: boolean,
  primary: StreamConfig,
  replayable = false
): boolean {
  const idle = useStreamIdle(streamId)
  const replayVersion = useStreamReplayVersion()
  const lastReplay = useRef(replayVersion)

  useLayoutEffect(() => {
    return () => releaseStream(streamId)
  }, [streamId])

  useLayoutEffect(() => {
    if (!streaming && !hasStream(streamId)) return
    setStreamArrived(streamId, contentLength, !streaming, primary)
  }, [streamId, contentLength, streaming, primary])

  useLayoutEffect(() => {
    if (replayVersion === lastReplay.current) return
    lastReplay.current = replayVersion
    if (!replayable || streaming || contentLength === 0) return
    startStreamReplay(streamId, contentLength, primary)
  }, [replayVersion, replayable, streaming, contentLength, streamId, primary])

  return streaming || !idle
}

export interface StreamBlockContextValue {
  streamId: string
  active: boolean
  host: HTMLElement | null
  blockIndex: number
  blockBase: number
  config: StreamConfig
  codeConfig: StreamConfig
  blockContent: string
}

export const StreamBlockContext = createContext<StreamBlockContextValue | null>(null)

type SpanNode = { properties?: Record<string, unknown> } | undefined

interface StreamSpanProps {
  node?: SpanNode
  children?: ReactNode
}

function StreamSpanInner({ node, children }: StreamSpanProps) {
  const block = useContext(StreamBlockContext)
  const properties = node?.properties ?? {}
  if (properties['data-stream-word'] !== undefined) {
    return (
      <span data-stream-word="" style={{ whiteSpace: 'nowrap' }}>
        {children}
      </span>
    )
  }
  if (!block || !block.active) return <span>{children}</span>
  const relOff = Number(properties['data-stream-off'])
  const relEnd = Number(properties['data-stream-end'])
  const rawUnit = properties['data-stream-unit']
  const unit = typeof rawUnit === 'string' ? rawUnit : typeof rawUnit === 'number' ? String(rawUnit) : ''
  if (!Number.isFinite(relOff) || !Number.isFinite(relEnd) || !unit) return <span>{children}</span>
  const off = block.blockBase + relOff
  const end = block.blockBase + relEnd
  const key = `${block.blockIndex}:${unit}`
  return (
    <RegisteredSpan streamId={block.streamId} unitKey={key} off={off} end={end} config={block.config} host={block.host}>
      {children}
    </RegisteredSpan>
  )
}

function sameStreamSpan(prev: StreamSpanProps, next: StreamSpanProps): boolean {
  if (prev.children !== next.children) return false
  const a = prev.node?.properties ?? {}
  const b = next.node?.properties ?? {}
  return (
    a['data-stream-word'] === b['data-stream-word'] &&
    a['data-stream-off'] === b['data-stream-off'] &&
    a['data-stream-end'] === b['data-stream-end'] &&
    a['data-stream-unit'] === b['data-stream-unit']
  )
}

export const StreamSpan = memo(StreamSpanInner, sameStreamSpan)

interface RegisteredSpanProps {
  streamId: string
  unitKey: string
  off: number
  end: number
  config: StreamConfig
  host: HTMLElement | null
  className?: string
  children: ReactNode
}

function RegisteredSpanInner({ streamId, unitKey, off, end, config, host, className, children }: RegisteredSpanProps) {
  const ref = useCallback(
    (el: HTMLSpanElement | null) => {
      if (!el) return
      return attachStreamSpan(streamId, el, { key: unitKey, off, end, config, host })
    },
    [streamId, unitKey, off, end, config, host]
  )
  return (
    <span ref={ref} data-stream-span="" className={className}>
      {children}
    </span>
  )
}

function sameRegistered(prev: RegisteredSpanProps, next: RegisteredSpanProps): boolean {
  return (
    prev.streamId === next.streamId &&
    prev.unitKey === next.unitKey &&
    prev.off === next.off &&
    prev.end === next.end &&
    prev.config === next.config &&
    prev.host === next.host &&
    prev.className === next.className &&
    prev.children === next.children
  )
}

export const RegisteredSpan = memo(RegisteredSpanInner, sameRegistered)

function isLetterLevel(effect: StreamConfig['effect'], unit: StreamUnit): boolean {
  return effect === 'soft-edge' || effect === 'decode' || effect === 'pixel-trail' || unit === 'letter'
}

export interface StreamingPlainTextProps {
  text: string
  streamId: string
  streaming: boolean
  surface?: StreamSurface
  className?: string
}

// 纯文本流式（思考正文）：按段落切字素/单位，span 注册进节拍器，静止后回到普通文本。
export function StreamingPlainText({
  text,
  streamId,
  streaming,
  surface = 'thinking',
  className,
}: StreamingPlainTextProps) {
  const config = useSurfaceConfig(surface)
  const active = useStreamVisual(streamId, text.length, streaming, config)
  if (!active) return <span className={className}>{text}</span>
  const graphemes = splitGraphemes(text)
  const chars = graphemes.map((part) => ({ value: part.value, off: part.index }))
  const units = segmentStreamUnits(chars, config.unit)
  const unitEnds = units.map((range) => chars[range.end - 1]!.off)
  const unitOfChar: number[] = []
  for (let u = 0; u < units.length; u++) {
    const range = units[u]!
    for (let i = range.start; i < range.end; i++) unitOfChar[i] = u
  }
  const nodes: ReactNode[] = []
  if (isLetterLevel(config.effect, config.unit)) {
    const groups = wordGroupRanges(chars)
    const groupOfChar = new Map<number, number>()
    for (let g = 0; g < groups.length; g++) {
      const range = groups[g]!
      for (let i = range.start; i < range.end; i++) groupOfChar.set(i, g)
    }
    let i = 0
    while (i < chars.length) {
      const group = groupOfChar.get(i)
      if (group === undefined) {
        const unit = unitOfChar[i]!
        nodes.push(
          <RegisteredSpan
            key={`c${i}`}
            streamId={streamId}
            unitKey={`u${unit}`}
            off={chars[i]!.off}
            end={unitEnds[unit]!}
            config={config}
            host={null}
          >
            {chars[i]!.value}
          </RegisteredSpan>
        )
        i += 1
        continue
      }
      const range = groups[group]!
      const groupNodes: ReactNode[] = []
      for (let j = range.start; j < range.end; j++) {
        const unit = unitOfChar[j]!
        groupNodes.push(
          <RegisteredSpan
            key={`c${j}`}
            streamId={streamId}
            unitKey={`u${unit}`}
            off={chars[j]!.off}
            end={unitEnds[unit]!}
            config={config}
            host={null}
          >
            {chars[j]!.value}
          </RegisteredSpan>
        )
      }
      nodes.push(
        <span key={`w${i}`} data-stream-word="" style={{ whiteSpace: 'nowrap' }}>
          {groupNodes}
        </span>
      )
      i = range.end
    }
  } else {
    for (let u = 0; u < units.length; u++) {
      const range = units[u]!
      const value = chars
        .slice(range.start, range.end)
        .map((char) => char.value)
        .join('')
      nodes.push(
        <RegisteredSpan
          key={`u${u}`}
          streamId={streamId}
          unitKey={`u${u}`}
          off={chars[range.start]!.off}
          end={unitEnds[u]!}
          config={config}
          host={null}
        >
          {value}
        </RegisteredSpan>
      )
    }
  }
  return <span className={className}>{nodes}</span>
}
