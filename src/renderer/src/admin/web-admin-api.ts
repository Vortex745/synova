import type {
  AdminLogsResponse,
  AdminOverviewResponse,
  AdminTasksResponse,
  RagApi,
  RagGetDocsResponse,
  RagGetImportsResponse,
  RagGetPassagesResponse,
  RagImportEvent,
  RagSearchTestResponse,
} from '../../../shared/protocol'

// 网页后台的 RagApi 实现：同源 fetch + EventSource（本机 127.0.0.1 免登，不含上传接口）

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { method: 'GET' })
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(data?.error ?? '请求失败')
  }
  return (await response.json()) as T
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(data?.error ?? '请求失败')
  }
  return (await response.json()) as T
}

export function createWebAdminApi(): RagApi {
  return {
    getOverview: () => getJson<AdminOverviewResponse>('/api/admin/overview'),
    ragGetDocs: () => getJson<RagGetDocsResponse>('/api/rag/docs'),
    ragGetPassages: (docId) => getJson<RagGetPassagesResponse>(`/api/rag/docs/${encodeURIComponent(docId)}/passages`),
    ragRemoveDoc: async (docId) => {
      await postJson<unknown>('/api/rag/remove', { docId })
    },
    ragGetImports: () => getJson<RagGetImportsResponse>('/api/rag/imports'),
    ragSearchTest: (query, options) =>
      postJson<RagSearchTestResponse>('/api/rag/search-test', {
        query,
        ...options,
      }),
    getTasks: () => getJson<AdminTasksResponse>('/api/admin/tasks'),
    getLogs: (params) => {
      const search = new URLSearchParams()
      if (params?.scope && params.scope !== 'all') search.set('scope', params.scope)
      if (params?.level && params.level !== 'all') search.set('level', params.level)
      if (params?.limit) search.set('limit', String(params.limit))
      const qs = search.toString()
      return getJson<AdminLogsResponse>(qs ? `/api/admin/logs?${qs}` : '/api/admin/logs')
    },
    onRagImportEvent: (listener) => {
      const source = new EventSource('/api/rag/import-events')
      source.addEventListener('message', (event) => {
        try {
          listener(JSON.parse(event.data) as RagImportEvent)
        } catch {
          // 忽略无法解析的事件
        }
      })
      return () => {
        source.close()
      }
    },
  }
}
