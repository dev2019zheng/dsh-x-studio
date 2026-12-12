/**
 * Usage accounting: `usage.json` holds the monthly Post-read count and the
 * 24-hour dedupe map that makes repeated search hits free.
 * @module dsh-x-studio/store/usage
 */

import { join } from 'node:path'
import { USAGE_FILENAME } from '../config.ts'
import { utcDayKey, utcMonthKey } from '../x/cost.ts'
import type { UsageSnapshot } from '../shared/types.ts'
import { STATE_MODE, SerialQueue, ensureDir, readJsonFile, stringifyJson, writeFileAtomic } from './atomic.ts'

/** Schema version of `usage.json`. */
export const USAGE_VERSION = 1

/** Upper bound on remembered dedupe entries. */
export const MAX_SEEN = 20_000

/** On-disk shape. */
export interface UsageFile {
  version: number
  month: string
  post_reads: number
  /** User resources read this month; priced per call, not part of the Post cap. */
  user_reads: number
  usd: number
  /** tweet id → UTC day key it was last billed on. */
  seen: Record<string, string>
}

/** What one read contributed. */
export interface UsageDelta {
  postReads: number
  userReads?: number
  usd: number
  ids: readonly string[]
  dayKey?: string
}

/** Usage store bound to one directory. */
export class UsageStore {
  /** Absolute path of `usage.json`. */
  readonly path: string
  private readonly queue = new SerialQueue()
  private state: UsageFile | undefined

  constructor(readonly dir: string) {
    this.path = join(dir, USAGE_FILENAME)
  }

  /**
   * Load the file, rolling the month when it changed.
   * @returns the current state.
   */
  private async load(): Promise<UsageFile> {
    if (this.state !== undefined) return this.state
    const raw = await readJsonFile<Partial<UsageFile>>(this.path)
    const month = utcMonthKey()
    const sameMonth = raw?.month === month
    this.state = {
      version: USAGE_VERSION,
      month,
      post_reads: sameMonth && typeof raw?.post_reads === 'number' ? raw.post_reads : 0,
      user_reads: sameMonth && typeof raw?.user_reads === 'number' ? raw.user_reads : 0,
      usd: sameMonth && typeof raw?.usd === 'number' ? raw.usd : 0,
      seen: sameMonth && typeof raw?.seen === 'object' && raw?.seen !== null ? { ...(raw.seen as Record<string, string>) } : {},
    }
    return this.state
  }

  /**
   * Persist the in-memory state.
   */
  private async flush(state: UsageFile): Promise<void> {
    await ensureDir(this.dir)
    await writeFileAtomic(this.path, stringifyJson(state), STATE_MODE)
  }

  /**
   * Current snapshot for status and the monthly cap check.
   * @returns month, post reads, spend and nothing secret.
   */
  async snapshot(): Promise<UsageFile> {
    const state = await this.load()
    return { ...state, seen: { ...state.seen } }
  }

  /**
   * Public snapshot used in `xst_status` and `feedList`.
   * @param cap - configured monthly cap.
   * @returns the contract shape.
   */
  async publicSnapshot(cap: number): Promise<UsageSnapshot> {
    const state = await this.load()
    return {
      month: state.month,
      post_reads: state.post_reads,
      user_reads: state.user_reads,
      usd: Math.round(state.usd * 1000) / 1000,
      cap,
    }
  }

  /**
   * The dedupe map for the current month.
   * @returns tweet id → day key.
   */
  async seen(): Promise<Record<string, string>> {
    const state = await this.load()
    return { ...state.seen }
  }

  /**
   * Add one read's contribution and remember its ids.
   * @param delta - post reads, spend and ids.
   * @returns the updated state.
   */
  async record(delta: UsageDelta): Promise<UsageFile> {
    return this.queue.run(async () => {
      const state = await this.load()
      const dayKey = delta.dayKey ?? utcDayKey()
      state.post_reads += Math.max(0, delta.postReads)
      state.user_reads += Math.max(0, delta.userReads ?? 0)
      state.usd = Math.round((state.usd + Math.max(0, delta.usd)) * 1000) / 1000
      const yesterday = utcDayKey(new Date(Date.now() - 86_400_000))
      for (const id of delta.ids) state.seen[id] = dayKey
      const entries = Object.entries(state.seen)
      if (entries.length > MAX_SEEN) state.seen = Object.fromEntries(entries.slice(-MAX_SEEN))
      for (const [id, day] of Object.entries(state.seen)) {
        if (day !== dayKey && day !== yesterday) delete state.seen[id]
      }
      await this.flush(state)
      return { ...state, seen: { ...state.seen } }
    })
  }

  /**
   * Zero the counters for the current month (used by `xst_disconnect`).
   */
  async reset(): Promise<void> {
    await this.queue.run(async () => {
      this.state = { version: USAGE_VERSION, month: utcMonthKey(), post_reads: 0, user_reads: 0, usd: 0, seen: {} }
      await this.flush(this.state)
    })
  }
}
