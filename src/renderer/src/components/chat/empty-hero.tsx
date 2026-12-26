import { SynovaLogo } from '@/components/layout/logo'
import type { ChatSendRichPayload } from '@/stores/chat-store'
import type { ChatPdfAttachment } from '../../../../shared/protocol.ts'
import { ChatInput } from './chat-input'

// 空会话首屏：居中品牌标记 + 标题 + 输入壳。发第一条消息或添加附件后整块让位给时间线。
export function EmptyHero({
  onSend,
}: {
  onSend: (text: string, skillIds?: string[], attachments?: ChatPdfAttachment[], rich?: ChatSendRichPayload) => void
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 pb-20" data-test="empty-hero">
      <SynovaLogo className="mb-6 h-9 w-auto text-foreground" />
      <h1 lang="zh-CN" data-budoux className="mb-7 font-display text-3xl font-medium tracking-tight">
        {'今天'}
        <wbr />
        {'想'}
        <wbr />
        {'做'}
        <wbr />
        {'什么？'}
      </h1>
      <div className="w-full max-w-xl">
        <ChatInput hero onSend={onSend} />
      </div>
    </div>
  )
}
