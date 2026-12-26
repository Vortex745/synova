import { queryMemoryIndex, type MemorySearchHit } from './fts-index.ts'

export type TranscriptSearchHit = MemorySearchHit

const DEFAULT_LIMIT = 8

export function searchTranscripts(agentDir: string, query: string, limit = DEFAULT_LIMIT): TranscriptSearchHit[] {
  return queryMemoryIndex(agentDir, query, limit)
}
