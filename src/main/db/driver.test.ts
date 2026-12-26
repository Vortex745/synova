import { DatabaseSync } from 'node:sqlite'
import { eq } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { expect, test } from 'vitest'
import { drizzleNodeSqlite } from './node-sqlite-driver.ts'

const items = sqliteTable('items', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  n: integer('n').notNull(),
})

const tags = sqliteTable('tags', {
  id: text('id').primaryKey(),
  itemId: text('item_id').notNull(),
  label: text('label').notNull(),
})

function freshDb() {
  const client = new DatabaseSync(':memory:')
  client.exec('CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, n INTEGER NOT NULL)')
  client.exec('CREATE TABLE tags (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, label TEXT NOT NULL)')
  return drizzleNodeSqlite(client)
}

test('node:sqlite sync driver roundtrips insert, typed select, update and delete', () => {
  const db = freshDb()
  expect(db.insert(items).values({ id: 'a', name: '甲', n: 1 }).run().changes).toBe(1)
  expect(db.insert(items).values({ id: 'b', name: '乙', n: 2 }).run().changes).toBe(1)

  expect(db.select().from(items).all()).toEqual([
    { id: 'a', name: '甲', n: 1 },
    { id: 'b', name: '乙', n: 2 },
  ])
  expect(db.select({ id: items.id, name: items.name }).from(items).where(eq(items.id, 'b')).get()).toEqual({
    id: 'b',
    name: '乙',
  })
  expect(db.select().from(items).where(eq(items.id, 'missing')).get()).toBeUndefined()

  db.update(items).set({ name: '改了' }).where(eq(items.id, 'a')).run()
  expect(db.select().from(items).where(eq(items.id, 'a')).get()?.name).toBe('改了')

  db.delete(items).where(eq(items.id, 'b')).run()
  expect(db.select().from(items).all()).toHaveLength(1)
})

test('node:sqlite sync driver nullifies the missing side of a left join', () => {
  const db = freshDb()
  db.insert(items)
    .values([
      { id: 'a', name: '甲', n: 1 },
      { id: 'b', name: '乙', n: 2 },
    ])
    .run()
  db.insert(tags).values({ id: 't1', itemId: 'a', label: '有' }).run()

  const rows = db.select({ item: items, tag: tags }).from(items).leftJoin(tags, eq(tags.itemId, items.id)).all()
  expect(rows).toHaveLength(2)
  expect(rows[0]?.tag).toEqual({ id: 't1', itemId: 'a', label: '有' })
  expect(rows[1]?.tag).toBeNull()
})

test('node:sqlite sync driver commits and rolls back transactions', () => {
  const db = freshDb()
  db.transaction((tx) => {
    tx.insert(items).values({ id: 'a', name: '事务', n: 1 }).run()
  })
  expect(db.select().from(items).all()).toHaveLength(1)

  expect(() =>
    db.transaction((tx) => {
      tx.insert(items).values({ id: 'b', name: '回滚', n: 2 }).run()
      throw new Error('boom')
    })
  ).toThrow('boom')
  expect(db.select().from(items).all()).toHaveLength(1)
})
