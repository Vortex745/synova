import { useEffect, useRef } from 'react'
import { addFrameTask } from '@/lib/frame-loop'

// 等待首包时的玫瑰线：r = cos 3θ，64 单位方框、半径 26；整条曲线是 18% 墨色引导，
// 光点以 2 rad/s 沿曲线走，尾迹 1.6 rad，从尾到头透明度 s^1.8、线宽 0.4 + 7·s^0.9。
function rosePoint(theta: number): { x: number; y: number } {
  const normalized = ((theta % Math.PI) + Math.PI) % Math.PI
  const radius = 26 * Math.cos(3 * normalized)
  return { x: 32 + radius * Math.cos(normalized), y: 32 + radius * Math.sin(normalized) }
}

function drawRose(canvas: HTMLCanvasElement, ink: string, head: number, still: boolean): void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const scale = canvas.width / 64
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.strokeStyle = ink
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  ctx.globalAlpha = 0.18
  ctx.lineWidth = 2.4
  ctx.beginPath()
  for (let i = 0; i <= 360; i++) {
    const theta = (Math.PI * i) / 360
    const point = rosePoint(theta)
    if (i === 0) ctx.moveTo(point.x, point.y)
    else ctx.lineTo(point.x, point.y)
  }
  ctx.stroke()

  const trail = 1.6
  const segments = 56
  const headAngle = still ? 0.9 : head
  for (let i = 0; i < segments; i++) {
    const s0 = i / segments
    const s1 = (i + 1) / segments
    const mid = (s0 + s1) / 2
    const a0 = rosePoint(headAngle - trail * (1 - s0))
    const a1 = rosePoint(headAngle - trail * (1 - s1))
    ctx.globalAlpha = mid ** 1.8
    ctx.lineWidth = 0.4 + 7 * mid ** 0.9
    ctx.beginPath()
    ctx.moveTo(a0.x, a0.y)
    ctx.lineTo(a1.x, a1.y)
    ctx.stroke()
  }
  ctx.globalAlpha = 1
}

export function RoseFigure() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let ink = getComputedStyle(canvas).color

    const resize = () => {
      const host = canvas.parentElement
      const fontSize = Number.parseFloat(host ? getComputedStyle(host).fontSize : '14') || 14
      const size = fontSize * 1.5
      const density = Math.max(2, Math.min(3, Math.ceil(window.devicePixelRatio || 2)))
      const px = Math.round(size * density)
      canvas.style.width = `${size}px`
      canvas.style.height = `${size}px`
      if (canvas.width !== px || canvas.height !== px) {
        canvas.width = px
        canvas.height = px
      }
    }
    resize()

    if (reduced) {
      drawRose(canvas, ink, 0, true)
      return
    }

    const observer = new MutationObserver(() => {
      const next = getComputedStyle(canvas).color
      if (next !== ink) ink = next
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })

    const stop = addFrameTask((now) => {
      drawRose(canvas, ink, ((now / 1000) * 2) % Math.PI, false)
      return true
    })
    return () => {
      stop()
      observer.disconnect()
    }
  }, [])

  return <canvas ref={canvasRef} aria-hidden="true" className="rose-figure" />
}
