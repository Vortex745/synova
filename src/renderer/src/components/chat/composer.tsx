import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { ArrowUp, ChevronDown, Square } from 'lucide-react'
import { Button } from '@/components/motion/button/base'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { cn } from '@/lib/utils'
import { shouldFoldLargePaste } from '@/stores/attachment-store'
import type { SendShortcut, SkillCardView, SkillDetailView } from '../../../../shared/protocol.ts'
import { SkillHoverCard } from './skill-hover-card'
import {
  detectSlashTrigger,
  filterSkillsForSlash,
  serializeComposerSegments,
  slashItemElementId,
  type ComposerSegment,
} from './skill-slash'
import { SkillSlashMenu } from './skill-slash-menu'

const LINE_HEIGHT = 24
const SVG_NS = 'http://www.w3.org/2000/svg'
const PUZZLE_PATH =
  'M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z'

export interface ComposerKeyEvent {
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  isComposing: boolean
  slashMenuOpen?: boolean
}

export function shouldSubmitComposerKey(event: ComposerKeyEvent, shortcut: SendShortcut): boolean {
  // 输入法组字期间或斜杠技能菜单打开时的 Enter 不提交消息
  if (event.key !== 'Enter' || event.isComposing || event.slashMenuOpen) return false
  if (shortcut === 'ctrl-enter') return event.ctrlKey || event.metaKey
  return !event.shiftKey && !event.altKey
}

export function resolveComposerButtonMode(options: {
  generating: boolean
  hasStopHandler: boolean
  canSend: boolean
}): 'send' | 'stop' {
  return options.generating && options.hasStopHandler && !options.canSend ? 'stop' : 'send'
}

export function extractPastedImageFiles(
  clipboardData: Pick<DataTransfer, 'files' | 'items'> | null | undefined
): File[] {
  if (!clipboardData) return []
  const fromFiles = Array.from(clipboardData.files ?? []).filter((f) => f.type.startsWith('image/'))
  if (fromFiles.length > 0) return fromFiles
  const fromItems: File[] = []
  for (const item of Array.from(clipboardData.items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile()
      if (file) fromItems.push(file)
    }
  }
  return fromItems
}

export interface ComposerTier {
  value: string
  label: string
}

export interface ComposerProps {
  /** 收到去掉首尾空白的文本与按出现顺序去重的可选 skillIds。无附件时不会触发空串；hasAttachments 为 true 时允许传空串。 */
  onSubmit: (text: string, skillIds?: string[]) => void
  /** 当前会话存在可随消息发出的附件：允许无文字草稿时直接发送。 */
  hasAttachments?: boolean
  /** 粘贴剪贴板图片文件时回调。 */
  onPasteImages?: (files: File[]) => void
  /** 粘贴超长纯文本（达到折叠阈值）时回调。 */
  onLargePaste?: (text: string) => void
  /** 生成中：额外显示停止键，发送键保持可用（附件解析等硬限制仍由 sendBlocked 拦截）。 */
  generating?: boolean
  /** 外部提交门卫（如当前会话有 PDF 正在解析中）：禁用发送键并拦住回车提交。 */
  sendBlocked?: boolean
  sendBlockedLabel?: string
  onStop?: () => void
  /** 思考档位。少于两档时整个控件隐藏。 */
  tiers?: ComposerTier[]
  tier?: string
  onTierChange?: (value: string) => void
  /** 底部左侧操作位（如文件上传按钮）。 */
  leadingAction?: ReactNode
  /** 输入框顶部附加状态条（如知识库导入进度）。 */
  topSlot?: ReactNode
  /** 拖拽文件到输入壳释放时回调。 */
  onDropFiles?: (files: FileList) => void
  /** 底部右侧附加控件（上下文圆环），排在思考档位下拉之前。 */
  contextMeter?: ReactNode
  /** 可通过 `/` 呼出的全部已发现技能（含未启用）。 */
  skills?: SkillCardView[]
  /** 悬停蓝色标签时按需拉取并缓存技能正文。 */
  loadSkillDetail?: (id: string) => Promise<SkillDetailView>
  /** 外部草稿注入（如暂停点回退恢复原话），消费后通过 onDraftConsumed 清零。 */
  draftInjection?: { seq: number; text: string } | null
  onDraftConsumed?: (seq: number) => void
  sendShortcut?: SendShortcut
  minRows?: number
  maxRows?: number
  placeholder?: string
  ariaLabel?: string
  id?: string
  className?: string
}

interface SlashState {
  open: boolean
  query: string
  anchorRect: DOMRect | null
  activeIndex: number
}

const CLOSED_SLASH: SlashState = {
  open: false,
  query: '',
  anchorRect: null,
  activeIndex: 0,
}

function isSkillChip(node: Node | null): node is HTMLElement {
  return node instanceof HTMLElement && node.dataset.skillChip === 'true'
}

function createSvgIcon(size: number, paths: readonly string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'shrink-0')
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}

function createSkillChipElement(skill: Pick<SkillCardView, 'id' | 'name'>): HTMLSpanElement {
  const chip = document.createElement('span')
  chip.setAttribute('contenteditable', 'false')
  chip.dataset.skillChip = 'true'
  chip.dataset.skillId = skill.id
  chip.dataset.skillName = skill.name
  chip.dataset.test = `skill-chip-${skill.name}`
  chip.tabIndex = 0
  chip.className = 'skill-chip'

  chip.appendChild(createSvgIcon(14, [PUZZLE_PATH]))

  const label = document.createElement('span')
  label.className = 'skill-chip-label'
  label.textContent = skill.name
  chip.appendChild(label)

  return chip
}

function readEditorSegments(root: HTMLElement): ComposerSegment[] {
  const segments: ComposerSegment[] = []
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? ''
      if (value) segments.push({ kind: 'text', text: value })
      return
    }
    if (!(node instanceof HTMLElement)) return
    if (node.dataset.skillChip === 'true') {
      const id = node.dataset.skillId
      const name = node.dataset.skillName
      if (id && name) segments.push({ kind: 'skill', id, name })
      return
    }
    if (node.tagName === 'BR') {
      segments.push({ kind: 'text', text: '\n' })
      return
    }
    for (const child of Array.from(node.childNodes)) {
      visit(child)
    }
  }
  for (const child of Array.from(root.childNodes)) {
    visit(child)
  }
  return segments
}

function isEditorVisuallyEmpty(root: HTMLElement): boolean {
  if (root.querySelector('[data-skill-chip="true"]')) return false
  return (root.textContent ?? '').length === 0
}

interface TextChunk {
  node: Text
  start: number
  length: number
}

function resolveSlashAtSelection(editor: HTMLElement): { range: Range; anchorRect: DOMRect; query: string } | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const caret = selection.getRangeAt(0)
  if (!caret.collapsed || !editor.contains(caret.startContainer)) return null

  const startElement =
    caret.startContainer instanceof HTMLElement ? caret.startContainer : caret.startContainer.parentElement
  if (startElement?.closest('[data-skill-chip="true"]')) return null

  let endNode: Text | null = null
  let endOffset = 0
  if (caret.startContainer.nodeType === Node.TEXT_NODE) {
    endNode = caret.startContainer as Text
    endOffset = caret.startOffset
  } else if (caret.startContainer === editor && caret.startOffset > 0) {
    const prev = editor.childNodes[caret.startOffset - 1]
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      endNode = prev as Text
      endOffset = (endNode.nodeValue ?? '').length
    }
  }
  if (!endNode) return null

  // 向上溯集紧邻光标前的连续文本节点，遇到胶囊或换行元素即停
  const reverseNodes: Array<{ node: Text; text: string }> = [
    { node: endNode, text: (endNode.nodeValue ?? '').slice(0, endOffset) },
  ]
  let sibling: Node | null = endNode.previousSibling
  while (sibling && sibling.nodeType === Node.TEXT_NODE) {
    const textNode = sibling as Text
    reverseNodes.push({ node: textNode, text: textNode.nodeValue ?? '' })
    sibling = sibling.previousSibling
  }
  reverseNodes.reverse()

  const chunks: TextChunk[] = []
  let combined = ''
  for (const item of reverseNodes) {
    chunks.push({ node: item.node, start: combined.length, length: item.text.length })
    combined += item.text
  }

  const trigger = detectSlashTrigger(combined)
  if (!trigger) return null

  let rangeStartNode: Text = endNode
  let rangeStartOffset = 0
  for (const chunk of chunks) {
    if (trigger.startOffset >= chunk.start && trigger.startOffset < chunk.start + chunk.length) {
      rangeStartNode = chunk.node
      rangeStartOffset = trigger.startOffset - chunk.start
      break
    }
  }

  const range = document.createRange()
  range.setStart(rangeStartNode, rangeStartOffset)
  range.setEnd(endNode, endOffset)

  // 用覆盖 `/` 字符的非折叠 Range 量坐标，避免 Chromium 折叠选区返回全 0 矩形
  let anchorRect = editor.getBoundingClientRect()
  try {
    const slashRange = document.createRange()
    slashRange.setStart(rangeStartNode, rangeStartOffset)
    slashRange.setEnd(rangeStartNode, Math.min(rangeStartOffset + 1, (rangeStartNode.nodeValue ?? '').length))
    const rect = slashRange.getBoundingClientRect()
    if (rect.width > 0 || rect.height > 0 || rect.top > 0 || rect.left > 0) {
      anchorRect = rect
    }
  } catch {
    // 保留 editor 兜底坐标
  }

  return { range, anchorRect, query: trigger.query }
}

function getAdjacentChipBeforeCaret(editor: HTMLElement): HTMLElement | null {
  const active = document.activeElement
  if (active instanceof HTMLElement && active !== editor && editor.contains(active) && isSkillChip(active)) {
    return active
  }
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!range.collapsed || !editor.contains(range.startContainer)) return null
  if (range.startContainer.nodeType === Node.TEXT_NODE && range.startOffset === 0) {
    const prev = range.startContainer.previousSibling
    return isSkillChip(prev) ? prev : null
  }
  if (range.startContainer === editor && range.startOffset > 0) {
    const prev = editor.childNodes[range.startOffset - 1] ?? null
    return isSkillChip(prev) ? prev : null
  }
  return null
}

// 聊天输入壳：contentEditable="plaintext-only" 行内技能标签编辑器、IME 保护、可配置发送快捷键、拖拽文件与发/停切换。
// 外壳是 beUI 表面样式，底行左侧是附加动作，右侧是上下文插槽、思考档位下拉和 beUI 发/停 Button。
export function Composer({
  onSubmit,
  hasAttachments = false,
  onPasteImages,
  onLargePaste,
  generating = false,
  sendBlocked = false,
  sendBlockedLabel,
  onStop,
  tiers = [],
  tier,
  onTierChange,
  leadingAction,
  topSlot,
  onDropFiles,
  contextMeter,
  skills = [],
  loadSkillDetail,
  draftInjection,
  onDraftConsumed,
  sendShortcut = 'enter',
  minRows = 1,
  maxRows = 7,
  placeholder = '输入消息…',
  ariaLabel = '消息',
  id,
  className,
}: ComposerProps) {
  const editorRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const slashRangeRef = useRef<Range | null>(null)
  const composingRef = useRef(false)
  const dragDepthRef = useRef(0)
  const slashMenuId = useId()

  const [hasDraft, setHasDraft] = useState(false)
  const [isEmpty, setIsEmpty] = useState(true)
  const [dragging, setDragging] = useState(false)
  const [slash, setSlash] = useState<SlashState>(CLOSED_SLASH)
  const [hoverCloseSignal, setHoverCloseSignal] = useState(0)

  const canSend = (hasDraft || hasAttachments) && !sendBlocked
  const showStop = resolveComposerButtonMode({ generating, hasStopHandler: Boolean(onStop), canSend }) === 'stop'
  const filteredSkills = slash.open ? filterSkillsForSlash(skills, slash.query) : []
  const activeIndex = filteredSkills.length > 0 ? Math.min(slash.activeIndex, filteredSkills.length - 1) : 0

  const closeSlashMenu = useCallback(() => {
    slashRangeRef.current = null
    setSlash((prev) => (prev.open ? CLOSED_SLASH : prev))
  }, [])

  const syncFromDom = useCallback(() => {
    const el = editorRef.current
    if (!el) return
    const empty = isEditorVisuallyEmpty(el)
    const serialized = serializeComposerSegments(readEditorSegments(el))
    setIsEmpty(empty)
    setHasDraft(serialized.text.length > 0)
  }, [])

  // 暂停回退草稿注入：写入编辑器文本、把光标放到末尾并同步草稿态
  useEffect(() => {
    if (!draftInjection) return
    const el = editorRef.current
    if (!el) return
    el.textContent = draftInjection.text
    closeSlashMenu()
    syncFromDom()
    el.focus({ preventScroll: true })
    const selection = window.getSelection()
    if (selection) {
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    onDraftConsumed?.(draftInjection.seq)
  }, [draftInjection, closeSlashMenu, syncFromDom, onDraftConsumed])

  const updateSlashFromSelection = useCallback(() => {
    if (composingRef.current) return
    const el = editorRef.current
    if (!el || document.activeElement !== el) {
      closeSlashMenu()
      return
    }
    const resolved = resolveSlashAtSelection(el)
    if (!resolved) {
      closeSlashMenu()
      return
    }
    slashRangeRef.current = resolved.range
    setSlash((prev) => ({
      open: true,
      query: resolved.query,
      anchorRect: resolved.anchorRect,
      activeIndex: prev.open && prev.query === resolved.query ? prev.activeIndex : 0,
    }))
  }, [closeSlashMenu])

  // window 捕获阶段处理 Esc（早于 overlay.tsx 的 document 捕获），并在窗口缩放时重算光标虚拟锚点
  useEffect(() => {
    if (!slash.open) return
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      closeSlashMenu()
      editorRef.current?.focus({ preventScroll: true })
    }
    const onResize = () => updateSlashFromSelection()
    window.addEventListener('keydown', onEscape, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('keydown', onEscape, true)
      window.removeEventListener('resize', onResize)
    }
  }, [slash.open, closeSlashMenu, updateSlashFromSelection])

  const insertSkill = useCallback(
    (skill: SkillCardView) => {
      const el = editorRef.current
      if (!el) return
      const range = slashRangeRef.current
      const chip = createSkillChipElement(skill)
      const spaceNode = document.createTextNode(' ')
      const fragment = document.createDocumentFragment()
      fragment.appendChild(chip)
      fragment.appendChild(spaceNode)

      if (range && el.contains(range.startContainer) && el.contains(range.endContainer)) {
        range.deleteContents()
        range.insertNode(fragment)
      } else {
        el.appendChild(fragment)
      }

      const selection = window.getSelection()
      if (selection) {
        const nextCaret = document.createRange()
        nextCaret.setStart(spaceNode, 1)
        nextCaret.collapse(true)
        selection.removeAllRanges()
        selection.addRange(nextCaret)
      }

      closeSlashMenu()
      setHoverCloseSignal((value) => value + 1)
      syncFromDom()
      el.focus({ preventScroll: true })
    },
    [closeSlashMenu, syncFromDom]
  )

  const removeChip = useCallback(
    (chip: HTMLElement) => {
      const el = editorRef.current
      if (!el || !el.contains(chip)) return
      const caret = document.createRange()
      caret.setStartBefore(chip)
      caret.collapse(true)
      chip.remove()
      const selection = window.getSelection()
      if (selection) {
        selection.removeAllRanges()
        selection.addRange(caret)
      }
      setHoverCloseSignal((value) => value + 1)
      syncFromDom()
      el.focus({ preventScroll: true })
    },
    [syncFromDom]
  )

  const submit = () => {
    const el = editorRef.current
    if (!el || sendBlocked) return
    const { text, skillIds } = serializeComposerSegments(readEditorSegments(el))
    if (!text && !hasAttachments) return
    onSubmit(text, skillIds.length > 0 ? skillIds : undefined)
    el.innerHTML = ''
    closeSlashMenu()
    setHoverCloseSignal((value) => value + 1)
    setHasDraft(false)
    setIsEmpty(true)
    el.focus({ preventScroll: true })
  }

  const onInput = () => {
    if (composingRef.current) {
      // IME 组字期间同步清空占位符，避免预编辑文字与占位符重叠
      const el = editorRef.current
      if (el) setIsEmpty(isEditorVisuallyEmpty(el))
      return
    }
    setHoverCloseSignal((value) => value + 1)
    syncFromDom()
    updateSlashFromSelection()
  }

  const onCompositionStart = (event: CompositionEvent<HTMLDivElement>) => {
    composingRef.current = true
    closeSlashMenu()
    if (event.data.length > 0) setIsEmpty(false)
  }

  const onCompositionUpdate = (event: CompositionEvent<HTMLDivElement>) => {
    if (event.data.length > 0) {
      setIsEmpty(false)
      return
    }
    const el = editorRef.current
    if (el) setIsEmpty(isEditorVisuallyEmpty(el))
  }

  const onCompositionEnd = (_event: CompositionEvent<HTMLDivElement>) => {
    composingRef.current = false
    setHoverCloseSignal((value) => value + 1)
    syncFromDom()
    updateSlashFromSelection()
  }

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const imageFiles = extractPastedImageFiles(event.clipboardData)
    const plain = event.clipboardData.getData('text/plain')
    if (imageFiles.length > 0 && !plain) {
      event.preventDefault()
      onPasteImages?.(imageFiles)
      return
    }
    if (!plain && event.clipboardData.files.length > 0) return
    const normalized = plain.replace(/\r\n?/g, '\n')
    if (onLargePaste && shouldFoldLargePaste(normalized)) {
      event.preventDefault()
      onLargePaste(normalized)
      return
    }
    event.preventDefault()
    const el = editorRef.current
    const selection = window.getSelection()
    if (!el || !selection || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (!el.contains(range.startContainer)) return
    range.deleteContents()
    const textNode = document.createTextNode(normalized)
    range.insertNode(textNode)
    const nextCaret = document.createRange()
    nextCaret.setStart(textNode, normalized.length)
    nextCaret.collapse(true)
    selection.removeAllRanges()
    selection.addRange(nextCaret)
    if (!composingRef.current) {
      setHoverCloseSignal((value) => value + 1)
      syncFromDom()
      updateSlashFromSelection()
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const isComposing = event.nativeEvent.isComposing || composingRef.current

    if (event.key === 'Escape' && !slash.open) {
      setHoverCloseSignal((value) => value + 1)
    }

    if (slash.open && !isComposing) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        if (filteredSkills.length > 0) {
          setSlash((prev) => ({
            ...prev,
            activeIndex: (Math.min(prev.activeIndex, filteredSkills.length - 1) + 1) % filteredSkills.length,
          }))
        }
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        if (filteredSkills.length > 0) {
          setSlash((prev) => ({
            ...prev,
            activeIndex:
              (Math.min(prev.activeIndex, filteredSkills.length - 1) - 1 + filteredSkills.length) %
              filteredSkills.length,
          }))
        }
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const target = filteredSkills[activeIndex]
        if (target) insertSkill(target)
        return
      }
    }

    if (!isComposing && !slash.open && (event.key === 'Backspace' || event.key === 'Delete')) {
      const el = editorRef.current
      if (el) {
        if (event.key === 'Delete') {
          const active = document.activeElement
          if (active instanceof HTMLElement && active !== el && el.contains(active) && isSkillChip(active)) {
            event.preventDefault()
            removeChip(active)
            return
          }
        } else {
          const chip = getAdjacentChipBeforeCaret(el)
          if (chip) {
            event.preventDefault()
            removeChip(chip)
            return
          }
        }
      }
    }

    if (
      !shouldSubmitComposerKey(
        {
          key: event.key,
          shiftKey: event.shiftKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          isComposing,
          slashMenuOpen: slash.open,
        },
        sendShortcut
      )
    ) {
      return
    }
    event.preventDefault()
    submit()
  }

  const onKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (composingRef.current) return
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Enter' || event.key === 'Tab') return
    if (event.key === 'Escape') return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
      updateSlashFromSelection()
    }
  }

  const onEditorClick = () => {
    updateSlashFromSelection()
  }

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    dragDepthRef.current += 1
    setDragging(true)
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles) return
    event.preventDefault()
    dragDepthRef.current = 0
    setDragging(false)
    if (event.dataTransfer.files.length > 0) {
      onDropFiles(event.dataTransfer.files)
    }
  }

  const showTiers = tiers.length > 1
  const tierLabel = tiers.find((item) => item.value === tier)?.label ?? tier ?? ''
  const activeDescendant =
    slash.open && filteredSkills[activeIndex]
      ? slashItemElementId(slashMenuId, filteredSkills[activeIndex].name)
      : undefined

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      data-dragging={dragging ? 'true' : undefined}
      className={cn(
        'flex w-full flex-col gap-1 border border-border bg-card/60 p-2 backdrop-blur-xl transition-colors',
        dragging && 'border-primary/60 ring-2 ring-primary/25',
        className
      )}
      style={{ borderRadius: 24 }}
    >
      {topSlot}
      <div
        ref={editorRef}
        id={id}
        data-test={id}
        contentEditable="plaintext-only"
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={slash.open}
        aria-controls={slash.open ? slashMenuId : undefined}
        aria-activedescendant={activeDescendant}
        data-empty={isEmpty ? 'true' : undefined}
        data-placeholder={placeholder}
        title={placeholder}
        style={{ minHeight: minRows * LINE_HEIGHT, maxHeight: maxRows * LINE_HEIGHT }}
        onInput={onInput}
        onCompositionStart={onCompositionStart}
        onCompositionUpdate={onCompositionUpdate}
        onCompositionEnd={onCompositionEnd}
        onPaste={onPaste}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onClick={onEditorClick}
        onBlur={(event) => {
          if (event.relatedTarget instanceof Node && menuRef.current?.contains(event.relatedTarget)) return
          closeSlashMenu()
        }}
        className="composer-editor scrollbar-hide block w-full overflow-y-auto bg-transparent px-2 pt-1.5 text-sm leading-6 text-foreground outline-none"
      />
      <div className={cn('flex min-h-8 items-center gap-2', leadingAction ? 'justify-between' : 'justify-end')}>
        {leadingAction ? <div className="flex items-center gap-1">{leadingAction}</div> : null}
        <div className="flex items-center gap-2">
          {contextMeter}
          {showTiers && (
            <DropdownMenu>
              <DropdownMenuTrigger>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 min-w-16 justify-between gap-1 px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                  aria-label={`思考档位 ${tierLabel}`}
                  data-test="thinking-tier-trigger"
                >
                  <span lang="en">{tierLabel}</span>
                  <ChevronDown aria-hidden="true" className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end" className="min-w-28">
                <DropdownMenuRadioGroup value={tier ?? ''} onValueChange={(next) => onTierChange?.(next)}>
                  {tiers.map((item) => (
                    <DropdownMenuRadioItem
                      key={item.value}
                      value={item.value}
                      textValue={item.label}
                      closeOnSelect
                      data-test={`thinking-tier-${item.value}`}
                    >
                      <span lang="en">{item.label}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Tooltip>
            <TooltipTrigger>
              <Button
                type="button"
                size="icon"
                variant={canSend ? 'primary' : 'ghost'}
                className={showStop ? 'text-destructive hover:bg-destructive/10' : undefined}
                aria-label={showStop ? '停止生成' : sendBlocked && sendBlockedLabel ? sendBlockedLabel : '发送'}
                data-test={showStop ? 'chat-stop' : 'chat-send'}
                disabled={!showStop && !canSend}
                onClick={(event) => {
                  if (!showStop) {
                    submit()
                    return
                  }
                  if (event.detail > 1) return
                  onStop?.()
                }}
              >
                {showStop ? <Square className="size-4" /> : <ArrowUp className="size-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">
              {showStop ? '停止生成' : sendBlocked && sendBlockedLabel ? sendBlockedLabel : '发送'}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      <SkillSlashMenu
        open={slash.open}
        anchorRect={slash.anchorRect}
        skills={filteredSkills}
        hasAnySkills={skills.length > 0}
        activeIndex={activeIndex}
        menuId={slashMenuId}
        menuRef={menuRef}
        onActiveIndexChange={(index) => setSlash((prev) => ({ ...prev, activeIndex: index }))}
        onSelect={insertSkill}
      />

      {loadSkillDetail && (
        <SkillHoverCard
          containerRef={editorRef}
          skills={skills}
          loadDetailCached={loadSkillDetail}
          closeSignal={hoverCloseSignal}
        />
      )}
    </div>
  )
}
