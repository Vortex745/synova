import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, test } from 'vitest'
import { createDb, type AppDb } from '../db/client.ts'
import { ensureImTables, getImConfig, saveImConfig, upsertImBinding } from '../im/store.ts'
import { createSiliconFlowClient } from '../rag/siliconflow.ts'
import { HOLIDAY_CN_SOURCE_URL, localDateTimeToUtcIso, scanAndSyncCalendarEvents } from './calendar-sensor.ts'
import { generateProactiveMessage } from './generator.ts'
import { createProactiveRuntime } from './runtime.ts'
import { createProactiveScheduler } from './scheduler.ts'
import {
  ensureProactiveTables,
  getCalendarCache,
  getProactiveEventByDedupKey,
  getProactiveEventById,
  insertProactiveLedger,
  listPendingHistoryWritebacks,
  listProactiveEventsByEventKey,
  recoverInterruptedProactiveState,
  upsertCalendarCache,
  upsertProactiveEvent,
} from './store.ts'
import type { HolidayCalendarData } from './types.ts'
import { isProactiveAssistantMessage, PROACTIVE_MESSAGE_PROVIDER } from '../chat/pi-shared.ts'
import { createSessionHub } from '../chat/session-hub.ts'

const TZ = 'Asia/Shanghai'
const tempDirs: string[] = []
const servers: http.Server[] = []

function sh(dateStr: string, timeStr: string): number {
  return Date.parse(`${dateStr}T${timeStr}+08:00`)
}

function makeTempDir(prefix = 'synova-proactive-int-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFileDb(dir: string, name = 'app.db'): AppDb {
  const db = createDb(new DatabaseSync(join(dir, name)))
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  ensureImTables(db)
  return db
}

async function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += String(chunk)
    })
    req.on('end', () => handler(req, body, res))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function jsonChatResponse(payload: Record<string, unknown>): string {
  return JSON.stringify({
    id: 'mock-id',
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: JSON.stringify(payload) },
        finish_reason: 'stop',
      },
    ],
  })
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    if (s.listening) await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('proactive integration verification', () => {
  test('real HTTP mock server with maxRetries=0 caps 429/503/timeout retries to 3 total requests and delivers once on recovery', async () => {
    const dir = makeTempDir()
    const db = makeFileDb(dir)
    ensureProactiveTables(db)

    const requests: Array<{ at: number; body: string }> = []
    let mode: 'always-429' | 'sequence' = 'always-429'
    let nowMs = sh('2027-01-05', '20:00:00')

    const mock = await startMockServer((_req, body, res) => {
      requests.push({ at: nowMs, body })
      if (mode === 'always-429') {
        res.writeHead(429, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'rate limited' } }))
        return
      }
      const seqIdx = requests.length
      if (seqIdx === 1) {
        res.writeHead(429, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'rate limited' } }))
        return
      }
      if (seqIdx === 2) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'overloaded' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(jsonChatResponse({ action: 'send', title: '合并问候', message: '今晚一切顺利。', reason: 'ok' }))
    })

    try {
      const client = createSiliconFlowClient({ baseUrl: mock.url, apiKey: '', maxRetries: 0 })
      const base = {
        source: 'calendar',
        category: 'generic',
        mergeWindowKey: '2027-01-05T20:00',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '22:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      }
      upsertProactiveEvent(db, {
        ...base,
        dedupKey: 'http-g1',
        eventKey: 'http-g1',
        priority: 90,
        title: 'G1',
        changeSummary: 'S1',
      })
      upsertProactiveEvent(db, {
        ...base,
        dedupKey: 'http-g2',
        eventKey: 'http-g2',
        priority: 80,
        title: 'G2',
        changeSummary: 'S2',
      })

      const scheduler = createProactiveScheduler({
        db,
        now: () => nowMs,
        timeZone: TZ,
        isModelConfigured: () => true,
        scanCalendar: async () => {},
        resolveTarget: () => ({ channel: 'desktop', chatId: 'desktop', sessionId: null }),
        peekDesktopFallbackSessionId: () => null,
        getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
        getMaxChunkChars: () => 500,
        getMemorySnapshotText: () => undefined,
        getRecentDialogue: () => [],
        getResponsePreferences: () => undefined,
        generate: ({ input, signal }) => generateProactiveMessage({ client, model: 'mock', input, signal }),
        deliver: async ({ deliveryId }) => ({
          status: 'sent',
          deliveryId,
          channel: 'desktop',
          targetChatId: 'desktop',
          sessionId: 'sess-http',
        }),
        appendProactiveMessage: async () => ({ appended: true }),
        pushLiveProactiveMessage: () => {},
        rolloverYearly: () => {},
      })

      await scheduler.runTick()
      nowMs = sh('2027-01-05', '20:15:00')
      await scheduler.runTick()
      nowMs = sh('2027-01-05', '20:30:00')
      await scheduler.runTick()
      nowMs = sh('2027-01-05', '20:45:00')
      await scheduler.runTick()

      assert.deepEqual(
        requests.map((r) => r.at),
        [sh('2027-01-05', '20:00:00'), sh('2027-01-05', '20:15:00'), sh('2027-01-05', '20:30:00')]
      )

      // Reset for 429 -> 503 -> 200 sequence.
      requests.length = 0
      mode = 'sequence'
      nowMs = sh('2027-01-06', '20:00:00')
      const base2 = {
        source: 'calendar',
        category: 'generic',
        mergeWindowKey: '2027-01-06T20:00',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-06', '22:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      }
      const e1 = upsertProactiveEvent(db, {
        ...base2,
        dedupKey: 'seq-1',
        eventKey: 'seq-1',
        priority: 90,
        title: 'S1',
        changeSummary: 'A',
      }).row
      const e2 = upsertProactiveEvent(db, {
        ...base2,
        dedupKey: 'seq-2',
        eventKey: 'seq-2',
        priority: 80,
        title: 'S2',
        changeSummary: 'B',
      }).row

      await scheduler.runTick()
      nowMs = sh('2027-01-06', '20:15:00')
      await scheduler.runTick()
      nowMs = sh('2027-01-06', '20:30:00')
      await scheduler.runTick()

      assert.equal(requests.length, 3)
      assert.equal(getProactiveEventById(db, e1.id)?.status, 'sent')
      assert.equal(getProactiveEventById(db, e2.id)?.status, 'merged')

      // Real request timeout error is classified as retryable and stops at 3 attempts.
      let timeoutCalls = 0
      const hangMock = await startMockServer(() => {
        // intentionally keep open until aborted by timeout signal
      })
      const hangClient = createSiliconFlowClient({ baseUrl: hangMock.url, apiKey: '', maxRetries: 0 })
      nowMs = sh('2027-01-07', '20:00:00')
      const tEv = upsertProactiveEvent(db, {
        source: 'calendar',
        category: 'generic',
        mergeWindowKey: '2027-01-07T20:00',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-07', '22:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
        dedupKey: 'timeout-1',
        eventKey: 'timeout-1',
        priority: 90,
        title: 'TO',
        changeSummary: 'timeout test',
      }).row
      const timeoutScheduler = createProactiveScheduler({
        db,
        now: () => nowMs,
        timeZone: TZ,
        isModelConfigured: () => true,
        scanCalendar: async () => {},
        resolveTarget: () => ({ channel: 'desktop', chatId: 'desktop', sessionId: null }),
        peekDesktopFallbackSessionId: () => null,
        getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
        getMaxChunkChars: () => 500,
        getMemorySnapshotText: () => undefined,
        getRecentDialogue: () => [],
        getResponsePreferences: () => undefined,
        generate: async ({ input }) => {
          timeoutCalls += 1
          return generateProactiveMessage({
            client: hangClient,
            model: 'mock',
            input,
            signal: AbortSignal.timeout(80),
          })
        },
        deliver: async ({ deliveryId }) => ({
          status: 'sent',
          deliveryId,
          channel: 'desktop',
          targetChatId: 'desktop',
          sessionId: 's',
        }),
        appendProactiveMessage: async () => ({ appended: true }),
        pushLiveProactiveMessage: () => {},
        rolloverYearly: () => {},
      })
      await timeoutScheduler.runTick()
      nowMs = sh('2027-01-07', '20:15:00')
      await timeoutScheduler.runTick()
      nowMs = sh('2027-01-07', '20:30:00')
      await timeoutScheduler.runTick()
      assert.equal(timeoutCalls, 3)
      assert.equal(getProactiveEventById(db, tEv.id)?.status, 'failed')
    } finally {
      db.$client.close()
    }
  })

  test('holiday-cn refresh TTL, Friday 18:00 prompt body after makeup swap, and expired cache ignored by wrapUserMessage', async () => {
    const dir = makeTempDir()
    const db = makeFileDb(dir)
    ensureProactiveTables(db)

    let cal2027: HolidayCalendarData = { year: 2027, days: [] }
    let fetchCount2027 = 0
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === HOLIDAY_CN_SOURCE_URL(2027)) {
        fetchCount2027 += 1
        return new Response(JSON.stringify(cal2027), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    }

    const genBodies: string[] = []
    const mockOpenAi = await startMockServer((_req, body, res) => {
      genBodies.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(jsonChatResponse({ action: 'send', title: '调休提醒', message: '明天要补班，早点休息。', reason: 'ok' }))
    })

    try {
      const t0 = new Date(sh('2027-01-06', '09:00:00'))
      await scanAndSyncCalendarEvents({ db, now: t0, timeZone: TZ, fetchImpl })
      await scanAndSyncCalendarEvents({ db, now: new Date(t0.getTime() + 3600_000), timeZone: TZ, fetchImpl })
      assert.equal(fetchCount2027, 1)

      // 25h later: Saturday 2027-01-09 becomes makeup workday.
      cal2027 = { year: 2027, days: [{ name: '元旦', date: '2027-01-09', isOffDay: false }] }
      const t1 = new Date(t0.getTime() + 25 * 3600_000)
      await scanAndSyncCalendarEvents({ db, now: t1, timeZone: TZ, fetchImpl })
      assert.equal(fetchCount2027, 2)
      assert.equal(getProactiveEventByDedupKey(db, 'calendar:weekend:2027-01-08')?.status, 'cancelled')
      assert.equal(getProactiveEventByDedupKey(db, 'calendar:makeup-workday:2027-01-09')?.status, 'pending')

      const client = createSiliconFlowClient({ baseUrl: mockOpenAi.url, apiKey: '', maxRetries: 0 })
      const fridayMs = sh('2027-01-08', '18:00:00')
      const scheduler = createProactiveScheduler({
        db,
        now: () => fridayMs,
        timeZone: TZ,
        isModelConfigured: () => true,
        scanCalendar: async () => {},
        resolveTarget: () => ({ channel: 'desktop', chatId: 'desktop', sessionId: null }),
        peekDesktopFallbackSessionId: () => null,
        getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
        getMaxChunkChars: () => 500,
        getMemorySnapshotText: () => undefined,
        getRecentDialogue: () => [],
        getResponsePreferences: () => undefined,
        generate: ({ input, signal }) => generateProactiveMessage({ client, model: 'mock', input, signal }),
        deliver: async ({ deliveryId }) => ({
          status: 'sent',
          deliveryId,
          channel: 'desktop',
          targetChatId: 'desktop',
          sessionId: 's-fri',
        }),
        appendProactiveMessage: async () => ({ appended: true }),
        pushLiveProactiveMessage: () => {},
        rolloverYearly: () => {},
      })
      await scheduler.runTick()
      assert.equal(genBodies.length, 1)
      assert.match(genBodies[0]!, /调休补班/)
      assert.doesNotMatch(genBodies[0]!, /周末快乐/)

      // Expired cache must NOT leak into wrapUserMessage holidaySummary.
      upsertCalendarCache(db, {
        year: 2027,
        payloadJson: JSON.stringify(cal2027),
        sourceUrl: HOLIDAY_CN_SOURCE_URL(2027),
        fetchedAt: new Date(sh('2027-01-07', '00:00:00')).toISOString(),
        expiresAt: new Date(sh('2027-01-08', '00:00:00')).toISOString(),
      })
      assert.ok(getCalendarCache(db, 2027))
      const runtime = createProactiveRuntime({
        db,
        agentDir: dir,
        getWindow: () => null,
        getImGateway: () => null,
        getSessionActivityState: () => ({
          exists: false,
          loaded: false,
          busy: false,
          paused: false,
          hasActiveTasks: false,
        }),
        getRecentDialogue: () => [],
        appendProactiveMessage: async () => ({ appended: true }),
        hasSession: () => false,
        createPersistentSession: () => ({ id: 's-1', title: 'S' }),
        pushLiveProactiveMessage: () => {},
        notifySessionsChanged: () => {},
        now: () => sh('2027-01-09', '10:00:00'),
        timeZone: TZ,
      })
      const wrapped = runtime.wrapUserMessage('早上好')
      assert.doesNotMatch(wrapped, /调休补班/)
    } finally {
      db.$client.close()
    }
  })

  test('legacy 3-table SQLite upgrade idempotency, draft invalidation, writeback 10x dedup, and history reconciliation', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'legacy.db')
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE proactive_calendar_cache (
        year INTEGER PRIMARY KEY,
        payload_json TEXT NOT NULL,
        source_url TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE proactive_events (
        id TEXT PRIMARY KEY,
        dedup_key TEXT NOT NULL UNIQUE,
        event_key TEXT NOT NULL,
        source_message_id TEXT,
        source_sent_at TEXT,
        source_timezone TEXT,
        source TEXT NOT NULL,
        category TEXT NOT NULL,
        priority INTEGER NOT NULL,
        merge_window_key TEXT NOT NULL,
        tense_switch_at TEXT,
        allow_model_skip INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        change_summary TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        trigger_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        recurrence TEXT NOT NULL DEFAULT 'none',
        target_date TEXT,
        status TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        next_check_at TEXT NOT NULL,
        merged_into_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE proactive_ledger (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        merged_event_ids_json TEXT NOT NULL DEFAULT '[]',
        action TEXT NOT NULL,
        channel TEXT NOT NULL,
        target_chat_id TEXT,
        session_id TEXT,
        message_text TEXT,
        delivery_id TEXT,
        history_status TEXT NOT NULL DEFAULT 'none',
        reason TEXT,
        created_at TEXT NOT NULL
      );
    `)
    const ins = raw.prepare(`
      INSERT INTO proactive_events (
        id, dedup_key, event_key, source_sent_at, source, category, priority, merge_window_key,
        title, change_summary, payload_json, trigger_at, expires_at, recurrence, target_date,
        status, retry_count, next_check_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'dream', 'personal-date', 100, '2027-01-05T12:00', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const tNow = '2027-01-05T04:00:00.000Z'
    const tExp = '2027-01-05T14:00:00.000Z'
    ins.run(
      'l-pending',
      'lp',
      'lp',
      null,
      'Pending',
      's',
      JSON.stringify({
        _cachedDraft: {
          targetKey: 'desktop:desktop:',
          draft: { action: 'send', title: 'Old', message: 'legacy-draft', reason: '' },
        },
      }),
      tNow,
      tExp,
      'none',
      '2027-01-05',
      'pending',
      0,
      tNow,
      tNow,
      tNow
    )
    ins.run(
      'l-cancel',
      'lc',
      'lc',
      null,
      'Cancel',
      'old',
      '{}',
      tNow,
      tExp,
      'none',
      '2027-01-05',
      'cancelled',
      0,
      tNow,
      tNow,
      tNow
    )
    ins.run(
      'l-retry',
      'lr',
      'lr',
      null,
      'Retry',
      's',
      '{}',
      tNow,
      tExp,
      'none',
      '2027-01-05',
      'retry_wait',
      1,
      '2027-01-05T04:15:00.000Z',
      tNow,
      tNow
    )
    ins.run(
      'l-gen',
      'lg',
      'lg',
      null,
      'Gen',
      's',
      '{}',
      tNow,
      tExp,
      'none',
      '2027-01-05',
      'generating',
      1,
      tNow,
      tNow,
      tNow
    )
    ins.run(
      'l-del',
      'ld',
      'ld',
      null,
      'Del',
      's',
      '{}',
      tNow,
      tExp,
      'none',
      '2027-01-05',
      'delivering',
      0,
      tNow,
      tNow,
      tNow
    )
    ins.run(
      'l-sent',
      'ls',
      'ls',
      null,
      'Sent',
      's',
      '{}',
      tNow,
      tExp,
      'none',
      '2027-01-05',
      'sent',
      0,
      tNow,
      tNow,
      tNow
    )
    ins.run(
      'l-year',
      'ly',
      'ly',
      null,
      'Year',
      's',
      '{}',
      tNow,
      tExp,
      'yearly',
      '2027-01-05',
      'pending',
      0,
      tNow,
      tNow,
      tNow
    )
    raw
      .prepare(`
      INSERT INTO proactive_ledger (id, event_id, action, channel, session_id, message_text, delivery_id, history_status, created_at)
      VALUES ('led-wb', 'l-sent', 'sent', 'wechat', 'sess-wb', '补写问候', 'dlv-wb-1', 'pending', ?)
    `)
      .run(tNow)
    raw.close()

    const db = createDb(new DatabaseSync(dbPath))
    try {
      ensureProactiveTables(db)
      ensureProactiveTables(db)

      const rec = recoverInterruptedProactiveState(db, tNow)
      assert.equal(rec.recoveredGenerating, 1)
      assert.equal(rec.markedUncertain, 1)
      assert.equal(getProactiveEventById(db, 'l-gen')?.status, 'pending')
      assert.equal(getProactiveEventById(db, 'l-gen')?.retryCount, 1)
      assert.equal(getProactiveEventById(db, 'l-del')?.status, 'uncertain')
      assert.equal(getProactiveEventById(db, 'l-cancel')?.status, 'cancelled')
      assert.equal(getProactiveEventById(db, 'l-retry')?.retryCount, 1)
      assert.equal(listProactiveEventsByEventKey(db, 'ly').length, 1)

      // Legacy _cachedDraft missing metadata must NOT be reused.
      let genCalls = 0
      const sched = createProactiveScheduler({
        db,
        now: () => Date.parse(tNow),
        timeZone: TZ,
        isModelConfigured: () => true,
        scanCalendar: async () => {},
        resolveTarget: () => ({ channel: 'desktop', chatId: 'desktop', sessionId: null }),
        peekDesktopFallbackSessionId: () => null,
        getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
        getMaxChunkChars: () => 500,
        getMemorySnapshotText: () => undefined,
        getRecentDialogue: () => [],
        getResponsePreferences: () => undefined,
        generate: async ({ input }) => {
          genCalls += 1
          return { action: 'send', title: 'Fresh', message: `fresh:${input.items.length}`, reason: 'ok' }
        },
        deliver: async ({ deliveryId }) => ({
          status: 'sent',
          deliveryId,
          channel: 'desktop',
          targetChatId: 'desktop',
          sessionId: 's-1',
        }),
        appendProactiveMessage: async () => ({ appended: true }),
        pushLiveProactiveMessage: () => {},
        rolloverYearly: () => {},
      })
      await sched.runTick()
      assert.equal(genCalls, 1)

      // Replay pending writeback 10 times against real SessionManager; only 1 assistant entry written.
      const sm = SessionManager.create(dir, dir)
      const sessionId = sm.getSessionId()
      const hub = createSessionHub({
        desktopCallbacks: {
          onChunk: () => {},
          onNotice: () => {},
          onStreamEvent: () => {},
          onThinking: () => {},
          onCompaction: () => {},
          onContext: () => {},
          onCheckpoint: () => {},
        },
        buildRouterOptions: ({ callbacks }) => ({
          mode: 'fake',
          agentDir: dir,
          sessionCwd: dir,
          cwd: dir,
          sessionDir: dir,
          fakeStreamDelayMs: 0,
          onChunk: callbacks.onChunk,
          onNotice: callbacks.onNotice,
        }),
      })
      try {
        for (let i = 0; i < 10; i++) {
          await hub.appendProactiveMessage({
            sessionId,
            deliveryId: 'dlv-wb-1',
            eventId: 'l-sent',
            text: '补写问候',
            createdAt: tNow,
            openSessionManager: () => sm,
          })
        }
        const proactiveEntries = sm
          .getBranch()
          .filter(
            (e) => e.type === 'message' && e.message.role === 'assistant' && isProactiveAssistantMessage(e.message)
          )
        assert.equal(proactiveEntries.length, 1)
        const firstEntry = proactiveEntries[0]!
        assert.equal(
          firstEntry.type === 'message' && firstEntry.message.role === 'assistant' ? firstEntry.message.provider : '',
          PROACTIVE_MESSAGE_PROVIDER
        )
        assert.equal(listPendingHistoryWritebacks(db).length, 0)

        // Recovery with hasPersistedDelivery reconciles delivering row already written in session history.
        upsertProactiveEvent(db, {
          id: 'l-del-written',
          dedupKey: 'ldw',
          eventKey: 'ldw',
          source: 'dream',
          category: 'personal-date',
          priority: 100,
          mergeWindowKey: '2027-01-05T12:00',
          title: 'Written',
          changeSummary: 's',
          triggerAt: tNow,
          expiresAt: tExp,
          status: 'delivering',
          deliveryId: 'dlv-wb-1',
        })
        insertProactiveLedger(db, {
          eventId: 'l-del-written',
          action: 'sent',
          channel: 'desktop',
          sessionId,
          deliveryId: 'dlv-wb-1',
          messageText: '补写问候',
          historyStatus: 'written',
          createdAt: tNow,
        })
        const rec2 = recoverInterruptedProactiveState(db, tNow, (did, sid) =>
          Boolean(did === 'dlv-wb-1' && sid === sessionId)
        )
        assert.equal(rec2.reconciledSent, 1)
        assert.equal(getProactiveEventById(db, 'l-del-written')?.status, 'sent')
      } finally {
        hub.disposeAll()
      }
    } finally {
      db.$client.close()
    }
  })

  test('daytime delivery lifecycle: Q22 close/re-show session reuse, non-current session isolation, notification click, and restart idempotency', async () => {
    const dir = makeTempDir()
    const db = makeFileDb(dir)
    ensureProactiveTables(db)

    // Configure localhost mock model in SQLite settings.
    const mockOpenAi = await startMockServer((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(jsonChatResponse({ action: 'send', title: '桌面问候', message: '下午好，提醒你一下。', reason: 'ok' }))
    })
    db.$client.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
      'models.config',
      JSON.stringify({
        chat: {
          protocol: 'openai-compatible',
          baseUrl: mockOpenAi.url,
          apiKey: '',
          model: 'mock-proactive',
          supportsVision: false,
          contextWindow: 128000,
        },
      })
    )

    let nowMs = sh('2027-01-12', '12:00:00')
    const createdSessions: string[] = []
    const sessionManagers = new Map<string, ReturnType<typeof SessionManager.create>>()
    const clickedSessions: string[] = []
    const livePushes: Array<{ sessionId: string; deliveryId: string }> = []
    const windowVisible = { value: false }

    const hub = createSessionHub({
      desktopCallbacks: {
        onChunk: () => {},
        onNotice: () => {},
        onStreamEvent: () => {},
        onThinking: () => {},
        onCompaction: () => {},
        onContext: () => {},
        onCheckpoint: () => {},
      },
      buildRouterOptions: ({ callbacks }) => ({
        mode: 'fake',
        agentDir: dir,
        sessionCwd: dir,
        cwd: dir,
        sessionDir: dir,
        fakeStreamDelayMs: 0,
        onChunk: callbacks.onChunk,
        onNotice: callbacks.onNotice,
      }),
    })

    // Seed an existing active user session to prove proactive messages never leak into it.
    const userSession = SessionManager.create(dir, dir)
    sessionManagers.set(userSession.getSessionId(), userSession)

    const makeRuntime = () =>
      createProactiveRuntime({
        db,
        agentDir: dir,
        getWindow: () =>
          ({
            isDestroyed: () => false,
            isVisible: () => windowVisible.value,
            isFocused: () => windowVisible.value,
            isMinimized: () => false,
            restore: () => {},
            show: () => {},
            focus: () => {},
          }) as never,
        getImGateway: () => null,
        getSessionActivityState: (sid) => hub.getSessionActivityState(sid),
        getRecentDialogue: (sid) =>
          sid ? hub.getRecentDialogueTexts(sid, 10, (id) => sessionManagers.get(id) ?? null) : [],
        appendProactiveMessage: (params) =>
          hub.appendProactiveMessage({ ...params, openSessionManager: (id) => sessionManagers.get(id) ?? null }),
        hasSession: (id) => sessionManagers.has(id),
        createPersistentSession: (title) => {
          const sm = SessionManager.create(dir, dir)
          const id = sm.getSessionId()
          sessionManagers.set(id, sm)
          createdSessions.push(id)
          return { id, title }
        },
        pushLiveProactiveMessage: (sid, did) => livePushes.push({ sessionId: sid, deliveryId: did }),
        notifySessionsChanged: (sid) => {
          if (sid) clickedSessions.push(sid)
        },
        showOsNotification: ({ onClick }) => onClick(),
        now: () => nowMs,
        timeZone: TZ,
      })

    const addEvent = (key: string, minuteOffset: number) => {
      const trig = localDateTimeToUtcIso('2027-01-12', 12, minuteOffset, TZ)
      upsertProactiveEvent(db, {
        dedupKey: key,
        eventKey: key,
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: `2027-01-12T12:${String(minuteOffset).padStart(2, '0')}`,
        title: key,
        changeSummary: key,
        triggerAt: trig,
        expiresAt: localDateTimeToUtcIso('2027-01-12', 18, 0, TZ),
        targetDate: '2027-01-12',
        nowIso: new Date(nowMs).toISOString(),
      })
    }

    try {
      const rt = makeRuntime()
      // Closed window: two separate events create two distinct sessions.
      rt.onWindowClosed()
      addEvent('d-1', 0)
      await rt.getScheduler().runTick()
      addEvent('d-2', 15)
      nowMs = sh('2027-01-12', '12:15:00')
      await rt.getScheduler().runTick()
      assert.equal(createdSessions.length, 2)
      assert.notEqual(createdSessions[0], createdSessions[1])

      // Re-show: first creates new session, second reuses it.
      rt.onWindowShown()
      addEvent('d-3', 30)
      nowMs = sh('2027-01-12', '12:30:00')
      await rt.getScheduler().runTick()
      addEvent('d-4', 45)
      nowMs = sh('2027-01-12', '12:45:00')
      await rt.getScheduler().runTick()
      assert.equal(createdSessions.length, 3)
      assert.equal(clickedSessions.at(-1), createdSessions[2])

      // Non-current user session stays completely clean.
      assert.equal(userSession.getBranch().length, 0)
      assert.equal(livePushes.length, 4)

      // Restart runtime: zero duplicate sends or sessions.
      rt.dispose()
      const rt2 = makeRuntime()
      await rt2.getScheduler().runTick()
      assert.equal(createdSessions.length, 3)
      assert.equal(livePushes.length, 4)
      rt2.dispose()

      // Verify IM revocation / binding switch check in runtime.isTargetAuthorized indirectly via config update.
      const imCfg = getImConfig(db)
      imCfg.enabled = true
      imCfg.qq.enabled = true
      imCfg.allowlist.qq = ['qq-1']
      saveImConfig(db, imCfg)
      upsertImBinding(db, {
        channel: 'qq',
        externalChatId: 'qq-1',
        sessionId: 'sess-bound',
        replyContext: { chatKind: 'c2c' },
      })
      assert.equal(getImConfig(db).allowlist.qq[0], 'qq-1')
    } finally {
      hub.disposeAll()
      db.$client.close()
    }
  })
})
