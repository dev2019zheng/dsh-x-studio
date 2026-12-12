/**
 * Activity log: `events.json`, newest first, capped at 2000 records.
 *
 * The file is the panel's only history source. Appends and patches are
 * serialized and written atomically; `seq` is monotonic and survives trimming,
 * which is what makes `next_cursor` stable across drops.
 * @module dsh-x-studio/store/events
 */

import { join } from 'node:path'
import { EVENTS_FILENAME } from '../config.ts'
import { XstError } from '../shared/errors.ts'
import type { EventRecord, FeedPage, FeedQuery } from '../shared/types.ts'
import { STATE_MODE, SerialQueue, ensureDir, readJsonFile, stringifyJson, writeFileAtomic } from './atomic.ts'

/** Contract retention limit. */
export const MAX_EVENTS = 2000

/** Schema version of `events.json`. */
export const EVENTS_VERSION = 1

/** On-disk shape. */
export interface EventsFile {
  version: number
  seq: number
  dropped: number
  items: EventRecord[]
}

/** Options for one append. */
export interface AppendInput {
  kind: EventRecord['kind']
  status: EventRecord['status']
  summary: string
  costEstimate: EventRecord['cost_estimate']
  ok?: boolean
  query?: string
  tweetIds?: string[]
  userIds?: string[]
  requestId?: string
  mock?: boolean
  meta?: EventRecord['meta']
  error?: EventRecord['error']
  now?: Date
}

/**
 * Monotonic record id: `evt_<seq>_<epoch>`.
 * @param seq - sequence number.
 * @param at - creation instant.
 * @returns the id.
 */
export function eventId(seq: number, at: Date): string {
  return `evt_${seq}_${at.getTime().toString(36)}`
}

/** Activity log bound to one directory. */
export class EventStore {
  /** Absolute path of `events.json`. */
  readonly path: string
  private readonly queue = new SerialQueue()
  private state: EventsFile | undefined
  private dirty = false

  constructor(readonly dir: string) {
    this.path = join(dir, EVENTS_FILENAME)
  }

  /**
   * Load the file once and keep it in memory.
   * @returns the in-memory state.
   */
  private async load(): Promise<EventsFile> {
    if (this.state !== undefined) return this.state
    const raw = await readJsonFile<Partial<EventsFile>>(this.path)
    const items = Array.isArray(raw?.items) ? (raw!.items as EventRecord[]).filter(isRecord) : []
    this.state = {
      version: EVENTS_VERSION,
      seq: typeof raw?.seq === 'number' ? raw.seq : items.reduce((max, item) => Math.max(max, item.seq), 0),
      dropped: typeof raw?.dropped === 'number' ? raw.dropped : 0,
      items,
    }
    return this.state
  }

  /**
   * Persist the in-memory state.
   */
  private async flush(state: EventsFile): Promise<void> {
    await ensureDir(this.dir)
    await writeFileAtomic(this.path, stringifyJson(state), STATE_MODE)
    this.dirty = false
  }

  /**
   * Append one record, trimming the tail past {@link MAX_EVENTS}.
   * @param input - record fields.
   * @returns the stored record.
   * @throws {XstError} `XST_STORE_IO` when the write fails.
   */
  async append(input: AppendInput): Promise<EventRecord> {
    return this.queue.run(async () => {
      const state = await this.load()
      const at = input.now ?? new Date()
      state.seq += 1
      const record: EventRecord = {
        id: eventId(state.seq, at),
        seq: state.seq,
        kind: input.kind,
        created_at: at.toISOString(),
        ok: input.ok ?? (input.status === 'ok'),
        status: input.status,
        summary: input.summary,
        cost_estimate: input.costEstimate,
      }
      if (input.query !== undefined) record.query = input.query
      if (input.tweetIds !== undefined && input.tweetIds.length > 0) record.tweet_ids = input.tweetIds
      if (input.userIds !== undefined && input.userIds.length > 0) record.user_ids = input.userIds
      if (input.requestId !== undefined) record.request_id = input.requestId
      if (input.mock !== undefined) record.mock = input.mock
      if (input.meta !== undefined) record.meta = input.meta
      if (input.error !== undefined) record.error = input.error
      state.items.unshift(record)
      if (state.items.length > MAX_EVENTS) {
        const overflow = state.items.length - MAX_EVENTS
        state.items.length = MAX_EVENTS
        state.dropped += overflow
      }
      await this.flush(state)
      return record
    })
  }

  /**
   * Replace a pending record with its terminal result.
   * @param id - record id.
   * @param patch - fields to merge.
   * @returns the updated record, or `undefined` when the id is gone.
   */
  async patch(id: string, patch: Partial<Omit<EventRecord, 'id' | 'seq'>>): Promise<EventRecord | undefined> {
    return this.queue.run(async () => {
      const state = await this.load()
      const index = state.items.findIndex(item => item.id === id)
      if (index < 0) return undefined
      const merged: EventRecord = { ...state.items[index]!, ...patch }
      if (patch.status !== undefined) merged.ok = patch.status === 'ok'
      state.items[index] = merged
      await this.flush(state)
      return merged
    })
  }

  /**
   * Filter and page the log.
   * @param query - kind/text filter, page size and cursor.
   * @returns one page plus totals.
   */
  async list(query: FeedQuery = {}): Promise<FeedPage> {
    const state = await this.load()
    const kind = query.kind ?? 'all'
    const needle = query.q?.trim().toLowerCase()
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 100)
    const before = query.before === undefined ? undefined : Number(query.before)
    const matched = state.items.filter((item) => {
      if (kind !== 'all' && item.kind !== kind) return false
      if (before !== undefined && Number.isFinite(before) && item.seq >= before) return false
      if (needle !== undefined && needle !== '') {
        const haystack = `${item.summary} ${item.query ?? ''} ${item.error?.message ?? ''}`.toLowerCase()
        if (!haystack.includes(needle)) return false
      }
      return true
    })
    const page = matched.slice(0, limit)
    const last = page[page.length - 1]
    const nextCursor = matched.length > page.length && last !== undefined ? String(last.seq) : null
    const costTotal = Math.round(page.reduce((sum, item) => sum + item.cost_estimate.usd, 0) * 1000) / 1000
    return { items: page, next_cursor: nextCursor, total: matched.length, cost_total_usd: costTotal, dropped: state.dropped }
  }

  /**
   * Aggregate counters for `xst_status`.
   * @returns count, dropped and the file path.
   */
  async stats(): Promise<{ count: number; dropped: number; path: string }> {
    const state = await this.load()
    return { count: state.items.length, dropped: state.dropped, path: this.path }
  }

  /**
   * Delete every record (keeps the file, resets counters).
   */
  async clear(): Promise<void> {
    await this.queue.run(async () => {
      this.state = { version: EVENTS_VERSION, seq: 0, dropped: 0, items: [] }
      await this.flush(this.state)
    })
  }

  /**
   * Drop the in-memory mirror so the next read comes from disk.
   */
  invalidate(): void {
    if (this.dirty) return
    this.state = undefined
  }
}

/**
 * Structural check for a stored item.
 * @param value - candidate.
 * @returns whether it looks like an {@link EventRecord}.
 */
function isRecord(value: unknown): value is EventRecord {
  if (value === null || typeof value !== 'object') return false
  const item = value as Partial<EventRecord>
  return typeof item.id === 'string' && typeof item.seq === 'number' && typeof item.created_at === 'string'
}
