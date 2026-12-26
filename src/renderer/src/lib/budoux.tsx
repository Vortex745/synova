import { cloneElement, Fragment, isValidElement, type ReactNode } from 'react'
import { loadDefaultSimplifiedChineseParser } from 'budoux'

const parser = loadDefaultSimplifiedChineseParser()
const cache = new Map<string, string[]>()
const HAN = /[\u3400-\u9fff\uf900-\ufaff]/
const LATIN = /[A-Za-z]/g

export function hasHan(text: string): boolean {
  return HAN.test(text)
}

export function textOfNode(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOfNode).join('')
  if (isValidElement(node)) return textOfNode((node.props as { children?: ReactNode }).children)
  return ''
}

// 中文与英文混排的块级元素按主体语言标记 lang，避免英文段落吃到中文两端对齐/标点规则。
export function languageOf(text: string): 'zh-CN' | 'en' {
  const han = text.match(new RegExp(HAN.source, 'g'))?.length ?? 0
  if (han === 0) return 'en'
  const latin = text.match(LATIN)?.length ?? 0
  return latin > han ? 'en' : 'zh-CN'
}

export function partsOf(text: string): string[] {
  const cached = cache.get(text)
  if (cached) return cached
  const parts = parser.parse(text)
  cache.set(text, parts)
  return parts
}

function splitText(text: string, keyPrefix: string): ReactNode[] {
  const parts = partsOf(text)
  const out: ReactNode[] = []
  parts.forEach((part, index) => {
    if (index > 0) out.push(<wbr key={`${keyPrefix}-wbr-${index}`} />)
    out.push(part)
  })
  return out
}

// 递归处理标题里的文本节点，在 BudouX 给出的词边界插入 <wbr>；保留强调、行内代码等结构。
export function budouxNodes(node: ReactNode, keyPrefix = 'b'): ReactNode {
  if (typeof node === 'string') return splitText(node, keyPrefix)
  if (typeof node === 'number') return node
  if (Array.isArray(node)) {
    return node.map((child, index) => (
      <Fragment key={`${keyPrefix}-${index}`}>{budouxNodes(child, `${keyPrefix}-${index}`)}</Fragment>
    ))
  }
  if (isValidElement(node)) {
    if (node.type === 'wbr' || node.type === 'code' || node.type === 'pre') return node
    const children = (node.props as { children?: ReactNode }).children
    if (children === undefined) return node
    return cloneElement(node, undefined, budouxNodes(children, `${keyPrefix}-n`))
  }
  return node
}
