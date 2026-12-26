import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export interface ActionSwapTextProps {
  value: string
  children: ReactNode
  className?: string
}

// 值变化时重新挂载并播放入场位移；旧的文本切换组件族只有这一种用法还在生产。
export function ActionSwapText({ value, children, className }: ActionSwapTextProps) {
  return (
    <span key={value} className={cn('inline-block animate-[action-swap-in_180ms_ease-out]', className)}>
      {children}
    </span>
  )
}

export const ActionSwapRollText = ActionSwapText
export type ActionSwapRollTextProps = ActionSwapTextProps
