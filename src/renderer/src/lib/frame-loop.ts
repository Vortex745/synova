// 页面级单帧调度：流式文本、等待玫瑰与像素层共用一条 rAF，任务全部结束后自动停表。
type FrameTask = (now: number) => boolean

const tasks = new Set<FrameTask>()
let frame: number | null = null
let running = false

function step(now: number): void {
  frame = null
  running = true
  try {
    for (const task of [...tasks]) {
      if (!task(now)) tasks.delete(task)
    }
  } finally {
    running = false
    if (tasks.size > 0 && frame === null) frame = requestAnimationFrame(step)
  }
}

export function addFrameTask(task: FrameTask): () => void {
  if (!tasks.has(task)) {
    tasks.add(task)
    if (frame === null && !running) frame = requestAnimationFrame(step)
  }
  return () => {
    tasks.delete(task)
  }
}
