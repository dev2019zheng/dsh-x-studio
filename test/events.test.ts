/**
 * Activity log invariants: ordering, cursor paging, filters, the retention cap,
 * concurrent appends and the on-disk shape (docs/api-contract.md §6).
 * @module dsh-x-studio/test/events
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { EVENTS_FILENAME } from '../src/config.ts'
import { EventStore, MAX_EVENTS } from '../src/store/events.ts'
import type { CostEstimate } from '../src/shared/types.ts'

let dir = ''

const FREE: CostEstimate = { usd: 0, breakdown: [] }

/**
 * Append one cheap record.
 * @param store - the store under test.
 * @param summary - text that also serves as the search needle.
 * @param kind - event kind.
 * @returns the stored record.
 */
async function add(store: EventStore, summary: string, kind: 'post' | 'search' | 'read' | 'error' = 'read') {
  return store.append({
    kind,
    status: kind === 'error' ? 'failed' : 'ok',
    summary,
    costEstimate:
      kind === 'post' ? { usd: 0.015, breakdown: [{ unit: 'post_create', count: 1, unit_usd: 0.015 }] } : FREE,
    ...(kind === 'error' ? { error: { code: 'XST_X_API_ERROR', message: 'upstream said no' } } : {}),
    mock: true,
  })
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'xst-events-'))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

test('appends are numbered, newest first, and cost is summed per page', async () => {
  const store = new EventStore(join(dir, 'order'))
  await add(store, 'first', 'search')
  await add(store, 'second', 'post')
  const page = await store.list({ limit: 10 })
  assert.equal(page.total, 2)
  assert.deepEqual(page.items.map(item => item.summary), ['second', 'first'])
  assert.equal(page.items[0]?.seq, 2)
  assert.equal(page.items[1]?.seq, 1)
  assert.equal(page.cost_total_usd, 0.015)
  assert.equal(page.next_cursor, null)
  assert.equal(page.items[1]?.status, 'ok')
})

test('cursor paging walks the log exactly once', async () => {
  const store = new EventStore(join(dir, 'paging'))
  for (let index = 1; index <= 5; index += 1) await add(store, `event-${String(index)}`)
  const first = await store.list({ limit: 2 })
  assert.deepEqual(first.items.map(item => item.summary), ['event-5', 'event-4'])
  assert.equal(first.next_cursor, '4')
  assert.equal(first.total, 5)
  const second = await store.list({ limit: 2, before: first.next_cursor ?? undefined })
  assert.deepEqual(second.items.map(item => item.summary), ['event-3', 'event-2'])
  const third = await store.list({ limit: 2, before: second.next_cursor ?? undefined })
  assert.deepEqual(third.items.map(item => item.summary), ['event-1'])
  assert.equal(third.next_cursor, null)
})

test('kind and text filters narrow the page', async () => {
  const store = new EventStore(join(dir, 'filter'))
  await add(store, 'posted a thing', 'post')
  await add(store, 'searched for apples', 'search')
  await add(store, 'upstream said no', 'error')
  const posts = await store.list({ kind: 'post' })
  assert.equal(posts.total, 1)
  assert.equal(posts.items[0]?.summary, 'posted a thing')
  const errors = await store.list({ kind: 'error' })
  assert.equal(errors.items[0]?.error?.code, 'XST_X_API_ERROR')
  const apples = await store.list({ q: 'APPLES' })
  assert.equal(apples.total, 1)
  const nothing = await store.list({ q: 'bananas' })
  assert.equal(nothing.total, 0)
  assert.deepEqual(nothing.items, [])
})

test('concurrent appends never reuse a seq or lose a record', async () => {
  const store = new EventStore(join(dir, 'concurrent'))
  await Promise.all(Array.from({ length: 20 }, (_, index) => add(store, `parallel-${String(index)}`)))
  const page = await store.list({ limit: 100 })
  assert.equal(page.total, 20)
  const seqs = page.items.map(item => item.seq).sort((left, right) => left - right)
  assert.deepEqual(seqs, Array.from({ length: 20 }, (_, index) => index + 1))
  const ids = new Set(page.items.map(item => item.id))
  assert.equal(ids.size, 20)
})

test('the log keeps the newest records and counts what it dropped', async () => {
  const store = new EventStore(join(dir, 'cap'))
  // Seed a full log so the trim runs once instead of MAX_EVENTS times.
  const seeded = {
    version: 1,
    seq: MAX_EVENTS,
    dropped: 0,
    items: Array.from({ length: MAX_EVENTS }, (_, index) => ({
      id: `evt-${String(index)}`,
      seq: index + 1,
      kind: 'read',
      created_at: new Date(0).toISOString(),
      ok: true,
      status: 'ok',
      summary: `seeded-${String(index)}`,
      cost_estimate: FREE,
    })),
  }
  await mkdir(join(dir, 'cap'), { recursive: true })
  await writeFile(join(dir, 'cap', EVENTS_FILENAME), JSON.stringify(seeded), 'utf8')
  const fresh = new EventStore(join(dir, 'cap'))
  await add(fresh, 'overflow')
  const stats = await fresh.stats()
  assert.equal(stats.count, MAX_EVENTS)
  assert.equal(stats.dropped, 1)
  const page = await fresh.list({ limit: 3 })
  assert.equal(page.items[0]?.summary, 'overflow')
  assert.equal(page.items[0]?.seq, MAX_EVENTS + 1)
  assert.equal(page.total, MAX_EVENTS)
})

test('the file is JSON with version, seq, dropped and items', async () => {
  const store = new EventStore(join(dir, 'shape'))
  await add(store, 'shape')
  const path = join(dir, 'shape', EVENTS_FILENAME)
  const raw = JSON.parse(await readFile(path, 'utf8')) as {
    version: number
    seq: number
    dropped: number
    items: unknown[]
  }
  assert.equal(raw.version, 1)
  assert.equal(raw.seq, 1)
  assert.equal(raw.dropped, 0)
  assert.equal(raw.items.length, 1)
  const mode = (await stat(path)).mode & 0o777
  assert.equal(mode, 0o644, 'the log is not secret: 0644, unlike auth.json')
})

test('clear empties the log and resets the counters', async () => {
  const store = new EventStore(join(dir, 'clear'))
  await add(store, 'bye')
  await store.clear()
  const page = await store.list({})
  assert.equal(page.total, 0)
  assert.equal(page.items.length, 0)
  assert.equal((await store.stats()).dropped, 0)
})

test('patch replaces a pending record with its terminal result', async () => {
  const store = new EventStore(join(dir, 'patch'))
  const pending = await store.append({
    kind: 'post',
    status: 'pending',
    summary: 'Posting…',
    costEstimate: { usd: 0.015, breakdown: [] },
  })
  const patched = await store.patch(pending.id, {
    status: 'failed',
    summary: 'Post failed',
    error: { code: 'XST_RATE_LIMITED', message: 'slow down' },
  })
  assert.equal(patched?.status, 'failed')
  assert.equal(patched?.ok, false)
  const page = await store.list({ kind: 'post' })
  assert.equal(page.items[0]?.summary, 'Post failed')
  assert.equal(await store.patch('missing', { status: 'ok' }), undefined)
})
