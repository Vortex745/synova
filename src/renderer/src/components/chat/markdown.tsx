import { code } from '@streamdown/code'
import { Block, defaultRehypePlugins, defaultRemarkPlugins, Streamdown, type BlockProps } from 'streamdown'
import remarkBreaks from 'remark-breaks'
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ComponentPropsWithoutRef,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react'
import { CodeBlock, type CodeBlockStream } from '@/components/agents/code-block'
import type { AgentCodeLanguage } from '@/components/agents/agent-code'
import { UiBlock } from '@/components/ui/ui-block'
import { budouxNodes, hasHan, languageOf, textOfNode } from '@/lib/budoux'
import { keepPairs } from '@/lib/typography'
import { setStreamHost, type StreamConfig } from '@/lib/stream-text'
import { useChatStore } from '@/stores/chat-store'
import {
  extractVisibleText,
  prepareStreamingUiDisplay,
  rewriteUiFences,
  uiBlockKey,
} from '../../../../shared/ui-blocks.ts'
import {
  StreamBlockContext,
  StreamSpan,
  useSurfaceConfig,
  useStreamVisual,
  type StreamBlockContextValue,
} from './stream-text'
import {
  computeBlockOffsets,
  prepareStreamingMarkdown,
  streamUnitsPlugin,
  type StreamUnitsOptions,
} from './stream-rehype'

// remarkPlugins prop 是整体替换默认插件（非合并），必须带上 defaultRemarkPlugins 保住 gfm/codeMeta。
// 模块级常量维持引用稳定，避免每帧重算插件链与处理器缓存失效。
type MdastNode = { type?: string; value?: string; children?: MdastNode[] }

// 只处理段落/列表项/引用/表格里的文本节点：数字与单位、破折号与名称之间换成 NBSP，代码块原样保留。
function remarkNoBreakPairs() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (
        !node ||
        node.type === 'code' ||
        node.type === 'inlineCode' ||
        node.type === 'html' ||
        node.type === 'heading'
      )
        return
      if (node.type === 'text' && typeof node.value === 'string') {
        node.value = keepPairs(node.value)
        return
      }
      node.children?.forEach(walk)
    }
    walk(tree)
  }
}

const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), remarkBreaks, remarkNoBreakPairs]
const DEFAULT_REHYPE = Object.values(defaultRehypePlugins)

// beUI CodeBlock 只带五种高亮语言；其余围栏回退给 streamdown 自己的高亮，
// 避免为了一个代码块把全量 shiki 语法塞进渲染层。
const LANGUAGE_MAP: Record<string, AgentCodeLanguage> = {
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  diff: 'diff',
  json: 'json',
  jsonc: 'json',
  text: 'text',
  plaintext: 'text',
  txt: 'text',
  ts: 'typescript',
  typescript: 'typescript',
  js: 'typescript',
  javascript: 'typescript',
  jsx: 'tsx',
  tsx: 'tsx',
}

type HastNode = {
  tagName?: string
  value?: string
  properties?: { className?: string | string[] }
  children?: HastNode[]
}

type PreProps = HTMLAttributes<HTMLPreElement> & { node?: HastNode }

const CodeStreamContext = createContext(false)

interface MarkdownStreamValue {
  streamId: string
  active: boolean
  streaming: boolean
  config: StreamConfig
  codeConfig: StreamConfig
  blockOffsets: number[]
  hostRef: RefObject<HTMLElement | null>
}

const MarkdownStreamContext = createContext<MarkdownStreamValue | null>(null)

// BlockComponent 必须模块级稳定，否则每个 chunk 都会重挂整棵 Markdown 树。
function StreamBlock(props: BlockProps) {
  const outer = useContext(MarkdownStreamContext)
  const streamId = outer?.streamId ?? ''
  const active = Boolean(outer?.active)
  const config = outer?.config
  const codeConfig = outer?.codeConfig
  const base = outer?.blockOffsets[props.index] ?? 0
  const value = useMemo<StreamBlockContextValue | null>(
    () =>
      config && codeConfig
        ? {
            streamId,
            active,
            host: null,
            blockIndex: props.index,
            blockBase: base,
            config,
            codeConfig,
            blockContent: props.content,
          }
        : null,
    [streamId, active, config, codeConfig, props.index, base, props.content]
  )
  return (
    <StreamBlockContext.Provider value={value}>
      <Block {...props} />
    </StreamBlockContext.Provider>
  )
}

// 受控 UI 块宿主：按 streamId + blockIndex 查编译结果；streaming/ready 渲染固定组件，error/无状态回退源码。
function UiBlockHost({ blockIndex, rawCode }: { blockIndex: number; rawCode: string }) {
  const outer = useContext(MarkdownStreamContext)
  const streamId = outer?.streamId ?? ''
  const streaming = Boolean(outer?.streaming)
  const key = uiBlockKey(streamId, blockIndex)
  const block = useChatStore((s) => s.uiBlocksByKey[key])
  if (block && (block.status === 'ready' || block.status === 'streaming')) {
    return (
      <UiBlock
        blockKey={key}
        tree={block.tree}
        state={block.state}
        derived={block.derived}
        streaming={block.status === 'streaming'}
      />
    )
  }
  if (!block && (streaming || Boolean(outer?.active))) {
    return (
      <div
        data-test="ui-block-placeholder"
        aria-busy="true"
        className="chat-ui my-3 min-h-36 rounded-2xl border border-border bg-card/60 p-4"
      />
    )
  }
  const fallbackCode = rawCode.replace(/\n$/, '')
  return (
    <CodeBlock
      code={fallbackCode}
      language="tsx"
      status="complete"
      showLineNumbers={fallbackCode.split('\n').length > 2}
      maxHeight={320}
      labels={{ writing: '生成中', ready: '就绪', copy: '复制代码', copied: '已复制' }}
    />
  )
}

function PreBlock({ node, children, ...props }: PreProps) {
  const streaming = useContext(CodeStreamContext)
  const block = useContext(StreamBlockContext)
  const codeNode = node?.children?.find((child) => child.tagName === 'code')
  if (codeNode) {
    const className = codeNode.properties?.className
    const classes = Array.isArray(className) ? className : className ? [className] : []
    const fence = classes.find((name) => name.startsWith('language-'))?.slice('language-'.length)
    const text = codeNode.children?.map((child) => child.value ?? '').join('') ?? ''
    const fenceName = fence?.toLowerCase()
    if (fenceName && fenceName.startsWith('ui-')) {
      const blockIndex = Number(fenceName.slice(3))
      if (Number.isInteger(blockIndex) && blockIndex >= 0) {
        return <UiBlockHost blockIndex={blockIndex} rawCode={text} />
      }
    }
    const language = fence ? LANGUAGE_MAP[fence.toLowerCase()] : 'text'
    if (language && text.trim()) {
      const active = streaming && Boolean(block?.active)
      let stream: CodeBlockStream | undefined
      if (active && block) {
        const newline = block.blockContent.indexOf('\n')
        // 首行完整前不渲染代码块；首行换行到达后才出现，后续行按字揭示。
        if (newline < 0 || !block.blockContent.slice(newline + 1).includes('\n')) return null
        stream = {
          streamId: block.streamId,
          blockIndex: block.blockIndex,
          sourceBase: block.blockBase + newline + 1,
          config: block.codeConfig,
        }
      }
      return (
        <CodeBlock
          code={text.replace(/\n$/, '')}
          language={language}
          status={streaming ? 'streaming' : 'complete'}
          showLineNumbers={text.split('\n').length > 2}
          maxHeight={320}
          labels={{ writing: '生成中', ready: '就绪', copy: '复制代码', copied: '已复制' }}
          stream={stream}
        />
      )
    }
  }
  return (
    <pre {...props} lang="en">
      {children}
    </pre>
  )
}

type HeadingTag = 'h1' | 'h2' | 'h3'
type HeadingProps = Omit<ComponentPropsWithoutRef<'h3'>, 'children'> & { children?: ReactNode }

function ChineseHeading({ as: Tag, children, ...props }: HeadingProps & { as: HeadingTag }) {
  const block = useContext(StreamBlockContext)
  const text = textOfNode(children)
  const zh = hasHan(text)
  const streamed = Boolean(block?.active)
  return (
    <Tag {...props} lang={zh ? 'zh-CN' : 'en'} data-budoux={zh ? '' : undefined}>
      {zh && !streamed ? budouxNodes(children) : children}
    </Tag>
  )
}

function MarkdownH1({ node: _node, ...props }: ComponentPropsWithoutRef<'h1'> & { node?: unknown }) {
  return <ChineseHeading as="h1" {...props} />
}

function MarkdownH2({ node: _node, ...props }: ComponentPropsWithoutRef<'h2'> & { node?: unknown }) {
  return <ChineseHeading as="h2" {...props} />
}

function MarkdownH3({ node: _node, ...props }: ComponentPropsWithoutRef<'h3'> & { node?: unknown }) {
  return <ChineseHeading as="h3" {...props} />
}

function MarkdownP({ node: _node, children, ...props }: ComponentPropsWithoutRef<'p'> & { node?: unknown }) {
  return (
    <p {...props} lang={languageOf(textOfNode(children))}>
      {children}
    </p>
  )
}

function MarkdownLi({ node: _node, children, ...props }: ComponentPropsWithoutRef<'li'> & { node?: unknown }) {
  return (
    <li {...props} lang={languageOf(textOfNode(children))}>
      {children}
    </li>
  )
}

function MarkdownBlockquote({
  node: _node,
  children,
  ...props
}: ComponentPropsWithoutRef<'blockquote'> & { node?: unknown }) {
  return (
    <blockquote {...props} lang={languageOf(textOfNode(children))}>
      {children}
    </blockquote>
  )
}

function MarkdownTd({ node: _node, children, ...props }: ComponentPropsWithoutRef<'td'> & { node?: unknown }) {
  return (
    <td {...props} lang={languageOf(textOfNode(children))}>
      {children}
    </td>
  )
}

function MarkdownTh({ node: _node, children, ...props }: ComponentPropsWithoutRef<'th'> & { node?: unknown }) {
  return (
    <th {...props} lang={languageOf(textOfNode(children))}>
      {children}
    </th>
  )
}

// 组件表保持模块级稳定，流式 chunk 不会让 CodeBlock 重挂；流式状态走 context。
const COMPONENTS = {
  pre: PreBlock,
  span: StreamSpan,
  h1: MarkdownH1,
  h2: MarkdownH2,
  h3: MarkdownH3,
  p: MarkdownP,
  li: MarkdownLi,
  blockquote: MarkdownBlockquote,
  td: MarkdownTd,
  th: MarkdownTh,
}

// 流式时正文走节拍揭示与单位效果；静止后回到原来的静态 Markdown 渲染，DOM 与样式不变。
// dense 用于浮层里的窄卡正文（12/20），主线程正文保持 14/24
export function Markdown({
  content,
  streaming,
  dense,
  streamId,
  replayable,
}: {
  content: string
  streaming?: boolean
  dense?: boolean
  streamId?: string
  replayable?: boolean
}) {
  const config = useSurfaceConfig('answer')
  const codeConfig = useSurfaceConfig('code')
  const active = useStreamVisual(
    streamId ?? '',
    content.length,
    Boolean(streaming),
    config,
    Boolean(replayable && streamId)
  )
  const hostRef = useRef<HTMLDivElement | null>(null)
  const uiBlocksEnabled = useChatStore((s) => s.uiBlocksEnabled)
  const uiDisplay = uiBlocksEnabled
    ? streaming
      ? prepareStreamingUiDisplay(content)
      : rewriteUiFences(content)
    : extractVisibleText(content)
  const display = active ? prepareStreamingMarkdown(uiDisplay) : uiDisplay
  const blockOffsets = useMemo(() => (active ? computeBlockOffsets(display) : []), [active, display])

  useLayoutEffect(() => {
    if (!streamId) return
    setStreamHost(streamId, hostRef.current)
  }, [streamId, active])

  // streamdown 的表格滚动容器由库内部创建：这里按滚动位置挂边缘渐隐，只有该侧还有内容时才淡出。
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const scrollers = Array.from(
      host.querySelectorAll<HTMLElement>('[data-streamdown="table-wrapper"] .overflow-x-auto')
    )
    if (scrollers.length === 0) return
    const cleanups = scrollers.map((el) => {
      const update = () => {
        const max = el.scrollWidth - el.clientWidth
        const left = max > 1 && el.scrollLeft > 1
        const right = max > 1 && el.scrollLeft < max - 1
        if (!left && !right) {
          el.style.maskImage = ''
          el.style.webkitMaskImage = ''
          return
        }
        const mask = `linear-gradient(to right, ${left ? 'transparent, black 24px' : 'black, black 0px'}, ${right ? 'black calc(100% - 24px), transparent' : 'black 100%'})`
        el.style.maskImage = mask
        el.style.webkitMaskImage = mask
      }
      el.addEventListener('scroll', update, { passive: true })
      update()
      return () => el.removeEventListener('scroll', update)
    })
    return () => cleanups.forEach((cleanup) => cleanup())
  }, [display])

  const outer = useMemo<MarkdownStreamValue>(
    () => ({
      streamId: streamId ?? '',
      active,
      streaming: Boolean(streaming),
      config,
      codeConfig,
      blockOffsets,
      hostRef,
    }),
    [streamId, active, streaming, config, codeConfig, blockOffsets]
  )

  const rehypePlugins = useMemo(() => {
    if (!active) return DEFAULT_REHYPE
    const entry: [typeof streamUnitsPlugin, StreamUnitsOptions] = [
      streamUnitsPlugin,
      { effect: config.effect, unit: config.unit },
    ]
    return [...DEFAULT_REHYPE, entry]
  }, [active, config.effect, config.unit])

  return (
    <MarkdownStreamContext.Provider value={outer}>
      <CodeStreamContext.Provider value={active}>
        <div ref={hostRef} className="stream-host">
          <Streamdown
            mode={active ? 'streaming' : 'static'}
            plugins={{ code }}
            components={COMPONENTS}
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={rehypePlugins}
            BlockComponent={StreamBlock}
            className={
              dense
                ? 'chat-markdown chat-markdown-dense [overflow-wrap:anywhere]'
                : 'chat-markdown [overflow-wrap:anywhere]'
            }
          >
            {display}
          </Streamdown>
        </div>
      </CodeStreamContext.Provider>
    </MarkdownStreamContext.Provider>
  )
}
