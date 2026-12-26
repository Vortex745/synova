import { createRoot } from 'react-dom/client'
import {
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs'
import {
  DEFAULT_STREAM_EFFECTS,
  STREAM_EFFECTS,
  getStreamTuning,
  requestStreamReplay,
  resetStreamEffect,
  selectStreamEffect,
  setStreamUnit,
  subscribeStreamTuning,
  updateStreamValue,
  type StreamEffect,
  type StreamUnit,
  type StreamValues,
} from '@/lib/stream-text'

// Dev-only 流式调参面板：写入同一份 tuning，改值/切效果/切单位都会重放最近一条回答；上线前移除。
const EFFECT_LABELS: Record<StreamEffect, string> = {
  'soft-edge': 'Soft edge',
  decode: 'Decode',
  'pixel-trail': 'Pixel trail',
  'blur-in': 'Blur in',
  rise: 'Rise',
}

const UNIT_LABELS: Record<StreamUnit, string> = {
  letter: 'Letter',
  word: 'Word',
  phrase: 'Phrase',
}

interface RowDef {
  field: keyof StreamValues
  label: string
  min: number
  max: number
  step: number
  defaultValue: number
  unit: string
  format: (value: number) => string
}

function numberText(value: number): string {
  return Number(value.toFixed(2)).toString()
}

function rowsFor(effect: StreamEffect): RowDef[] {
  const values = DEFAULT_STREAM_EFFECTS[effect].values
  const row = (
    field: keyof StreamValues,
    label: string,
    min: number,
    max: number,
    step: number,
    unit: string,
    format: (value: number) => string = numberText
  ): RowDef => ({ field, label, min, max, step, defaultValue: values[field], unit, format })
  const speed = row('speed', 'Speed', 20, 300, 5, ' chars/s', (v) => String(Math.round(v)))
  if (effect === 'soft-edge') {
    return [
      row('edge', 'Edge', 2, 40, 1, ' letters', (v) => String(Math.round(v))),
      row('tint', 'Tint', 0, 100, 1, '%', (v) => String(Math.round(v))),
      row('colours', 'Colours', 0, 240, 1, '°', (v) => String(Math.round(v))),
      speed,
    ]
  }
  if (effect === 'decode') {
    return [
      row('tail', 'Tail', 2, 30, 1, ' letters', (v) => String(Math.round(v))),
      row('flicker', 'Flicker', 20, 200, 5, 'ms', (v) => String(Math.round(v))),
      row('strength', 'Strength', 10, 100, 1, '%', (v) => String(Math.round(v))),
      speed,
    ]
  }
  if (effect === 'pixel-trail') {
    return [
      row('width', 'Width', 1, 12, 1, ' letters', (v) => String(Math.round(v))),
      row('pixel', 'Pixel', 1, 5, 0.5, 'px'),
      row('tone', 'Tone', 10, 100, 1, '%', (v) => String(Math.round(v))),
      row('particles', 'Particles', 0, 8, 1, ' each', (v) => String(Math.round(v))),
      speed,
    ]
  }
  if (effect === 'blur-in') {
    return [
      row('duration', 'Duration', 100, 1200, 10, 'ms', (v) => String(Math.round(v))),
      row('blur', 'Blur', 0, 8, 0.1, 'px'),
      speed,
    ]
  }
  return [
    row('duration', 'Duration', 100, 1200, 10, 'ms', (v) => String(Math.round(v))),
    row('distance', 'Distance', 0, 10, 0.5, 'px'),
    speed,
  ]
}

const PANEL_STYLE: CSSProperties = {
  position: 'fixed',
  zIndex: 200,
  width: 392,
  maxHeight: 'calc(100vh - 16px)',
  overflowY: 'auto',
  borderRadius: 14,
  border: '1px solid var(--border-strong)',
  background: 'var(--popover)',
  color: 'var(--popover-foreground)',
  boxShadow: '0 18px 44px -14px rgb(0 0 0 / 0.4)',
  padding: 10,
  fontSize: 12,
  lineHeight: 1.35,
  userSelect: 'none',
}

const SMALL_BUTTON: CSSProperties = {
  height: 24,
  padding: '0 8px',
  borderRadius: 999,
  border: '1px solid var(--border-strong)',
  background: 'transparent',
  color: 'var(--foreground)',
  fontSize: 11,
  fontWeight: 500,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

const RANGE_CSS = `
.st-range { -webkit-appearance: none; appearance: none; width: 100%; height: 18px; margin: 0; background: transparent; cursor: pointer; outline: none; }
.st-range::-webkit-slider-runnable-track { height: 6px; border-radius: 999px; border: 1px solid var(--border-strong); box-sizing: border-box; background: linear-gradient(to right, var(--foreground) 0%, var(--foreground) var(--fill, 50%), transparent var(--fill, 50%)); }
.st-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 6px; height: 16px; border-radius: 2px; border: 0; background: var(--foreground); margin-top: -6px; }
.st-range:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 2px var(--ring); }
`

function SliderRow({
  row,
  value,
  onChange,
  onRelease,
}: {
  row: RowDef
  value: number
  onChange: (value: number) => void
  onRelease: () => void
}) {
  const percent = ((value - row.min) / (row.max - row.min)) * 100
  const defaultPercent = ((row.defaultValue - row.min) / (row.max - row.min)) * 100
  const display = `${row.format(value)}${row.unit}`
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '82px minmax(0, 1fr) 82px', gap: 8, alignItems: 'center' }}>
      <div style={{ fontSize: 11, fontWeight: 500 }}>{row.label}</div>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: `calc(${defaultPercent}% - 0.5px)`,
            top: 2,
            bottom: 2,
            width: 1,
            background: 'var(--muted-foreground)',
            opacity: 0.75,
            pointerEvents: 'none',
            zIndex: 1,
          }}
        />
        <input
          className="st-range"
          type="range"
          min={row.min}
          max={row.max}
          step={row.step}
          value={value}
          aria-label={row.label}
          style={{ '--fill': `${Math.max(0, Math.min(100, percent))}%` } as CSSProperties}
          onChange={(event) => onChange(Number(event.target.value))}
          onPointerUp={onRelease}
          onKeyUp={onRelease}
          onBlur={onRelease}
        />
      </div>
      <div
        style={{
          border: '1px solid var(--border-strong)',
          borderRadius: 6,
          padding: '2px 6px',
          textAlign: 'right',
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
          fontSize: 11,
        }}
      >
        {display}
      </div>
    </div>
  )
}

export function StreamTuner() {
  const tuning = useSyncExternalStore(subscribeStreamTuning, getStreamTuning, getStreamTuning)
  const effect = tuning.selected
  const config = tuning.effects[effect]
  const rows = rowsFor(effect)
  const defaultUnit = DEFAULT_STREAM_EFFECTS[effect].unit
  const modified =
    config.unit !== defaultUnit || rows.some((row) => Math.abs(config.values[row.field] - row.defaultValue) > 1e-6)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ dx: number; dy: number } | null>(null)

  const replay = useCallback(() => {
    requestStreamReplay()
  }, [])

  const changeEffect = (next: StreamEffect) => {
    selectStreamEffect(next)
    replay()
  }
  const changeUnit = (next: StreamUnit) => {
    setStreamUnit(effect, next)
    replay()
  }
  const reset = () => {
    resetStreamEffect(effect)
    replay()
  }

  const onHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('button, input')) return
    const panel = panelRef.current
    if (!panel) return
    const rect = panel.getBoundingClientRect()
    dragRef.current = { dx: event.clientX - rect.left, dy: event.clientY - rect.top }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const onHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const width = panelRef.current?.offsetWidth ?? 392
    const left = Math.max(4, Math.min(window.innerWidth - width - 4, event.clientX - drag.dx))
    const top = Math.max(4, Math.min(window.innerHeight - 48, event.clientY - drag.dy))
    setPos({ left, top })
  }
  const onHeaderPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
  }

  return (
    <div
      ref={panelRef}
      data-test="stream-tuner"
      style={{
        ...PANEL_STYLE,
        ...(pos ? { left: pos.left, top: pos.top } : { left: 252, bottom: 12 }),
      }}
    >
      <style>{RANGE_CSS}</style>
      <div
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={onHeaderPointerUp}
        onPointerCancel={onHeaderPointerUp}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginBottom: 8,
          cursor: 'grab',
          touchAction: 'none',
        }}
      >
        <span style={{ fontSize: 12, fontWeight: 600 }}>Stream tuner</span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" style={SMALL_BUTTON} onClick={replay}>
            Replay
          </button>
          <button type="button" style={SMALL_BUTTON} onClick={reset} disabled={!modified}>
            Reset
          </button>
        </div>
      </div>

      <div style={{ marginBottom: 10 }}>
        <Tabs value={effect} onValueChange={(value) => changeEffect(value as StreamEffect)} variant="segment">
          <TabsList aria-label="Stream effects">
            {STREAM_EFFECTS.map((item) => (
              <TabsTrigger key={item} value={item} className="h-6 px-1.5 py-0 text-[11px]">
                {EFFECT_LABELS[item]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 7, marginBottom: 10 }}>
        {rows.map((row) => (
          <SliderRow
            key={`${effect}:${row.field}`}
            row={row}
            value={config.values[row.field]}
            onChange={(value) => updateStreamValue(effect, row.field, value)}
            onRelease={replay}
          />
        ))}
        <div style={{ display: 'grid', gridTemplateColumns: '82px minmax(0, 1fr) 82px', gap: 8, alignItems: 'center' }}>
          <div style={{ fontSize: 11, fontWeight: 500 }}>Unit</div>
          <div>
            <Tabs value={config.unit} onValueChange={(value) => changeUnit(value as StreamUnit)} variant="segment">
              <TabsList aria-label="Stream unit">
                {(['letter', 'word', 'phrase'] as StreamUnit[]).map((unit) => (
                  <TabsTrigger key={unit} value={unit} className="h-6 px-2 py-0 text-[11px]">
                    {UNIT_LABELS[unit]}
                    {unit === defaultUnit ? (
                      <span aria-hidden="true" style={{ marginLeft: 3, fontSize: 7, opacity: 0.7 }}>
                        ●
                      </span>
                    ) : null}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
          <div
            style={{
              border: '1px solid var(--border-strong)',
              borderRadius: 6,
              padding: '2px 6px',
              textAlign: 'right',
              whiteSpace: 'nowrap',
              fontSize: 11,
            }}
          >
            {UNIT_LABELS[config.unit]}
          </div>
        </div>
      </div>

      <div style={{ fontSize: 10, color: 'var(--muted-foreground)', lineHeight: 1.4 }}>
        Send a message first. Changing an effect, unit or value replays the last answer. Default unit:{' '}
        {UNIT_LABELS[defaultUnit]}.
      </div>
    </div>
  )
}

export function mountStreamTuner(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('[data-test="stream-tuner"]')) return
  const host = document.createElement('div')
  host.id = 'stream-tuner-root'
  document.body.appendChild(host)
  createRoot(host).render(<StreamTuner />)
}
