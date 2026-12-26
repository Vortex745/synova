# PDF upload session isolation and collapsible tool groups

## Goal

Fix two UX and functional defects discovered in the 2026-12-25 real session logs (`01a2add8-87a3-7433-8c67-62df5c2b5b3c.jsonl` and `app.db`), aligned with `openai/codex` (`attachment_state.rs`, `user_input.rs`, `items.rs`, `exec_cell/{model,render,compact}.rs`) and confirmed operator product calls.

1. Remove the global cross-session upload progress toast. Uploading a PDF in an empty session immediately transitions from `EmptyHero` to thread layout and displays a session-scoped staging PDF card directly above the composer with a dimmed-mask-to-full-bright progress reveal and an inline delete button. Sending is held while any staged PDF in the current session is still parsing. Once ready and the user sends a message, the staging tray clears and the PDF card moves into the conversation body attached to that user message (static display only), persisted in `.jsonl` and passed to the router as a lightweight session attachment pointer so `search_knowledge` targets that PDF directly.
2. Fix tool call lifecycle reporting in `router.ts` to finalize on `tool_execution_end` (with real `isError` and `durationMs`), replace duplicated raw tool names and raw JSON arguments with clean Chinese labels and readable summaries, and group consecutive tool calls into one collapsible `ToolGroup` that folds into a single line once all tools finish.

## Confirmed operator decisions

- Do not use toast for upload progress.
- Block sending while any staged PDF in the current session is still parsing/importing.
- Provide a delete button on the staging PDF card so users can remove an uploading, ready, or failed PDF before sending.
- Sent PDF cards in the conversation body are static display only.

## Landing order and dependency graph

1. `Phase 1` (Data layer, protocol, RAG logging, Router session attachment awareness, and attachment block stripping).
2. `Phase 2` (Mask-to-bright visual prototype, session-isolated staging store, `PdfUploadCard`, hero-to-thread switch, send-into-body rendering).
3. `Phase 3` (Accurate `tool_execution_end` lifecycle, clean tool formatting, and collapsible `ToolGroup` UI).
4. `Phase 4` (Full static checks, `vitest`, `tlc`, production build, isolated Electron CDP verification with CLS measurements and light/dark/360px screenshots).

## Phase 1: Session PDF binding, RAG logging, and Router awareness

- [ ] `src/shared/protocol.ts` & `src/main/ipc-schemas.ts`:
  - Add `ChatPdfAttachment` (`docId`, `fileName`, `pageCount`, `status?`).
  - Add `sessionId: string` to `ChatStatusResponse`, `ChatHistoryEvent`, `RagImportPickRequest`, `RagImportFileRequest`, `RagImportPickResponse`, `RagImportEvent`.
  - Add `fileName?`, `pageCount?`, `docId?` to `RagImportEvent`.
  - Add optional `attachments?: ChatPdfAttachment[]` to `ChatSendRequest` and `ChatHistoryMessage`.
- [ ] `src/main/db/schema.ts` & `src/main/rag/store.ts`:
  - Add idempotent `session_id TEXT` and `doc_id TEXT` columns to `rag_imports`.
  - Persist `sessionId` at `insertImport` and `docId` on completion.
- [ ] `src/main/rag/importer.ts`, `src/main/rag/service.ts`, `src/main/rag/upload-ipc.ts`:
  - Add `createLogger('rag')` structured logs for enqueue, stage transitions, done (`docId`, `pageCount`, `chunkCount`, `elapsedMs`, `status`), and failed.
  - Thread `sessionId` from IPC through `enqueueImport` and echo `sessionId`, `fileName`, `pageCount` on `RagImportEvent`.
- [ ] `src/main/rag/retrieval.ts`, `src/main/chat/pi-shared.ts`, `src/main/chat/router.ts`, `src/main/chat/ipc.ts`, `src/preload/index.ts`:
  - Add optional `docIds?: string[]` filter to `retrieveWithMeta` and `searchKnowledgeDigest`, and optional `docId` parameter to `search_knowledge` tool.
  - Add `formatAttachmentBlocks`, `extractAttachmentBlocks`, and `stripAttachmentBlocks` in `pi-shared.ts` (parallel to `stripSkillBlocks`).
  - Integrate `stripAttachmentBlocks` into `toHistoryMessages` (returning parsed `attachments` on user messages), `unwrapUserMessageTexts`, `extractTurnUserPrompt`, and `CHAT_LIST_SESSIONS_CHANNEL` sidebar titles so zero internal XML leaks anywhere.
  - Verify with unit tests, `typecheck`, `lint`, and `format:check`.

## Phase 2: Session-isolated PDF staging card and send-into-body flow

- [ ] Prototype mask-to-bright reveal (horizontal left-to-right scrim vs vertical bottom-to-top scrim) against Synova light `#fcfcfc` and dark `#1c1c1c` tokens before committing CSS.
- [ ] `src/renderer/src/stores/chat-store.ts`:
  - Store `currentSessionId: string | null` (from `getChatStatus` and `applyChatHistory`).
  - Store optional `attachments?: ChatPdfAttachment[]` on `ChatMessage`, accept `attachments` in `sendMessage`, restore from `ChatHistoryEvent`.
- [ ] `src/renderer/src/stores/knowledge-upload-store.ts`:
  - Replace global singleton + progress toast with `uploadsBySessionId: Record<string, SessionUploadItem[]>` and `dismissedJobIds` guard.
  - Support monotonic progress `0..1`, per-session `removeItem(sessionId, jobId)`, `takeReadyAttachments(sessionId)`, `retryItem(sessionId, jobId)`, and `clearSession(sessionId)`.
- [ ] `src/renderer/src/components/chat/pdf-upload-card.tsx` (new):
  - Staging variant: compact card above composer, GPU-composited mask-to-bright overlay driven by `progress`, stage label, page progress, inline retry on failure, and inline delete button in all states.
  - Message variant: static display-only PDF card rendered with the sent user message in the conversation body.
- [ ] `src/renderer/src/components/chat/chat-input.tsx`, `composer.tsx`, `rows.tsx`, `App.tsx`:
  - Empty session switches to thread mode as soon as the current session has any staged PDF card.
  - Block submit while `hasUploadingPdf` is true for `currentSessionId`, showing clear disabled/tooltip feedback (`等待 PDF 解析完成`).
  - On send, move ready staged PDFs into `sendMessage(text, skillIds, attachments)` and clear them from the staging tray.
  - Render static PDF cards alongside the user message in `MessageRow`.
  - Verify with unit tests.

## Phase 3: Accurate tool lifecycle and collapsible tool groups

- [ ] `src/shared/protocol.ts`, `src/main/chat/pi-shared.ts`, `src/main/chat/router.ts`:
  - Extend `ChatToolStreamEvent` with `status?: 'success' | 'error'`, `durationMs?: number`, `displayTitle?: string`, `detail?: string`.
  - Update `RouterLoop.onEvent` to finalize tool events on `tool_execution_end` with `isError` and `durationMs`, update running summary on `tool_execution_start`, and close open tools on `aborted`/`error`.
  - Replace raw JSON / duplicated tool name titles with clean Chinese labels and concise parameter previews (`formatToolDisplay`).
- [ ] `src/renderer/src/stores/chat-store.ts`, `src/renderer/src/components/chat/tool-group.tsx` (new), `src/renderer/src/components/chat/rows.tsx`, `src/renderer/src/App.tsx`:
  - Group consecutive `{ kind: 'tool' }` refs via `toolRunAt` into `<ToolGroupEntry />`.
  - Reuse beUI `AgentDisclosure` and `ThinkingShimmer` so running tool groups stay expanded and completed groups auto-collapse into one quiet summary line (`已调用 N 个工具` / single tool label + optional failure count), expandable on click to inspect each tool, formatted summary, duration, and status.
  - Verify with unit tests.

## Phase 4: Full verification and Electron CDP acceptance

- [ ] Update `DESIGN.md` and `HANDOFF.md`.
- [ ] Run `npm run format:check`, `npm run typecheck`, `npm run lint`, `npm run test`, `npm run tlc`, `npm run tlc:lifecycle`, `electron-vite build`.
- [ ] Run isolated Electron CDP verification covering empty-hero upload -> thread mode -> mask-to-bright staging -> delete card -> send-blocked while uploading -> send moves card to body -> session switch isolation -> restart persistence -> `main.log` `(rag)` entries -> multi-tool running -> auto-collapse -> expand with failed tool -> CLS `< 0.02` / `< 0.05`, 0 console errors, light/dark/360px screenshots.
